import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClassifierAttempt, ClassifierAttemptObservation } from "./classifier.ts";
import type { Archetype } from "./core/archetype.ts";
import {
  isClassifierFailureCategory,
  isHttpStatusClass,
  MAX_CLASSIFIER_CANDIDATE_OUTCOMES,
} from "./core/classifier-failure.ts";
import type {
  ClassifierCandidateOutcome,
  ClassifierFailureCategory,
  HttpStatusClass,
} from "./core/classifier-failure.ts";
import { calculateEndpointEffectiveCost, classifyCacheWriteRate } from "./core/endpoint-cost.ts";
import type { CacheWriteClassification } from "./core/endpoint-cost.ts";
import type { TaskFeatures } from "./core/features.ts";
import type { ProviderWeightBasis, ResolvedProviderWeight } from "./core/provider-weights.ts";
import type { RouteSample } from "./core/routing.ts";

type TelemetryEventKind =
  | "boundary"
  | "classifier_invocation"
  | "classifier_attempt"
  | "secondary_reconciliation"
  | "route_decision"
  | "attempt_completed"
  | "fallback"
  | "outcome"
  | "advisory_step_skipped"
  | "circuit_transition"
  | "health_probe";

/** Correction application/deferral boundary; absent on legacy records. */
export type SecondarySwapBoundary = "idle" | "next_run" | "dropped" | "rejected";

export type RouterTelemetryEvent = {
  version: 1;
  eventId: string;
  timestamp: string;
  kind: TelemetryEventKind;
  sessionId: string;
  taskId?: string;
  routeKey?: string;
  archetype?: Archetype;
  provider?: string;
  modelId?: string;
  effort?: string;
  promptProfileId?: string;
  policyVersion?: string;
  modelSnapshotId?: string;
  /** Endpoint ordering diagnostics captured at event time; absent on pre-PR7 and non-endpoint records. */
  endpointEffectiveCost?: number;
  appliedProviderWeight?: number;
  providerWeightBasis?: ProviderWeightBasis;
  cacheWriteClassification?: CacheWriteClassification;
  data: Record<string, unknown>;
};

export type ClassifierInvocationPurpose = "continuity" | "fresh_task" | "secondary_reconciliation" | "review_child";
type ClassifierInvocationOutcome = "success" | "timeout" | "error";
type ClassifierInvocationResolution = "classified" | "failed_closed" | "retained_continuity" | "new_task" | "none";
type ClassifierAttemptOutcome = "valid" | "invalid" | "error" | "cancelled" | "incomplete";

/** Closed-set failure fields shared by attempt telemetry; never carries provider text. */
type ClassifierFailureDiagnostics = {
  errorCategory?: ClassifierFailureCategory;
  httpStatusClass?: HttpStatusClass;
  candidates?: ClassifierCandidateOutcome[];
};

type ClassifierInvocationAttempt = {
  stage: "primary" | "secondary";
  try: number;
  outcome: ClassifierAttemptOutcome;
  provider?: string;
  modelId?: string;
  latencyMs?: number;
} & ClassifierFailureDiagnostics;

type ClassifierInvocationStage = {
  stage: "primary" | "secondary";
  attemptCount: number;
  completedAttemptCount: number;
  validAttemptCount: number;
};

/**
 * Exactly one summary is emitted per router-level classification request, whether it succeeds,
 * times out, is cancelled, or fails unexpectedly. `classifier_attempt` remains a legacy lower-level
 * diagnostic record for an individual completed schema/transport attempt. Consumers count only
 * `classifier_invocation` for request rates and must never add the two event kinds together.
 */
export type ClassifierInvocationSummary = {
  purpose: ClassifierInvocationPurpose;
  outcome: ClassifierInvocationOutcome;
  resolution: ClassifierInvocationResolution;
  /** Total router-observed wall latency, including retries and secondary classification. */
  wallLatencyMs: number;
  timedOut: boolean;
  cancelled: boolean;
  failedClosed?: boolean;
  attemptCount: number;
  completedAttemptCount: number;
  validAttemptCount: number;
  stages: ClassifierInvocationStage[];
  attempts: ClassifierInvocationAttempt[];
  errorCategory?: "deadline" | "transport_timeout" | "cancelled" | "unexpected";
  /**
   * The stage that held the budget when a router-owned deadline elapsed, and the budget it was
   * given. Present only for `errorCategory: "deadline"`: a provider-thrown timeout is the
   * transport's deadline, not the router's, and a success consumed no budget. Consumers no longer
   * have to infer the stage from the attempt whose outcome is `incomplete`.
   */
  deadlineStage?: "primary" | "secondary";
  stageBudgetMs?: number;
};

export type ClassifierInvocationRun<T> =
  | { status: "completed"; value: T; summary: ClassifierInvocationSummary }
  | { status: "failed"; error?: unknown; summary: ClassifierInvocationSummary };

type TrackedClassifierAttempt = {
  stage: "primary" | "secondary";
  try: number;
  outcome?: Exclude<ClassifierAttemptOutcome, "incomplete">;
  provider?: string;
  modelId?: string;
  latencyMs?: number;
} & ClassifierFailureDiagnostics;

function telemetryIdentifier(value: string | undefined): string | undefined {
  if (!value || value.length > 200 || !/^[a-zA-Z0-9._:/-]+$/.test(value)) return undefined;
  return value;
}

function finiteNonnegative(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Re-validates failure diagnostics at the persistence boundary. Categories and status classes must
 * belong to their closed sets, endpoint identifiers must be identifier-shaped, and the candidate
 * list is capped, so a caller cannot route free-form text into telemetry through these fields.
 */
function sanitizeFailureDiagnostics(input: ClassifierFailureDiagnostics): ClassifierFailureDiagnostics {
  const candidates = input.candidates
    ?.slice(0, MAX_CLASSIFIER_CANDIDATE_OUTCOMES)
    .flatMap<ClassifierCandidateOutcome>((candidate) => {
      const provider = telemetryIdentifier(candidate.provider);
      const modelId = telemetryIdentifier(candidate.modelId);
      if (!provider || !modelId) return [];
      const outcome = candidate.outcome === "success" ? "success" : "failure";
      const latencyMs = finiteNonnegative(candidate.latencyMs);
      return [
        {
          provider,
          modelId,
          outcome,
          ...(outcome === "failure"
            ? { category: isClassifierFailureCategory(candidate.category) ? candidate.category : "unknown" }
            : {}),
          ...(outcome === "failure" && isHttpStatusClass(candidate.httpStatusClass)
            ? { httpStatusClass: candidate.httpStatusClass }
            : {}),
          ...(latencyMs === undefined ? {} : { latencyMs: Math.round(latencyMs) }),
        },
      ];
    });
  return {
    ...(input.errorCategory === undefined
      ? {}
      : { errorCategory: isClassifierFailureCategory(input.errorCategory) ? input.errorCategory : "unknown" }),
    ...(isHttpStatusClass(input.httpStatusClass) ? { httpStatusClass: input.httpStatusClass } : {}),
    ...(candidates ? { candidates } : {}),
  };
}

/** Compact `provider/model:outcome[:status]` list for an OTel attribute, built only from validated parts. */
function candidateSummary(candidates: readonly ClassifierCandidateOutcome[]): string {
  return candidates
    .map((candidate) =>
      [
        `${candidate.provider}/${candidate.modelId}`,
        candidate.outcome === "success" ? "success" : (candidate.category ?? "unknown"),
        ...(candidate.httpStatusClass ? [candidate.httpStatusClass] : []),
      ].join(":"),
    )
    .join(",");
}

function classifierInvocationSummary(
  purpose: ClassifierInvocationPurpose,
  outcome: ClassifierInvocationOutcome,
  wallLatencyMs: number,
  timedOut: boolean,
  cancelled: boolean,
  tracked: ReadonlyMap<string, TrackedClassifierAttempt>,
  errorCategory?: ClassifierInvocationSummary["errorCategory"],
  deadline?: { stage?: "primary" | "secondary"; budgetMs: number },
): ClassifierInvocationSummary {
  const attempts = [...tracked.values()].map<ClassifierInvocationAttempt>((attempt) => {
    const provider = telemetryIdentifier(attempt.provider);
    const modelId = telemetryIdentifier(attempt.modelId);
    const latencyMs = finiteNonnegative(attempt.latencyMs);
    return {
      stage: attempt.stage,
      try: attempt.try,
      outcome: attempt.outcome ?? "incomplete",
      ...(provider ? { provider } : {}),
      ...(modelId ? { modelId } : {}),
      ...(latencyMs === undefined ? {} : { latencyMs }),
      ...sanitizeFailureDiagnostics(attempt),
    };
  });
  const stages = (["primary", "secondary"] as const)
    .map<ClassifierInvocationStage>((stage) => {
      const stageAttempts = attempts.filter((attempt) => attempt.stage === stage);
      return {
        stage,
        attemptCount: stageAttempts.length,
        completedAttemptCount: stageAttempts.filter((attempt) => attempt.outcome !== "incomplete").length,
        validAttemptCount: stageAttempts.filter((attempt) => attempt.outcome === "valid").length,
      };
    })
    .filter((stage) => stage.attemptCount > 0);
  return {
    purpose,
    outcome,
    resolution: "none",
    wallLatencyMs,
    timedOut,
    cancelled,
    attemptCount: attempts.length,
    completedAttemptCount: attempts.filter((attempt) => attempt.outcome !== "incomplete").length,
    validAttemptCount: attempts.filter((attempt) => attempt.outcome === "valid").length,
    stages,
    attempts,
    ...(errorCategory ? { errorCategory } : {}),
    ...(deadline?.stage ? { deadlineStage: deadline.stage } : {}),
    ...(deadline === undefined ? {} : { stageBudgetMs: Math.max(0, Math.round(deadline.budgetMs)) }),
  };
}

/** Runs and measures one classifier invocation without ever persisting its prompt, synopsis, or errors. */
export async function runClassifierInvocation<T>(input: {
  purpose: ClassifierInvocationPurpose;
  timeoutMs: number;
  stageTimeoutMs?: number;
  invoke: (signal: AbortSignal, onAttempt: (observation: ClassifierAttemptObservation) => void) => Promise<T>;
}): Promise<ClassifierInvocationRun<T>> {
  const startedAt = performance.now();
  const controller = new AbortController();
  const tracked = new Map<string, TrackedClassifierAttempt>();

  type Settled = { kind: "success"; value: T } | { kind: "error"; error: unknown } | { kind: "deadline" };
  // Every stage of one invocation is governed by the same budget, so the enforced deadline the
  // router reports is always the deadline it applied.
  const enforcedBudgetMs = input.stageTimeoutMs ?? input.timeoutMs;
  let activeStage: "primary" | "secondary" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stageTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineResolve: ((value: Settled) => void) | undefined;

  const resetStageTimer = (stageTimeoutMs: number) => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (stageTimer) clearTimeout(stageTimer);
    stageTimer = setTimeout(
      () => {
        controller.abort();
        deadlineResolve?.({ kind: "deadline" });
      },
      Math.max(0, stageTimeoutMs),
    );
  };

  const observe = (observation: ClassifierAttemptObservation): void => {
    const key = `${observation.stage}:${String(observation.try)}`;
    const existing = tracked.get(key) ?? { stage: observation.stage, try: observation.try };
    if (observation.state === "started") {
      // The stage that most recently started is the one holding the budget, so a deadline can name
      // it instead of leaving consumers to infer it from attempt outcomes.
      activeStage = observation.stage;
      // Each stage opens with its own independent deadline. Retries and endpoint iteration inside a
      // stage share that stage's budget, so only the first attempt of a stage restarts the clock.
      // Cancellation stays terminal: the signal handed to `invoke` is never replaced, so once a
      // stage deadline aborts it the whole invocation ends rather than silently continuing.
      if (input.stageTimeoutMs !== undefined && observation.try === 1 && !controller.signal.aborted) {
        resetStageTimer(input.stageTimeoutMs);
      }
      tracked.set(key, existing);
    } else if (observation.state === "progress") {
      tracked.set(key, { ...existing, ...sanitizeFailureDiagnostics(observation) });
    } else {
      const provider = telemetryIdentifier(observation.provider);
      const modelId = telemetryIdentifier(observation.modelId);
      const latencyMs = finiteNonnegative(observation.latencyMs);
      tracked.set(key, {
        ...existing,
        outcome: observation.outcome,
        ...(provider ? { provider } : {}),
        ...(modelId ? { modelId } : {}),
        ...(latencyMs === undefined ? {} : { latencyMs }),
        ...sanitizeFailureDiagnostics(observation),
      });
    }
  };

  const deadline = new Promise<Settled>((resolve) => {
    deadlineResolve = resolve;
    const initialTimeout = enforcedBudgetMs;
    timer = setTimeout(
      () => {
        controller.abort();
        resolve({ kind: "deadline" });
      },
      Math.max(0, initialTimeout),
    );
  });
  const operation: Promise<Settled> = Promise.resolve()
    .then(() => input.invoke(controller.signal, observe))
    .then<Settled, Settled>(
      (value) => ({ kind: "success", value }),
      (error: unknown) => ({ kind: "error", error }),
    );
  const settled = await Promise.race([operation, deadline]);
  if (timer) clearTimeout(timer);
  if (stageTimer) clearTimeout(stageTimer);
  const wallLatencyMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (settled.kind === "success") {
    return {
      status: "completed",
      value: settled.value,
      summary: classifierInvocationSummary(input.purpose, "success", wallLatencyMs, false, false, tracked),
    };
  }
  if (settled.kind === "deadline") {
    return {
      status: "failed",
      summary: classifierInvocationSummary(input.purpose, "timeout", wallLatencyMs, true, true, tracked, "deadline", {
        ...(activeStage ? { stage: activeStage } : {}),
        budgetMs: enforcedBudgetMs,
      }),
    };
  }

  const name = settled.error instanceof Error ? settled.error.name : undefined;
  const timedOut = name === "TimeoutError";
  const cancelled = name === "AbortError" || controller.signal.aborted;
  return {
    status: "failed",
    error: settled.error,
    summary: classifierInvocationSummary(
      input.purpose,
      timedOut ? "timeout" : "error",
      wallLatencyMs,
      timedOut,
      cancelled,
      tracked,
      timedOut ? "transport_timeout" : cancelled ? "cancelled" : "unexpected",
    ),
  };
}

/** Finalizes the safe router-level outcome after continuity resolution or failed-close handling. */
export function completeClassifierInvocation(
  summary: ClassifierInvocationSummary,
  resolution: "classified" | "retained_continuity" | "new_task",
  failedClosed: boolean,
): ClassifierInvocationSummary {
  if (summary.outcome !== "success") return summary;
  return {
    ...summary,
    resolution: resolution === "classified" && failedClosed ? "failed_closed" : resolution,
    failedClosed,
  };
}

export type SanitizedClassifierAttempt = Omit<
  ClassifierAttempt,
  "provider" | "modelId" | "errorCategory" | "httpStatusClass" | "candidates"
> & {
  provider?: string;
  modelId?: string;
  errorCount: number;
} & ClassifierFailureDiagnostics;

/**
 * Removes free-form errors while retaining the legacy empty `errors` array and adding a count.
 * The bounded error category, status class, and per-endpoint outcomes explain the failure instead.
 */
export function sanitizeClassifierAttempt(attempt: ClassifierAttempt): SanitizedClassifierAttempt {
  const {
    errors,
    provider: rawProvider,
    modelId: rawModelId,
    errorCategory,
    httpStatusClass,
    candidates,
    ...safe
  } = attempt;
  const provider = telemetryIdentifier(rawProvider);
  const modelId = telemetryIdentifier(rawModelId);
  return {
    ...safe,
    ...(provider ? { provider } : {}),
    ...(modelId ? { modelId } : {}),
    errors: [],
    errorCount: errors.length,
    ...sanitizeFailureDiagnostics({
      ...(errorCategory === undefined ? {} : { errorCategory }),
      ...(httpStatusClass === undefined ? {} : { httpStatusClass }),
      ...(candidates === undefined ? {} : { candidates }),
    }),
  };
}

/**
 * Evidence is classifier-authored free text and must not be persisted. Preserve the legacy
 * `TaskFeatures` contract (including its non-empty evidence array) with one fixed marker per item;
 * consumers can still infer the count without receiving classifier-authored content.
 */
export function sanitizeClassifierFeatures(features: TaskFeatures): TaskFeatures {
  return { ...features, evidence: features.evidence.map(() => "[redacted]") };
}

export type ClassifierSpanLike = {
  setAttribute(name: string, value: string | number | boolean): unknown;
  addEvent(name: string, attributes?: Record<string, string | number | boolean>): unknown;
};

/**
 * Optional OTel implementations may return promises. A rejected thenable that nobody consumes
 * terminates the process under Node's default unhandled-rejection policy, so every telemetry return
 * value has its rejection consumed here without ever being awaited: telemetry must not add latency
 * to, or take the process down after, a routed operation.
 *
 * @returns true when the value was a thenable whose rejection is now consumed.
 */
function consumeThenableRejection(value: unknown): boolean {
  const thenable = value as { then?: unknown } | null | undefined;
  if (typeof thenable?.then !== "function") return false;
  void Promise.resolve(value as PromiseLike<unknown>).then(
    () => undefined,
    () => undefined,
  );
  return true;
}

function safelyAnnotate(operation: () => unknown): void {
  try {
    consumeThenableRejection(operation());
  } catch {
    // Optional telemetry can never alter classification or routing.
  }
}

/** Adds bounded attributes to an optional router span without making the exporter a routing dependency. */
export function annotateRouterSpan(
  span: Pick<ClassifierSpanLike, "setAttribute"> | undefined,
  attributes: Record<string, string | number | boolean>,
): void {
  if (!span) return;
  for (const [name, value] of Object.entries(attributes)) {
    safelyAnnotate(() => span.setAttribute(name, value));
  }
}

/** Adds bounded invocation metrics and attempt events to an already-optional router classifier span. */
export function annotateClassifierSpan(
  span: ClassifierSpanLike | undefined,
  summary: ClassifierInvocationSummary,
): void {
  if (!span) return;
  const attributes: Record<string, string | number | boolean> = {
    "router.classifier.purpose": summary.purpose,
    "router.classifier.outcome": summary.outcome,
    "router.classifier.resolution": summary.resolution,
    "router.classifier.latency_ms": summary.wallLatencyMs,
    "router.classifier.timed_out": summary.timedOut,
    "router.classifier.cancelled": summary.cancelled,
    "router.classifier.attempt_count": summary.attemptCount,
    "router.classifier.completed_attempt_count": summary.completedAttemptCount,
    "router.classifier.valid_attempt_count": summary.validAttemptCount,
    ...(summary.failedClosed === undefined ? {} : { "router.classifier.failed_closed": summary.failedClosed }),
    ...(summary.errorCategory ? { "router.classifier.error_category": summary.errorCategory } : {}),
    ...(summary.deadlineStage ? { "router.classifier.deadline_stage": summary.deadlineStage } : {}),
    ...(summary.stageBudgetMs === undefined ? {} : { "router.classifier.stage_budget_ms": summary.stageBudgetMs }),
  };
  for (const stage of summary.stages) {
    attributes[`router.classifier.${stage.stage}.attempt_count`] = stage.attemptCount;
    attributes[`router.classifier.${stage.stage}.completed_attempt_count`] = stage.completedAttemptCount;
    attributes[`router.classifier.${stage.stage}.valid_attempt_count`] = stage.validAttemptCount;
  }
  annotateRouterSpan(span, attributes);
  for (const attempt of summary.attempts) {
    safelyAnnotate(() =>
      span.addEvent("router.classifier.attempt", {
        stage: attempt.stage,
        try: attempt.try,
        outcome: attempt.outcome,
        ...(attempt.provider ? { provider: attempt.provider } : {}),
        ...(attempt.modelId ? { modelId: attempt.modelId } : {}),
        ...(attempt.latencyMs === undefined ? {} : { latency_ms: attempt.latencyMs }),
        ...(attempt.errorCategory ? { error_category: attempt.errorCategory } : {}),
        ...(attempt.httpStatusClass ? { http_status_class: attempt.httpStatusClass } : {}),
        ...(attempt.candidates
          ? { candidate_count: attempt.candidates.length, candidates: candidateSummary(attempt.candidates) }
          : {}),
      }),
    );
  }
  safelyAnnotate(() => span.addEvent("router.classifier.completed", attributes));
}

export type AttemptOutcome = {
  provider: string;
  modelId: string;
  archetype: Archetype;
  contextBucket?: string;
  risk?: string;
  interactivity?: string;
  languageBucket?: string;
  accepted: boolean;
  modelAndToolCost: number;
  wallTimeMs: number;
  humanIntervention: boolean;
  retried: boolean;
  /** Optional so labeled outcomes written before PR7 remain valid samples. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type AttemptTokenCounts = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

function observedTokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Sums provider-reported usage for one exact endpoint attempt. */
export function aggregateAttemptTokenCounts(
  usages: readonly {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite?: number;
  }[],
): AttemptTokenCounts {
  return usages.reduce<AttemptTokenCounts>(
    (total, usage) => ({
      inputTokens: total.inputTokens + observedTokenCount(usage.input),
      outputTokens: total.outputTokens + observedTokenCount(usage.output),
      cacheReadTokens: total.cacheReadTokens + observedTokenCount(usage.cacheRead),
      cacheWriteTokens: total.cacheWriteTokens + observedTokenCount(usage.cacheWrite),
    }),
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  );
}

function optionalFiniteNonnegative(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function isRouterTelemetryEvent(value: unknown): value is RouterTelemetryEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.kind === "string" &&
    typeof candidate.sessionId === "string" &&
    optionalFiniteNonnegative(candidate.endpointEffectiveCost) &&
    optionalFiniteNonnegative(candidate.appliedProviderWeight) &&
    (candidate.providerWeightBasis === undefined ||
      candidate.providerWeightBasis === "contract" ||
      candidate.providerWeightBasis === "preference") &&
    (candidate.cacheWriteClassification === undefined ||
      candidate.cacheWriteClassification === "priced_write" ||
      candidate.cacheWriteClassification === "no_write_line_item" ||
      candidate.cacheWriteClassification === "caching_unpriced") &&
    candidate.data !== null &&
    typeof candidate.data === "object" &&
    !Array.isArray(candidate.data)
  );
}

export type EndpointTelemetryFields = Pick<
  RouterTelemetryEvent,
  "endpointEffectiveCost" | "appliedProviderWeight" | "providerWeightBasis" | "cacheWriteClassification"
>;

/**
 * Captures the exact inputs behind endpoint ordering without making telemetry a routing dependency.
 * Malformed diagnostic prices are omitted rather than throwing after route selection has completed.
 */
export function endpointTelemetryFields(
  endpoint: {
    provider: string;
    costPerMillion: { input: number; output: number; cacheRead: number; cacheWrite: number };
  },
  providerWeight: ResolvedProviderWeight,
): EndpointTelemetryFields {
  const fields: EndpointTelemetryFields = {};
  try {
    fields.cacheWriteClassification = classifyCacheWriteRate(endpoint.costPerMillion);
  } catch {
    // Route selection records its own pricing exclusion; diagnostics must not degrade routing.
  }
  try {
    const endpointEffectiveCost = calculateEndpointEffectiveCost(endpoint, providerWeight.weight);
    if (endpointEffectiveCost !== undefined) {
      fields.endpointEffectiveCost = endpointEffectiveCost;
      fields.appliedProviderWeight = providerWeight.weight;
      fields.providerWeightBasis = providerWeight.basis;
    }
  } catch {
    // See above. Older or malformed registries still retain the base append-only event.
  }
  return fields;
}

/** Extracts valid labeled outcomes while preserving optional fields on pre-PR7 records. */
export function attemptOutcomesFromTelemetry(events: readonly RouterTelemetryEvent[]): AttemptOutcome[] {
  const outcomes: AttemptOutcome[] = [];
  for (const event of events) {
    if (event.kind !== "outcome") continue;
    const data = event.data;
    if (
      typeof data.provider !== "string" ||
      typeof data.modelId !== "string" ||
      typeof data.archetype !== "string" ||
      typeof data.accepted !== "boolean" ||
      typeof data.modelAndToolCost !== "number" ||
      typeof data.wallTimeMs !== "number" ||
      typeof data.humanIntervention !== "boolean" ||
      typeof data.retried !== "boolean" ||
      // Validated the same way the event schema validates them, so a persisted NaN, Infinity, or
      // negative count cannot reach the token aggregates through this path.
      !optionalFiniteNonnegative(data.cacheReadTokens) ||
      !optionalFiniteNonnegative(data.cacheWriteTokens)
    ) {
      continue;
    }
    outcomes.push(data as unknown as AttemptOutcome);
  }
  return outcomes;
}

const TELEMETRY_APPEND_TIMEOUT_MS = 250;

class TelemetryAppendTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`telemetry append exceeded ${String(timeoutMs)}ms`);
    this.name = "TelemetryAppendTimeoutError";
  }
}

type JsonlTelemetryStoreOptions = {
  appendTimeoutMs?: number;
  persist?: (event: RouterTelemetryEvent) => Promise<void>;
  deadline?: {
    set(callback: () => void, delayMs: number): unknown;
    clear(handle: unknown): void;
  };
};

const systemDeadline = {
  set: (callback: () => void, delayMs: number): ReturnType<typeof setTimeout> => setTimeout(callback, delayMs),
  clear: (handle: unknown): void => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export class JsonlTelemetryStore {
  readonly path: string;
  readonly appendTimeoutMs: number;
  private readonly persist: (event: RouterTelemetryEvent) => Promise<void>;
  private readonly deadline: NonNullable<JsonlTelemetryStoreOptions["deadline"]>;
  private appendTail: Promise<void> = Promise.resolve();

  constructor(path: string, options: JsonlTelemetryStoreOptions = {}) {
    this.path = path;
    this.appendTimeoutMs = options.appendTimeoutMs ?? TELEMETRY_APPEND_TIMEOUT_MS;
    if (!Number.isFinite(this.appendTimeoutMs) || this.appendTimeoutMs < 0) {
      throw new RangeError("telemetry append timeout must be a finite nonnegative number");
    }
    this.persist =
      options.persist ??
      (async (event) => {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        await appendFile(this.path, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
      });
    this.deadline = options.deadline ?? systemDeadline;
  }

  append(event: RouterTelemetryEvent): Promise<void> {
    // Keep the persistence operation in the queue after its caller's deadline. That gives each
    // accepted event one append attempt, prevents a later event from overtaking a stalled write,
    // and consumes any rejection that arrives after the caller has already failed safe.
    const persistence = this.appendTail.then(() => this.persist(event));
    this.appendTail = persistence.catch(() => {
      // Keep the queue live; the caller-facing handler below receives the same failure if still waiting.
    });

    return new Promise((resolve, reject) => {
      let waiting = true;
      let timer: unknown = this.deadline.set(() => {
        if (!waiting) return;
        waiting = false;
        timer = undefined;
        reject(new TelemetryAppendTimeoutError(this.appendTimeoutMs));
      }, this.appendTimeoutMs);

      const settle = (complete: () => void): void => {
        if (!waiting) return;
        waiting = false;
        if (timer !== undefined) this.deadline.clear(timer);
        timer = undefined;
        complete();
      };
      void persistence.then(
        () => {
          settle(resolve);
        },
        (error: unknown) => {
          settle(() => {
            reject(error instanceof Error ? error : new Error(String(error)));
          });
        },
      );
    });
  }

  async read(limit = 10_000): Promise<RouterTelemetryEvent[]> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
    const lines = content.trim().split("\n").filter(Boolean).slice(-Math.max(0, limit));
    const events: RouterTelemetryEvent[] = [];
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRouterTelemetryEvent(parsed)) events.push(parsed);
      } catch {
        // Ignore a torn final append while retaining every complete event before it.
      }
    }
    return events;
  }
}

export function percentile(values: readonly number[], quantile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));
  return sorted[index] ?? 0;
}

export function aggregateRouteSamples(outcomes: readonly AttemptOutcome[]): RouteSample[] {
  const groups = new Map<string, AttemptOutcome[]>();
  for (const outcome of outcomes) {
    const key = [
      outcome.provider,
      outcome.modelId,
      outcome.archetype,
      outcome.contextBucket ?? "unknown-context",
      outcome.risk ?? "unknown-risk",
      outcome.interactivity ?? "unknown-interactivity",
      outcome.languageBucket ?? "unknown-language",
    ].join("/");
    groups.set(key, [...(groups.get(key) ?? []), outcome]);
  }
  return [...groups.values()].map((samples) => {
    const first = samples[0];
    if (!first) throw new Error("route sample group unexpectedly empty");
    const ratio = (predicate: (sample: AttemptOutcome) => boolean) =>
      samples.filter(predicate).length / Math.max(1, samples.length);
    return {
      provider: first.provider,
      modelId: first.modelId,
      archetype: first.archetype,
      ...(first.contextBucket ? { contextBucket: first.contextBucket } : {}),
      ...(first.risk ? { risk: first.risk } : {}),
      ...(first.interactivity ? { interactivity: first.interactivity } : {}),
      ...(first.languageBucket ? { languageBucket: first.languageBucket } : {}),
      comparableSamples: samples.length,
      acceptedRate: ratio((sample) => sample.accepted),
      p50ModelAndToolCost: percentile(
        samples.map((sample) => sample.modelAndToolCost),
        0.5,
      ),
      p75ModelAndToolCost: percentile(
        samples.map((sample) => sample.modelAndToolCost),
        0.75,
      ),
      p90ModelAndToolCost: percentile(
        samples.map((sample) => sample.modelAndToolCost),
        0.9,
      ),
      p50WallTimeMs: percentile(
        samples.map((sample) => sample.wallTimeMs),
        0.5,
      ),
      p75WallTimeMs: percentile(
        samples.map((sample) => sample.wallTimeMs),
        0.75,
      ),
      p90WallTimeMs: percentile(
        samples.map((sample) => sample.wallTimeMs),
        0.9,
      ),
      probabilityHumanIntervention: ratio((sample) => sample.humanIntervention),
      probabilityRetry: ratio((sample) => sample.retried),
    };
  });
}

type SpanContextLike = {
  traceId: string;
  spanId: string;
  traceFlags?: number;
  isRemote?: boolean;
};

type SpanLike = {
  setAttribute(name: string, value: string | number | boolean): SpanLike;
  addEvent(name: string, attributes?: Record<string, string | number | boolean>): SpanLike;
  recordException(error: unknown): void;
  setStatus(status: { code: number; message?: string }): SpanLike;
  end(): void;
};

type TracerLike = {
  startSpan(
    name: string,
    options?: { attributes?: Record<string, string | number | boolean> },
    context?: unknown,
  ): SpanLike;
};

type RuntimeRegistryValue = {
  tracer: TracerLike;
};

const RUNTIME_REGISTRY = Symbol.for("pi.telemetry-otel.runtimeRegistry.v1");
const ACTIVE_CONTEXT_REGISTRY = Symbol.for("pi.telemetry-otel.activeSpanContextRegistry.v1");
const OTEL_API = Symbol.for("opentelemetry.js.api.1");
const OTEL_SPAN_KEY = Symbol.for("OpenTelemetry Context Key SPAN");

function symbolMap<T>(symbol: symbol): Map<string, T> | undefined {
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const value = globals[symbol];
  return value instanceof Map ? (value as Map<string, T>) : undefined;
}

function parentContext(sessionId: string): unknown {
  const activeSpanContext = symbolMap<SpanContextLike>(ACTIVE_CONTEXT_REGISTRY)?.get(sessionId);
  if (!activeSpanContext) return undefined;
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const api = globals[OTEL_API] as
    { context?: { active?: () => { setValue?: (key: symbol, value: unknown) => unknown } } } | undefined;
  const active = api?.context?.active?.();
  if (!active?.setValue) return undefined;
  const nonRecordingSpan = {
    spanContext: () => activeSpanContext,
    setAttribute() {
      return this;
    },
    setAttributes() {
      return this;
    },
    addEvent() {
      return this;
    },
    addLink() {
      return this;
    },
    addLinks() {
      return this;
    },
    setStatus() {
      return this;
    },
    updateName() {
      return this;
    },
    end() {
      return undefined;
    },
    isRecording: () => false,
    recordException() {
      return undefined;
    },
  };
  return active.setValue(OTEL_SPAN_KEY, nonRecordingSpan);
}

export async function withRouterSpan<T>(
  sessionId: string,
  name: string,
  attributes: Record<string, string | number | boolean>,
  operation: (span: SpanLike | undefined) => Promise<T> | T,
): Promise<T> {
  let span: SpanLike | undefined;
  try {
    const runtime = symbolMap<RuntimeRegistryValue>(RUNTIME_REGISTRY)?.get(sessionId);
    const acquired = runtime?.tracer.startSpan(name, { attributes }, parentContext(sessionId));
    // A tracer that hands back a promise is not a usable span; consume its rejection and route
    // without instrumentation rather than calling span methods on a thenable.
    span = consumeThenableRejection(acquired) ? undefined : acquired;
  } catch {
    // Span/context acquisition is optional and must not prevent the routed operation.
  }
  try {
    return await operation(span);
  } catch (error) {
    safelyAnnotate(() => span?.recordException(error));
    safelyAnnotate(() => span?.setStatus({ code: 2, message: error instanceof Error ? error.message : String(error) }));
    throw error;
  } finally {
    safelyAnnotate(() => span?.end());
  }
}
