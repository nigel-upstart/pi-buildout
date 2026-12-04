/**
 * Cross-lease circuit breakers for endpoints and providers.
 *
 * In-lease fallback (`fallback.ts`) recovers one task from one failed attempt, then forgets. During an
 * outage, hard rate limit, or exhausted quota, every new task would repeat the same failed selection
 * and fallback cycle. This module remembers live availability failures across leases, opens a circuit
 * after a bounded number of consecutive failures, excludes open endpoints and providers from
 * selection, and lets one attempt through again once a bounded cooldown expires (half-open).
 *
 * The state is availability health only. Task quality (truncation, failed verification, plan
 * validation) never reaches it, and its transitions are recorded under their own telemetry kind so
 * they cannot leak into the quality evidence that ranks routes.
 *
 * Every function is pure and takes `now` in epoch milliseconds, so timing is deterministic under
 * test. A circuit only becomes half-open by time. It closes when an attempt succeeds: a real attempt,
 * or a synthetic health probe (`health-probe.ts`, nigel-upstart/pi-buildout#54) that one process
 * claims through a bounded probe lease. Operators can also reset or trip a circuit by hand.
 */
import { isDeepStrictEqual } from "node:util";
import { isProviderQuotaExhaustionError } from "./fallback.ts";

type CircuitState = "closed" | "open" | "half_open";
type CircuitScope = "endpoint" | "provider";

/**
 * What produced a transition: a real routed attempt, a synthetic health probe, an operator command,
 * or the cooldown clock. Absent means `observed`, the only cause before health probes existed.
 */
type CircuitTransitionCause = "observed" | "probe" | "operator" | "cooldown";

/** One endpoint, or with no `modelId` one whole provider. */
export type CircuitTarget = { provider: string; modelId?: string };

/** Availability failure observed for one attempt. Anything else is not a health signal. */
export type CircuitFailureSignal = "rate_limit" | "server_error" | "timeout" | "transport" | "auth" | "quota";

const CIRCUIT_FAILURE_SIGNALS: readonly CircuitFailureSignal[] = [
  "rate_limit",
  "server_error",
  "timeout",
  "transport",
  "auth",
  "quota",
];

export type CircuitRecord = {
  scope: CircuitScope;
  provider: string;
  /** Present only for endpoint-scoped records. */
  modelId?: string;
  /** Persisted state. An `open` record whose `openedUntil` has passed is effectively half-open. */
  state: CircuitState;
  consecutiveFailures: number;
  /** Consecutive trips without an intervening success; drives the bounded cooldown backoff. */
  tripCount: number;
  /**
   * Epoch ms when an open circuit admits a half-open attempt. A half-open record keeps it, so a
   * failure observed during the cooldown is not mistaken for a failed recovery trial.
   */
  openedUntil?: number;
  /** Epoch ms of the last availability observation. */
  updatedAt: number;
  /**
   * Epoch ms of the newest answered request. A failure observed before it is older evidence and is
   * ignored when it is applied late (a queued write, or another process's backlog).
   */
  lastSuccessAt?: number;
  lastSignal?: CircuitFailureSignal;
  /**
   * Epoch ms until which a background probe reserves this circuit. A revoked probe can retain
   * its reservation without retaining authority to apply its result.
   */
  probeLeaseUntil?: number;
  /** Distinguishes claims even when two leases have the same expiry. */
  probeLeaseId?: string;
};

export type CircuitStore = ReadonlyMap<string, CircuitRecord>;

export type CircuitTransition = {
  scope: CircuitScope;
  provider: string;
  modelId?: string;
  from: CircuitState;
  to: CircuitState;
  /** Epoch ms. A time-based open → half-open transition is stamped with the cooldown expiry. */
  at: number;
  signal?: CircuitFailureSignal;
  consecutiveFailures: number;
  tripCount: number;
  openedUntil?: number;
  cause?: CircuitTransitionCause;
};

export type CircuitUpdate = { store: CircuitStore; transitions: CircuitTransition[] };

export type CircuitBreakerConfig = {
  /** Consecutive endpoint-scoped failures that open an endpoint circuit. */
  endpointFailureThreshold: number;
  /** Consecutive provider-scoped failures (authentication) that open a provider circuit. */
  providerFailureThreshold: number;
  /** First endpoint cooldown; doubles per consecutive trip up to `maxCooldownMs`. */
  endpointCooldownMs: number;
  /** First provider cooldown; doubles per consecutive trip up to `maxCooldownMs`. */
  providerCooldownMs: number;
  /** First cooldown after quota exhaustion, which is definitive and usually lasts longer. */
  quotaCooldownMs: number;
  maxCooldownMs: number;
  /** Cap on the consecutive trip counter, and therefore on the backoff exponent. */
  maxTripCount: number;
  /** A closed record untouched this long is dropped, so old failures never count as consecutive. */
  staleAfterMs: number;
  /** Cap on persisted records. */
  maxRecords: number;
};

const MINUTE_MS = 60_000;
/** Bounds a counter that only needs to reach the trip threshold. */
const MAX_CONSECUTIVE_FAILURES = 1000;

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = Object.freeze({
  endpointFailureThreshold: 3,
  providerFailureThreshold: 2,
  endpointCooldownMs: MINUTE_MS,
  providerCooldownMs: 5 * MINUTE_MS,
  quotaCooldownMs: 15 * MINUTE_MS,
  maxCooldownMs: 60 * MINUTE_MS,
  maxTripCount: 8,
  staleAfterMs: 60 * MINUTE_MS,
  maxRecords: 256,
});

/**
 * Authentication and quota belong to the account at a provider, so they open the whole provider.
 * Rate limits, server errors, timeouts, and transport failures are attributed to the endpoint.
 */
function signalScope(signal: CircuitFailureSignal): CircuitScope {
  return signal === "auth" || signal === "quota" ? "provider" : "endpoint";
}

function endpointKey(provider: string, modelId: string): string {
  return `endpoint:${provider}/${modelId}`;
}

function providerKey(provider: string): string {
  return `provider:${provider}`;
}

function effectiveState(record: CircuitRecord, now: number): CircuitState {
  if (record.state === "open" && record.openedUntil !== undefined && now >= record.openedUntil) return "half_open";
  return record.state;
}

function cooldownFor(signal: CircuitFailureSignal, tripCount: number, config: CircuitBreakerConfig): number {
  const scope = signalScope(signal);
  const base =
    signal === "quota"
      ? config.quotaCooldownMs
      : scope === "provider"
        ? config.providerCooldownMs
        : config.endpointCooldownMs;
  const exponent = Math.max(0, Math.min(tripCount, config.maxTripCount) - 1);
  return Math.min(base * 2 ** exponent, config.maxCooldownMs);
}

function transitionOf(
  record: CircuitRecord,
  from: CircuitState,
  at: number,
  cause: CircuitTransitionCause = "observed",
): CircuitTransition {
  return {
    scope: record.scope,
    provider: record.provider,
    ...(record.modelId === undefined ? {} : { modelId: record.modelId }),
    from,
    to: record.state,
    at,
    ...(record.lastSignal === undefined ? {} : { signal: record.lastSignal }),
    consecutiveFailures: record.consecutiveFailures,
    tripCount: record.tripCount,
    ...(record.openedUntil === undefined ? {} : { openedUntil: record.openedUntil }),
    ...(cause === "observed" ? {} : { cause }),
  };
}

/**
 * Materializes expired open circuits as half-open so the time-based transition is recorded once.
 * Selection does not depend on calling this: an expired open circuit is already usable.
 */
export function advanceCircuits(store: CircuitStore, now: number): CircuitUpdate {
  const next = new Map(store);
  const transitions: CircuitTransition[] = [];
  for (const [key, record] of store) {
    if (record.state !== "open" || effectiveState(record, now) !== "half_open") continue;
    const at = record.openedUntil ?? now;
    // Expiry keeps the timestamp of the most recent availability observation and the cooldown deadline.
    const halfOpen: CircuitRecord = { ...record, state: "half_open" };
    next.set(key, halfOpen);
    transitions.push(transitionOf(halfOpen, "open", at, "cooldown"));
  }
  return { store: transitions.length ? next : store, transitions };
}

function failRecord(
  existing: CircuitRecord | undefined,
  identity: Pick<CircuitRecord, "scope" | "provider" | "modelId">,
  signal: CircuitFailureSignal,
  now: number,
  config: CircuitBreakerConfig,
  cause: CircuitTransitionCause,
): { record: CircuitRecord; transition?: CircuitTransition } {
  const from = existing?.state ?? "closed";
  // An attempt that reached a still-open circuit (an operator selection, or a race with another
  // process) does not extend its cooldown; the circuit is already doing its job.
  if (existing && from === "open") return { record: existing };
  // A failure observed during the cooldown that preceded this half-open state is not a trial result.
  if (existing && from === "half_open" && existing.openedUntil !== undefined && now < existing.openedUntil) {
    return { record: existing };
  }
  // A failure observed before a newer answered request is no longer consecutive evidence.
  if (existing?.lastSuccessAt !== undefined && now < existing.lastSuccessAt) return { record: existing };
  if (existing?.consecutiveFailures === 0 && existing.updatedAt > now) return { record: existing };
  // A failure applied late that is older than the stale window is not consecutive with newer evidence.
  if (existing && existing.updatedAt - now >= config.staleAfterMs) return { record: existing };
  const lastSuccess = existing?.lastSuccessAt === undefined ? {} : { lastSuccessAt: existing.lastSuccessAt };
  const observedAt = Math.max(now, existing?.updatedAt ?? now);
  const consecutiveFailures = Math.min((existing?.consecutiveFailures ?? 0) + 1, MAX_CONSECUTIVE_FAILURES);
  const threshold =
    signal === "quota"
      ? 1
      : identity.scope === "provider"
        ? config.providerFailureThreshold
        : config.endpointFailureThreshold;
  // A half-open circuit admitted exactly one trial attempt; its failure re-opens immediately.
  const trips = from === "half_open" || consecutiveFailures >= threshold;
  if (!trips) {
    return {
      record: {
        ...identity,
        state: "closed",
        consecutiveFailures,
        tripCount: existing?.tripCount ?? 0,
        updatedAt: observedAt,
        ...lastSuccess,
        lastSignal: signal,
      },
    };
  }
  const tripCount = Math.min((existing?.tripCount ?? 0) + 1, config.maxTripCount);
  const record: CircuitRecord = {
    ...identity,
    state: "open",
    consecutiveFailures,
    tripCount,
    openedUntil: observedAt + cooldownFor(signal, tripCount, config),
    updatedAt: observedAt,
    ...lastSuccess,
    lastSignal: signal,
  };
  return { record, transition: transitionOf(record, from, observedAt, cause) };
}

/** Records one availability failure against the endpoint or, for account-level signals, the provider. */
export function recordCircuitFailure(
  store: CircuitStore,
  input: { provider: string; modelId: string; signal: CircuitFailureSignal; now: number; cause?: "observed" | "probe" },
  config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER_CONFIG,
): CircuitUpdate {
  const advanced = advanceCircuits(store, input.now);
  // Prune first: a stale closed failure must not count as consecutive with this observation.
  const next = new Map(pruneCircuits(advanced.store, input.now, config));
  const transitions = [...advanced.transitions];
  const scope = signalScope(input.signal);
  const key = scope === "provider" ? providerKey(input.provider) : endpointKey(input.provider, input.modelId);
  const identity =
    scope === "provider"
      ? { scope, provider: input.provider }
      : { scope, provider: input.provider, modelId: input.modelId };
  const { record, transition } = failRecord(
    next.get(key),
    identity,
    input.signal,
    input.now,
    config,
    input.cause ?? "observed",
  );
  next.set(key, record);
  if (transition) {
    transitions.push(transition);
    if (scope === "provider") revokeEndpointProbeClaims(next, input.provider);
  }
  return { store: pruneCircuits(next, input.now, config), transitions };
}

/**
 * Records an attempt that the endpoint answered. It closes the endpoint and its provider: the
 * provider has demonstrably served a request with this account. Both records keep the success time,
 * even when already healthy, so a failure observed earlier but applied later cannot count against
 * them. That costs one state write per answered request.
 */
export function recordCircuitSuccess(
  store: CircuitStore,
  input: { provider: string; modelId: string; now: number; cause?: "observed" | "probe" },
  config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER_CONFIG,
): CircuitUpdate {
  const advanced = advanceCircuits(store, input.now);
  // Prune first: a stale closed failure must not count as consecutive with this observation.
  const next = new Map(pruneCircuits(advanced.store, input.now, config));
  const transitions = [...advanced.transitions];
  let changed = advanced.transitions.length > 0;
  for (const key of [endpointKey(input.provider, input.modelId), providerKey(input.provider)]) {
    const existing = next.get(key);
    // A success at the recorded success time is a duplicate only if no failure was applied since;
    // within one millisecond, application order is the only ordering evidence.
    if (
      existing?.lastSuccessAt !== undefined &&
      (existing.lastSuccessAt > input.now ||
        (existing.lastSuccessAt === input.now && existing.consecutiveFailures === 0 && existing.state === "closed"))
    ) {
      continue;
    }
    // A failure another process recorded after this success is newer evidence; keep it, but remember
    // the success so failures observed before it stay ignored.
    if (existing && existing.updatedAt > input.now) {
      next.set(key, { ...existing, lastSuccessAt: input.now });
      changed = true;
      continue;
    }
    // Success on a still-open circuit only happens outside router selection; it is still evidence.
    const closed: CircuitRecord =
      key === providerKey(input.provider)
        ? {
            scope: "provider",
            provider: input.provider,
            state: "closed",
            consecutiveFailures: 0,
            tripCount: 0,
            updatedAt: input.now,
            lastSuccessAt: input.now,
          }
        : {
            scope: "endpoint",
            provider: input.provider,
            modelId: input.modelId,
            state: "closed",
            consecutiveFailures: 0,
            tripCount: 0,
            updatedAt: input.now,
            lastSuccessAt: input.now,
          };
    next.set(key, closed);
    changed = true;
    if (existing && existing.state !== "closed") {
      transitions.push(transitionOf(closed, existing.state, input.now, input.cause ?? "observed"));
    }
  }
  return { store: changed ? pruneCircuits(next, input.now, config) : store, transitions };
}

export type CircuitVerdict = { usable: true; state: "closed" | "half_open" } | { usable: false; reason: string };

/**
 * How router selection re-admits a half-open circuit. `passive` admits the next real attempt as the
 * trial. `probe` holds a half-open circuit out of selection until a health probe closes it, but only
 * for `graceMs` after its cooldown expired: if no probe could run in that window (probing disabled
 * in every process, no credentials, a crashed prober), selection falls back to passive admission so
 * a recovered endpoint is never stranded.
 */
export type CircuitAdmission = { mode: "passive" } | { mode: "probe"; graceMs: number };

const PASSIVE_ADMISSION: CircuitAdmission = Object.freeze({ mode: "passive" });

function circuitsForEndpoint(store: CircuitStore, provider: string, modelId: string) {
  return [store.get(providerKey(provider)), store.get(endpointKey(provider, modelId))];
}

/** Discard pending endpoint results after a provider trip, retaining the lease deadline to prevent overlapping probes. */
function revokeEndpointProbeClaims(store: Map<string, CircuitRecord>, provider: string): void {
  for (const [key, record] of store) {
    if (record.scope !== "endpoint" || record.provider !== provider || record.probeLeaseId === undefined) continue;
    const endpoint = { ...record };
    delete endpoint.probeLeaseId;
    store.set(key, endpoint);
  }
}

function isHealthyProviderRecord(record: CircuitRecord | undefined): boolean {
  return record?.state === "closed" && record.consecutiveFailures === 0 && record.lastSuccessAt === record.updatedAt;
}

/** Whether router selection may use an endpoint. A provider circuit covers every endpoint it serves. */
export function circuitVerdict(
  store: CircuitStore,
  provider: string,
  modelId: string,
  now: number,
  admission: CircuitAdmission = PASSIVE_ADMISSION,
): CircuitVerdict {
  let halfOpen = false;
  for (const record of circuitsForEndpoint(store, provider, modelId)) {
    if (!record) continue;
    const state = effectiveState(record, now);
    if (state === "open") {
      const until = record.openedUntil === undefined ? "" : ` until ${new Date(record.openedUntil).toISOString()}`;
      const signal = record.lastSignal === undefined ? "" : ` after ${record.lastSignal}`;
      return { usable: false, reason: `${record.scope} circuit open${until}${signal}` };
    }
    if (state === "half_open") {
      if (admission.mode === "probe" && awaitingProbe(record, now, admission.graceMs)) {
        return { usable: false, reason: `${record.scope} circuit half-open awaiting health probe` };
      }
      halfOpen = true;
    }
  }
  return { usable: true, state: halfOpen ? "half_open" : "closed" };
}

/** A half-open record with a cooldown deadline is held for a probe until the grace window ends. */
function awaitingProbe(record: CircuitRecord, now: number, graceMs: number): boolean {
  // Without a deadline (an older writer), there is no bound on the hold, so admit passively.
  if (record.openedUntil === undefined) return false;
  return now < record.openedUntil + Math.max(0, graceMs);
}

function targetKey(target: CircuitTarget): string {
  return target.modelId === undefined ? providerKey(target.provider) : endpointKey(target.provider, target.modelId);
}

function matchesTarget(record: CircuitRecord, target: CircuitTarget | "all"): boolean {
  if (target === "all") return true;
  if (record.provider !== target.provider) return false;
  // A provider target covers the provider circuit and every endpoint circuit it serves.
  return target.modelId === undefined || (record.scope === "endpoint" && record.modelId === target.modelId);
}

/** A provider probe conflicts with any endpoint probe for the same provider. */
export function hasConflictingHealthProbeLease(store: CircuitStore, target: CircuitTarget, now: number): boolean {
  const holdsLease = (record: CircuitRecord | undefined) =>
    record?.probeLeaseUntil !== undefined && now < record.probeLeaseUntil;
  if (holdsLease(store.get(providerKey(target.provider)))) return true;
  if (target.modelId !== undefined) return holdsLease(store.get(endpointKey(target.provider, target.modelId)));
  for (const record of store.values()) {
    if (record.scope === "endpoint" && record.provider === target.provider && holdsLease(record)) return true;
  }
  return false;
}

export type HealthProbeClaim = {
  expiresAt: number;
  matches(store: CircuitStore, now: number, signal?: CircuitFailureSignal): boolean;
};

/**
 * Claims the health probe of one effectively half-open circuit for `leaseMs`. An unexpired lease
 * on the target or an overlapping provider/endpoint circuit blocks the claim. The claim is not
 * an observation and does not change the circuit state.
 */
export function claimHealthProbe(
  store: CircuitStore,
  target: CircuitTarget,
  now: number,
  leaseMs: number,
  probe: { modelId: string; leaseId: string },
): CircuitUpdate & ({ claimed: true; claim: HealthProbeClaim } | { claimed: false }) {
  const advanced = advanceCircuits(store, now);
  const key = targetKey(target);
  const record = advanced.store.get(key);
  if (!record || effectiveState(record, now) !== "half_open") return { ...advanced, claimed: false };
  if (hasConflictingHealthProbeLease(advanced.store, target, now)) return { ...advanced, claimed: false };
  const expiresAt = now + Math.max(1, leaseMs);
  const next = new Map(advanced.store);
  next.set(key, { ...record, probeLeaseUntil: expiresAt, probeLeaseId: probe.leaseId });
  const { provider } = target;
  const { modelId } = probe;
  const [claimedProvider, claimedEndpoint] = circuitsForEndpoint(next, provider, modelId);
  return {
    store: next,
    transitions: advanced.transitions,
    claimed: true,
    claim: {
      expiresAt,
      matches: (latest, checkedAt, signal) => {
        if (checkedAt >= expiresAt) return false;
        const [currentProvider, currentEndpoint] = circuitsForEndpoint(latest, provider, modelId);
        if (!isDeepStrictEqual(currentEndpoint, claimedEndpoint)) return false;
        if (isDeepStrictEqual(currentProvider, claimedProvider)) return true;
        // An endpoint result can survive a sibling success while the provider remains healthy.
        // Provider trips revoke endpoint claim IDs and provider resets remove the endpoint records.
        return (
          target.modelId !== undefined &&
          (signal === undefined || signalScope(signal) === "endpoint") &&
          (claimedProvider === undefined || isHealthyProviderRecord(claimedProvider)) &&
          isHealthyProviderRecord(currentProvider)
        );
      },
    },
  };
}

/**
 * Operator reset: forgets every matching record, so the endpoints are closed with no failure history
 * or backoff. It records no success time, because nothing was observed to succeed.
 */
export function resetCircuits(store: CircuitStore, target: CircuitTarget | "all", now: number): CircuitUpdate {
  const next = new Map(store);
  const transitions: CircuitTransition[] = [];
  for (const [key, record] of store) {
    if (!matchesTarget(record, target)) continue;
    next.delete(key);
    const from = effectiveState(record, now);
    if (from === "closed") continue;
    const closed: CircuitRecord = { ...record, state: "closed", consecutiveFailures: 0, tripCount: 0 };
    delete closed.openedUntil;
    delete closed.lastSignal;
    transitions.push(transitionOf(closed, from, now, "operator"));
  }
  return { store: transitions.length || next.size !== store.size ? next : store, transitions };
}

/**
 * Operator trip: opens one endpoint or provider circuit for `durationMs`, bounded by the configured
 * maximum cooldown. A later trip replaces the deadline. It keeps the backoff counter unchanged, so an
 * operator trip neither shortens nor lengthens automatic backoff.
 */
export function tripCircuit(
  store: CircuitStore,
  target: CircuitTarget,
  now: number,
  durationMs: number,
  config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER_CONFIG,
): CircuitUpdate {
  const key = targetKey(target);
  const existing = store.get(key);
  const from = existing ? effectiveState(existing, now) : "closed";
  const bounded = Math.min(Math.max(1, Math.floor(durationMs)), config.maxCooldownMs);
  const record: CircuitRecord = {
    ...(target.modelId === undefined
      ? { scope: "provider", provider: target.provider }
      : { scope: "endpoint", provider: target.provider, modelId: target.modelId }),
    state: "open",
    consecutiveFailures: existing?.consecutiveFailures ?? 0,
    tripCount: existing?.tripCount ?? 0,
    openedUntil: now + bounded,
    updatedAt: Math.max(now, existing?.updatedAt ?? now),
    ...(existing?.lastSuccessAt === undefined ? {} : { lastSuccessAt: existing.lastSuccessAt }),
    ...(existing?.lastSignal === undefined ? {} : { lastSignal: existing.lastSignal }),
    // Revoke the result while keeping the time reservation for any request still in flight.
    ...(existing?.probeLeaseUntil !== undefined && now < existing.probeLeaseUntil
      ? { probeLeaseUntil: existing.probeLeaseUntil }
      : {}),
  };
  const next = new Map(store);
  next.set(key, record);
  if (record.scope === "provider") revokeEndpointProbeClaims(next, target.provider);
  return { store: pruneCircuits(next, now, config), transitions: [transitionOf(record, from, now, "operator")] };
}

/** One row of the operator view of persisted circuits; `state` is the effective state at `now`. */
export type CircuitInspection = {
  scope: CircuitScope;
  provider: string;
  modelId?: string;
  state: CircuitState;
  consecutiveFailures: number;
  tripCount: number;
  lastSignal?: CircuitFailureSignal;
  openedUntil?: number;
  probeLeaseUntil?: number;
};

/** Every persisted record with its effective state, providers before their endpoints. */
export function inspectCircuits(store: CircuitStore, now: number): CircuitInspection[] {
  return [...store.values()]
    .sort(
      (left, right) =>
        left.provider.localeCompare(right.provider) ||
        (left.scope === right.scope ? 0 : left.scope === "provider" ? -1 : 1) ||
        (left.modelId ?? "").localeCompare(right.modelId ?? ""),
    )
    .map((record) => ({
      scope: record.scope,
      provider: record.provider,
      ...(record.modelId === undefined ? {} : { modelId: record.modelId }),
      state: effectiveState(record, now),
      consecutiveFailures: record.consecutiveFailures,
      tripCount: record.tripCount,
      ...(record.lastSignal === undefined ? {} : { lastSignal: record.lastSignal }),
      ...(record.openedUntil === undefined ? {} : { openedUntil: record.openedUntil }),
      ...(record.probeLeaseUntil !== undefined && now < record.probeLeaseUntil
        ? { probeLeaseUntil: record.probeLeaseUntil }
        : {}),
    }));
}

/** Effectively half-open records, oldest cooldown expiry first: the ones a health probe may test. */
export function halfOpenCircuits(store: CircuitStore, now: number): CircuitRecord[] {
  return [...store.values()]
    .filter((record) => effectiveState(record, now) === "half_open")
    .sort(
      (left, right) =>
        (left.openedUntil ?? 0) - (right.openedUntil ?? 0) || recordKey(left).localeCompare(recordKey(right)),
    );
}

/**
 * Drops stale closed records (old failures are not consecutive with new ones), then bounds the store,
 * evicting the oldest closed records before the oldest open ones.
 */
function pruneCircuits(store: CircuitStore, now: number, config: CircuitBreakerConfig): CircuitStore {
  const kept = [...store].filter(
    ([, record]) => record.state !== "closed" || now - record.updatedAt < config.staleAfterMs,
  );
  if (kept.length > config.maxRecords) {
    kept.sort(([, left], [, right]) => {
      const leftClosed = left.state === "closed" ? 0 : 1;
      const rightClosed = right.state === "closed" ? 0 : 1;
      return leftClosed - rightClosed || left.updatedAt - right.updatedAt;
    });
    kept.splice(0, kept.length - config.maxRecords);
  }
  return new Map(kept);
}

const RATE_LIMIT_MESSAGE =
  /\b(?:too many requests|rate_limit_(?:error|exceeded)|rate limit(?:ed| (?:exceeded|reached|hit))|ThrottlingException)\b/i;
const SERVER_ERROR_MESSAGE =
  /\b(?:overloaded(?:_error)?|service unavailable|internal server error|bad gateway|gateway timeout|ServiceUnavailableException)\b/i;

/**
 * HTTP status at the start of a provider error, in the shapes Pi and provider SDKs produce:
 * `429: {...}`, `429 Too Many Requests`, `Anthropic API error (503): ...`, `HTTP 503 ...`, or `... status code 503`.
 * A number elsewhere in the text (for example a validation limit) is not a status.
 */
function statusFromErrorMessage(message: string): number | undefined {
  const match =
    /^\s*(?:[\w .-]+ API error \(([1-5]\d\d)\):|([1-5]\d\d)(?:\s|:|$))/i.exec(message) ??
    /\b(?:status code|HTTP(?: status)?)\s+([1-5]\d\d)\b/i.exec(message);
  const code = match?.slice(1).find(Boolean);
  return code === undefined ? undefined : Number(code);
}

/**
 * Maps the observable outcome of a failed attempt to a breaker signal. Errors that say nothing about
 * availability (a malformed request, a refusal, a model-side error) return `undefined`.
 */
export function classifyAvailabilitySignal(input: {
  status?: number;
  errorMessage?: string;
}): CircuitFailureSignal | undefined {
  const message = input.errorMessage ?? "";
  if (isProviderQuotaExhaustionError(message)) return "quota";
  const status = input.status ?? statusFromErrorMessage(message);
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408) return "timeout";
  if (status !== undefined && status >= 500 && status < 600) return "server_error";
  // Any other client error is a request problem, whatever its body mentions.
  if (status !== undefined && status >= 400 && status < 500) return undefined;
  if (/\btime[sd]?\s?out\b|timed out|ETIMEDOUT|deadline exceeded/i.test(message)) return "timeout";
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network error/i.test(message)) {
    return "transport";
  }
  // Without a status, only explicit provider phrases and error codes count, never a bare word or number.
  if (RATE_LIMIT_MESSAGE.test(message)) return "rate_limit";
  if (SERVER_ERROR_MESSAGE.test(message)) return "server_error";
  return undefined;
}

export const CIRCUIT_STORE_SCHEMA_VERSION = 1;

/** Largest epoch-ms value `Date` can represent. */
const MAX_DATE_MS = 8.64e15;

function isFiniteNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isEpochMs(value: unknown): value is number {
  return isFiniteNonnegative(value) && value <= MAX_DATE_MS;
}

function parseRecord(value: unknown): CircuitRecord | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const scope = raw.scope;
  if (scope !== "endpoint" && scope !== "provider") return undefined;
  if (typeof raw.provider !== "string" || raw.provider.length === 0) return undefined;
  if (scope === "endpoint" && (typeof raw.modelId !== "string" || raw.modelId.length === 0)) return undefined;
  const state = raw.state;
  if (state !== "closed" && state !== "open" && state !== "half_open") return undefined;
  if (!isFiniteNonnegative(raw.consecutiveFailures) || !isFiniteNonnegative(raw.tripCount)) return undefined;
  if (!isEpochMs(raw.updatedAt)) return undefined;
  if (state === "open" && !isEpochMs(raw.openedUntil)) return undefined;
  const lastSignal = CIRCUIT_FAILURE_SIGNALS.find((signal) => signal === raw.lastSignal);
  // Older writers omit these optional fields; an invalid value is dropped rather than the record.
  const keepsCooldown = (state === "open" || state === "half_open") && isEpochMs(raw.openedUntil);
  const keepsLease = state !== "closed" && isEpochMs(raw.probeLeaseUntil);
  return {
    scope,
    provider: raw.provider,
    ...(scope === "endpoint" ? { modelId: raw.modelId as string } : {}),
    state,
    consecutiveFailures: Math.floor(raw.consecutiveFailures),
    tripCount: Math.floor(raw.tripCount),
    ...(keepsCooldown ? { openedUntil: raw.openedUntil as number } : {}),
    updatedAt: raw.updatedAt,
    ...(isEpochMs(raw.lastSuccessAt) ? { lastSuccessAt: raw.lastSuccessAt } : {}),
    ...(lastSignal ? { lastSignal } : {}),
    ...(keepsLease ? { probeLeaseUntil: raw.probeLeaseUntil as number } : {}),
    ...(keepsLease && typeof raw.probeLeaseId === "string" ? { probeLeaseId: raw.probeLeaseId } : {}),
  };
}

function recordKey(record: CircuitRecord): string {
  return record.scope === "provider"
    ? providerKey(record.provider)
    : endpointKey(record.provider, record.modelId ?? "");
}

/**
 * Decodes persisted breaker state. A missing or foreign-schema value resets to an all-closed store.
 * Malformed records are dropped individually so they cannot exclude a healthy route.
 */
export function parseCircuitStore(value: unknown): CircuitStore {
  if (value === null || typeof value !== "object") return new Map();
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== CIRCUIT_STORE_SCHEMA_VERSION || !Array.isArray(raw.records)) return new Map();
  const store = new Map<string, CircuitRecord>();
  for (const entry of raw.records) {
    const record = parseRecord(entry);
    if (record) store.set(recordKey(record), record);
  }
  return store;
}

export function serializeCircuitStore(store: CircuitStore): {
  schemaVersion: typeof CIRCUIT_STORE_SCHEMA_VERSION;
  records: CircuitRecord[];
} {
  return {
    schemaVersion: CIRCUIT_STORE_SCHEMA_VERSION,
    records: [...store.values()].sort((left, right) => recordKey(left).localeCompare(recordKey(right))),
  };
}
