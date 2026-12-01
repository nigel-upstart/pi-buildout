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
 * test. Background recovery probing is out of scope (nigel-upstart/pi-buildout#54): a circuit only
 * becomes half-open by time and only closes when a real attempt succeeds.
 */
import { isProviderQuotaExhaustionError } from "./fallback.ts";

type CircuitState = "closed" | "open" | "half_open";
type CircuitScope = "endpoint" | "provider";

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
  /** Epoch ms when an open circuit admits a half-open attempt. */
  openedUntil?: number;
  /** Epoch ms of the last change; the newest record wins when processes merge their state. */
  updatedAt: number;
  lastSignal?: CircuitFailureSignal;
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

function transitionOf(record: CircuitRecord, from: CircuitState, at: number): CircuitTransition {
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
    // Keep `updatedAt`: expiry is not new health evidence, so it must not outrank a later success when merged.
    const halfOpen: CircuitRecord = { ...record, state: "half_open" };
    delete halfOpen.openedUntil;
    next.set(key, halfOpen);
    transitions.push(transitionOf(halfOpen, "open", at));
  }
  return { store: next, transitions };
}

function failRecord(
  existing: CircuitRecord | undefined,
  identity: Pick<CircuitRecord, "scope" | "provider" | "modelId">,
  signal: CircuitFailureSignal,
  now: number,
  config: CircuitBreakerConfig,
): { record: CircuitRecord; transition?: CircuitTransition } {
  const from = existing?.state ?? "closed";
  // An attempt that reached a still-open circuit (an operator selection, or a race with another
  // process) does not extend its cooldown; the circuit is already doing its job.
  if (existing && from === "open") return { record: existing };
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
        updatedAt: now,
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
    openedUntil: now + cooldownFor(signal, tripCount, config),
    updatedAt: now,
    lastSignal: signal,
  };
  return { record, transition: transitionOf(record, from, now) };
}

/** Records one availability failure against the endpoint or, for account-level signals, the provider. */
export function recordCircuitFailure(
  store: CircuitStore,
  input: { provider: string; modelId: string; signal: CircuitFailureSignal; now: number },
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
  const { record, transition } = failRecord(next.get(key), identity, input.signal, input.now, config);
  next.set(key, record);
  if (transition) transitions.push(transition);
  return { store: pruneCircuits(next, input.now, config), transitions };
}

/**
 * Records an attempt that the endpoint answered. It closes the endpoint and its provider: the
 * provider has demonstrably served a request with this account. A closed record is kept with zero
 * failures as a tombstone, so merging with an older on-disk record from another process cannot
 * resurrect the open state.
 */
export function recordCircuitSuccess(
  store: CircuitStore,
  input: { provider: string; modelId: string; now: number },
  config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER_CONFIG,
): CircuitUpdate {
  const advanced = advanceCircuits(store, input.now);
  // Prune first: a stale closed failure must not count as consecutive with this observation.
  const next = new Map(pruneCircuits(advanced.store, input.now, config));
  const transitions = [...advanced.transitions];
  let changed = advanced.transitions.length > 0;
  for (const key of [endpointKey(input.provider, input.modelId), providerKey(input.provider)]) {
    const existing = next.get(key);
    if (!existing || (existing.state === "closed" && existing.consecutiveFailures === 0)) continue;
    // A failure another process recorded after this success is newer evidence; keep it.
    if (existing.updatedAt > input.now) continue;
    // Success on a still-open circuit only happens outside router selection; it is still evidence.
    const closed: CircuitRecord = {
      scope: existing.scope,
      provider: existing.provider,
      ...(existing.modelId === undefined ? {} : { modelId: existing.modelId }),
      state: "closed",
      consecutiveFailures: 0,
      tripCount: 0,
      updatedAt: input.now,
    };
    next.set(key, closed);
    changed = true;
    if (existing.state !== "closed") transitions.push(transitionOf(closed, existing.state, input.now));
  }
  return { store: changed ? pruneCircuits(next, input.now, config) : store, transitions };
}

export type CircuitVerdict = { usable: true; state: "closed" | "half_open" } | { usable: false; reason: string };

/** Whether router selection may use an endpoint. A provider circuit covers every endpoint it serves. */
export function circuitVerdict(store: CircuitStore, provider: string, modelId: string, now: number): CircuitVerdict {
  let halfOpen = false;
  for (const record of [store.get(providerKey(provider)), store.get(endpointKey(provider, modelId))]) {
    if (!record) continue;
    const state = effectiveState(record, now);
    if (state === "open") {
      const until = record.openedUntil === undefined ? "" : ` until ${new Date(record.openedUntil).toISOString()}`;
      const signal = record.lastSignal === undefined ? "" : ` after ${record.lastSignal}`;
      return { usable: false, reason: `${record.scope} circuit open${until}${signal}` };
    }
    if (state === "half_open") halfOpen = true;
  }
  return { usable: true, state: halfOpen ? "half_open" : "closed" };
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

/** Combines another process's view with this one per key; the newest change wins. */
export function mergeCircuitStores(
  base: CircuitStore,
  local: CircuitStore,
  now: number,
  config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER_CONFIG,
): CircuitStore {
  const merged = new Map(base);
  for (const [key, record] of local) {
    const existing = merged.get(key);
    if (!existing || record.updatedAt >= existing.updatedAt) merged.set(key, record);
  }
  return pruneCircuits(merged, now, config);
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
  const status = input.status;
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status !== undefined && status >= 500) return "server_error";
  if (/\btime[sd]?\s?out\b|timed out|ETIMEDOUT|deadline exceeded/i.test(message)) return "timeout";
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network error/i.test(message)) {
    return "transport";
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(message)) return "rate_limit";
  if (/\b(?:500|502|503|504)\b|overloaded|service unavailable|internal server error/i.test(message)) {
    return "server_error";
  }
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
  return {
    scope,
    provider: raw.provider,
    ...(scope === "endpoint" ? { modelId: raw.modelId as string } : {}),
    state,
    consecutiveFailures: Math.floor(raw.consecutiveFailures),
    tripCount: Math.floor(raw.tripCount),
    ...(state === "open" ? { openedUntil: raw.openedUntil as number } : {}),
    updatedAt: raw.updatedAt,
    ...(lastSignal ? { lastSignal } : {}),
  };
}

function recordKey(record: CircuitRecord): string {
  return record.scope === "provider"
    ? providerKey(record.provider)
    : endpointKey(record.provider, record.modelId ?? "");
}

/**
 * Reads persisted breaker state. A missing, unreadable, or foreign-schema file resets to an empty
 * (all-closed) store, and malformed records are dropped individually: losing breaker state only
 * costs one rediscovery of a failure, while trusting a corrupt record could exclude a healthy route.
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
