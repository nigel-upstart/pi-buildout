import type { TaskLease } from "./lease.ts";
import type { RouteChoice } from "./routing.ts";

// Bounded in-lease fallback. Cross-lease circuit state lives in circuit-breaker.ts and reaches this module only
// as the `excluded` predicate; background health recovery is tracked in nigel-upstart/pi-buildout/issues/54.
export type FailureKind = "availability" | "model_error" | "quality" | "deterministic_verification";

const NON_RETRYABLE_PROVIDER_QUOTA_ERROR_PATTERN =
  /GoUsageLimitError|FreeUsageLimitError|usage.?limit|insufficient_quota|out of budget|quota exceeded|quota[^.]{0,20}exhaust|billing/i;

export function isProviderQuotaExhaustionError(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  return NON_RETRYABLE_PROVIDER_QUOTA_ERROR_PATTERN.test(errorMessage);
}

export type FallbackResolution =
  | { action: "use_choice"; choice: RouteChoice; lease: TaskLease; reason: string; reviewFellBackToBuilder: boolean }
  | { action: "restore_previous"; choice?: RouteChoice; lease: TaskLease; reason: string };

export function validateFallbackTopology(lease: TaskLease): string[] {
  const errors: string[] = [];
  if (lease.archetype === "code_review") {
    if (lease.fallbacks.length === 0) errors.push("standalone review must have at least one feature-routed fallback");
  } else if (lease.fallbacks.length === 0) {
    errors.push("ordinary lease must have at least one fallback");
  }
  return errors;
}

export function resolveFallback(
  lease: TaskLease,
  failure: FailureKind,
  now: string,
  options?: {
    skipProvider?: string;
    /** Rungs a cross-lease circuit breaker currently excludes; they are skipped like an exhausted provider. */
    excluded?: (choice: RouteChoice) => boolean;
  },
): FallbackResolution {
  const skipProvider = options?.skipProvider;
  const excluded = options?.excluded;
  const untried = lease.fallbacks.slice(lease.attemptIndex);
  const providerKept =
    skipProvider === undefined ? untried : untried.filter((choice) => choice.provider !== skipProvider);
  const kept = excluded === undefined ? providerKept : providerKept.filter((choice) => !excluded(choice));
  // attemptIndex indexes into fallbacks, so only the untried suffix may be filtered.
  const remainingFallbacks =
    kept.length < untried.length ? [...lease.fallbacks.slice(0, lease.attemptIndex), ...kept] : lease.fallbacks;
  const skippedProvider = providerKept.length < untried.length;
  const skippedCircuits = kept.length < providerKept.length;

  const nextAttempt = lease.attemptIndex + 1;
  const nextChoice = remainingFallbacks[lease.attemptIndex];
  if (nextChoice) {
    const isBuilderFallback = false;
    const updated: TaskLease = {
      ...lease,
      updatedAt: now,
      attemptIndex: nextAttempt,
      selected: nextChoice,
      fallbacks: remainingFallbacks,
      promptProfileId: nextChoice.profileId,
    };
    return {
      action: "use_choice",
      choice: nextChoice,
      lease: updated,
      reason: [
        `sequential fallback after ${failure}`,
        ...(skippedProvider && skipProvider !== undefined
          ? [` (fast-skipped exhausted provider ${skipProvider})`]
          : []),
        ...(skippedCircuits ? [" (skipped open circuits)"] : []),
      ].join(""),
      reviewFellBackToBuilder: isBuilderFallback,
    };
  }

  return {
    action: "restore_previous",
    ...(lease.previousSelection ? { choice: lease.previousSelection } : {}),
    // Terminal: keep the original topology so the persisted lease still validates on restore.
    lease,
    reason:
      lease.archetype === "code_review"
        ? "all standalone review attempts failed; restoring the previous selection"
        : "all authorized ordinary provider choices exhausted; restoring the previous selection",
  };
}
