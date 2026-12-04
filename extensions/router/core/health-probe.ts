/**
 * Bounded, synthetic health probes for half-open circuits (nigel-upstart/pi-buildout#54).
 *
 * A probe is one tiny request whose entire content is the constant text below. It never carries a
 * system prompt, message, tool, file, path, session identifier, or metadata from the repository or
 * the user's conversation: the request builder accepts no such input, so isolation is a property of
 * the type rather than a filter applied afterwards.
 *
 * Deadlines. The router owns the only clock. Pi 1.6.0 adapters interpret `timeoutMs` differently
 * (see `ADAPTER_TIMEOUT_SEMANTICS`) and several retry internally, so an adapter timeout layered on a
 * router deadline would double count: each retry would get its own full timeout. A probe therefore
 * passes the router deadline as `timeoutMs`, disables Pi-level retries, and aborts through its own
 * signal when the deadline passes, so the worst case is the router deadline for every adapter.
 *
 * Cancellation. Aborting a probe is local: it closes the HTTP or WebSocket stream. No Pi 1.6.0 adapter
 * sends a remote cancel for a streamed request (`cancelDeferred` exists only for deferred handles,
 * which probes never request), so the remote request may still complete and bill. The outcome
 * therefore records the remote state as `unknown`, never `cancelled`. That is acceptable only
 * because a probe is stateless: no session identifier, no continuation state, no prompt caching.
 */
import { classifyAvailabilitySignal } from "./circuit-breaker.ts";
import type { CircuitFailureSignal, CircuitRecord, CircuitStore } from "./circuit-breaker.ts";

const MINUTE_MS = 60_000;

export type HealthProbeConfig = {
  /** Router deadline for one probe, end to end. */
  deadlineMs: number;
  /** Cross-process probe lease; longer than the deadline so a slow probe keeps its claim. */
  leaseMs: number;
  /** Probes started by one background sweep; sweeps run only at routing boundaries. */
  maxProbesPerSweep: number;
  /** How long after cooldown expiry selection waits for a probe before admitting passively. */
  admissionGraceMs: number;
  /** Output ceiling; the expected answer is one short word. */
  maxTokens: number;
};

export const DEFAULT_HEALTH_PROBE_CONFIG: HealthProbeConfig = Object.freeze({
  deadlineMs: 10_000,
  leaseMs: 30_000,
  maxProbesPerSweep: 1,
  admissionGraceMs: 2 * MINUTE_MS,
  maxTokens: 16,
});

/** The complete probe prompt. Nothing else is ever sent. */
export const HEALTH_PROBE_PROMPT = "Health check. Reply with exactly: OK";

/** Provider-neutral request shape: one constant user message, no system prompt, no tools. */
export type HealthProbeContext = {
  messages: [{ role: "user"; content: [{ type: "text"; text: typeof HEALTH_PROBE_PROMPT }]; timestamp: number }];
};

/** Builds the probe context. It takes only a timestamp, so no repository or user content can reach it. */
export function buildHealthProbeContext(now: number): HealthProbeContext {
  return { messages: [{ role: "user", content: [{ type: "text", text: HEALTH_PROBE_PROMPT }], timestamp: now }] };
}

/**
 * Transport options for a probe. The adapter timeout equals the router deadline instead of adding to
 * it, Pi-level retries are disabled so per-attempt timeouts cannot multiply, and every field that
 * could carry or create remote state is left unset or disabled. Reasoning is left at Pi's default
 * (off) because the supported effort levels differ per endpoint and an unsupported one would fail a
 * healthy endpoint; a 16-token ceiling that a reasoning model exhausts still ends as `length`, which
 * counts as answered.
 */
export function healthProbeRequestOptions(
  signal: AbortSignal,
  config: HealthProbeConfig = DEFAULT_HEALTH_PROBE_CONFIG,
): {
  signal: AbortSignal;
  timeoutMs: number;
  websocketConnectTimeoutMs: number;
  maxRetries: 0;
  maxTokens: number;
  cacheRetention: "none";
  disableContinuation: true;
} {
  return {
    signal,
    timeoutMs: config.deadlineMs,
    websocketConnectTimeoutMs: config.deadlineMs,
    maxRetries: 0,
    maxTokens: config.maxTokens,
    cacheRetention: "none",
    disableContinuation: true,
  };
}

/** What `timeoutMs` bounds in one adapter; `none` means only the abort signal bounds the request. */
type TimeoutScope = "per_attempt" | "response_headers" | "stream_idle" | "none";

export type AdapterTimeoutSemantics = {
  timeoutMs: TimeoutScope;
  /** Retries the adapter performs that `maxRetries: 0` does not disable. */
  residualRetries: "none" | "sdk_internal";
  /** Every adapter aborts locally; none issues a remote cancel for a streamed request. */
  remoteCancellation: "none";
};

/**
 * Reviewed against `@earendil-works/pi-ai` 1.6.0 (`dist/api/*.js`); review on upgrade. Under a probe's
 * options the router's abort signal bounds every row, so a residual adapter retry stays inside the
 * same deadline rather than adding to it.
 */
export const ADAPTER_TIMEOUT_SEMANTICS: Readonly<Record<string, AdapterTimeoutSemantics>> = Object.freeze({
  // SDK `timeout` per attempt, Pi retry loop (`retryProviderRequest`) honoring `maxRetries`.
  "anthropic-messages": { timeoutMs: "per_attempt", residualRetries: "none", remoteCancellation: "none" },
  "openai-completions": { timeoutMs: "per_attempt", residualRetries: "none", remoteCancellation: "none" },
  "openai-responses": { timeoutMs: "per_attempt", residualRetries: "none", remoteCancellation: "none" },
  "azure-openai-responses": { timeoutMs: "per_attempt", residualRetries: "none", remoteCancellation: "none" },
  // SSE and WebSocket idle timeout; WebSocket connect has its own `websocketConnectTimeoutMs`.
  "openai-codex-responses": { timeoutMs: "stream_idle", residualRetries: "none", remoteCancellation: "none" },
  // Covers only the wait for response headers (default 60 s when unset).
  "mistral-conversations": { timeoutMs: "response_headers", residualRetries: "none", remoteCancellation: "none" },
  // Ignore `timeoutMs`; AWS SDK standard retry still runs inside the abort signal.
  "bedrock-converse-stream": { timeoutMs: "none", residualRetries: "sdk_internal", remoteCancellation: "none" },
  "google-generative-ai": { timeoutMs: "none", residualRetries: "none", remoteCancellation: "none" },
  "google-vertex": { timeoutMs: "none", residualRetries: "none", remoteCancellation: "none" },
  "pi-messages": { timeoutMs: "none", residualRetries: "none", remoteCancellation: "none" },
});

const UNREVIEWED_ADAPTER: AdapterTimeoutSemantics = Object.freeze({
  timeoutMs: "none",
  residualRetries: "sdk_internal",
  remoteCancellation: "none",
});

/** Unknown adapters are assumed to ignore `timeoutMs` and retry, so the signal alone bounds them. */
export function adapterTimeoutSemantics(api: string): AdapterTimeoutSemantics {
  return ADAPTER_TIMEOUT_SEMANTICS[api] ?? UNREVIEWED_ADAPTER;
}

/**
 * Remote state after a probe: `answered` when the endpoint returned a response (success or error),
 * `not_sent` when no request left the process, and `unknown` when the request may still be running
 * remotely (aborted, timed out, or lost in transport). It is never `cancelled`: see the module note.
 */
type ProbeRemoteState = "answered" | "unknown" | "not_sent";

export type HealthProbeOutcome =
  | { kind: "healthy"; remoteState: "answered" }
  | { kind: "unhealthy"; signal: CircuitFailureSignal; remoteState: ProbeRemoteState }
  /**
   * No availability evidence: the caller cancelled it, the failure says nothing about availability,
   * or the probe could not be sent (endpoint left the registry, no credentials).
   */
  | { kind: "inconclusive"; reason: "cancelled" | "no_signal" | "unavailable"; remoteState: ProbeRemoteState };

/**
 * Maps one probe result to health evidence. Any answered request is healthy, as for real attempts;
 * the answer text is not inspected because quality is not availability. A probe that hit the
 * router deadline is a timeout. A probe cancelled for any other reason (session shutdown, router
 * off) is no evidence at all.
 */
export function classifyHealthProbeOutcome(input: {
  stopReason?: string;
  errorMessage?: string;
  /** HTTP status observed by the adapter, independent of its error message. */
  status?: number;
  deadlineExpired: boolean;
  cancelled: boolean;
}): HealthProbeOutcome {
  if (input.deadlineExpired) return { kind: "unhealthy", signal: "timeout", remoteState: "unknown" };
  if (input.cancelled || input.stopReason === "aborted") {
    return { kind: "inconclusive", reason: "cancelled", remoteState: "unknown" };
  }
  if (input.stopReason === "stop" || input.stopReason === "length" || input.stopReason === "toolUse") {
    return { kind: "healthy", remoteState: "answered" };
  }
  const status = input.status;
  const responseObserved = status !== undefined && Number.isInteger(status) && status >= 100 && status < 600;
  const signal = classifyAvailabilitySignal({
    ...(responseObserved && status >= 400 ? { status } : {}),
    ...(input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage }),
  });
  const remoteState: ProbeRemoteState = responseObserved ? "answered" : "unknown";
  return signal === undefined
    ? { kind: "inconclusive", reason: "no_signal", remoteState }
    : { kind: "unhealthy", signal, remoteState };
}

export type HealthProbeTarget = { provider: string; modelId: string; scope: CircuitRecord["scope"] };

/**
 * Chooses which half-open circuits a background sweep probes, oldest cooldown expiry first, at most
 * `maxProbes`. An endpoint circuit is probed on its own endpoint; a provider circuit on its first
 * listed endpoint whose own circuit is not open. Only endpoints in `endpoints` (the operator's scope)
 * are probed, a circuit whose probe lease is still held elsewhere is skipped, and each provider is
 * probed at most once per sweep.
 */
export function selectHealthProbeTargets(
  halfOpen: readonly CircuitRecord[],
  endpoints: readonly { provider: string; modelId: string }[],
  store: CircuitStore,
  now: number,
  maxProbes: number,
): HealthProbeTarget[] {
  const targets: HealthProbeTarget[] = [];
  const providers = new Set<string>();
  const inScope = (provider: string, modelId: string) =>
    endpoints.some((endpoint) => endpoint.provider === provider && endpoint.modelId === modelId);
  for (const record of halfOpen) {
    if (targets.length >= Math.max(0, Math.floor(maxProbes))) break;
    if (providers.has(record.provider)) continue;
    if (record.probeLeaseUntil !== undefined && now < record.probeLeaseUntil) continue;
    let modelId: string | undefined;
    if (record.scope === "endpoint") {
      if (record.modelId !== undefined && inScope(record.provider, record.modelId)) modelId = record.modelId;
    } else {
      modelId = endpoints.find((endpoint) => {
        if (endpoint.provider !== record.provider) return false;
        const own = store.get(`endpoint:${endpoint.provider}/${endpoint.modelId}`);
        return own?.state !== "open" || (own.openedUntil !== undefined && now >= own.openedUntil);
      })?.modelId;
    }
    if (modelId === undefined) continue;
    providers.add(record.provider);
    targets.push({ provider: record.provider, modelId, scope: record.scope });
  }
  return targets;
}
