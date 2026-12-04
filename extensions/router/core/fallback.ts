import type { TaskLease } from "./lease.ts";
import type { RouteChoice } from "./routing.ts";

// Bounded in-lease fallback. Cross-lease circuit state lives in circuit-breaker.ts and reaches this module only
// as the `excluded` predicate; background health recovery is tracked in nigel-upstart/pi-buildout/issues/54.
export type FailureKind = "availability" | "model_error" | "quality" | "deterministic_verification";

const PROVIDER_QUOTA_ERROR_CODE =
  /\b(?:GoUsageLimitError|FreeUsageLimitError|insufficient_quota|billing_hard_limit_reached|usage_limit_(?:reached|exceeded))\b/i;
const PROVIDER_QUOTA_ERROR_MESSAGE =
  /\b(?:out of budget|exceeded your (?:current )?quota|quota (?:has been )?(?:exceeded|exhausted|exhaustion)|(?:usage|billing(?: hard)?) limit (?:has been )?(?:reached|exceeded|exhausted))\b/i;

export function isProviderQuotaExhaustionError(errorMessage?: string): boolean {
  if (!errorMessage) return false;
  return PROVIDER_QUOTA_ERROR_CODE.test(errorMessage) || PROVIDER_QUOTA_ERROR_MESSAGE.test(errorMessage);
}

/**
 * Pi 1.6.0's Codex adapter replaces the typed error of a failed stream-open response with one
 * message for every 429, including `usage_limit_reached`. The router cannot tell quota from a rate
 * limit there, so it keeps the cross-lease breaker on the endpoint (via the 429 status) but still
 * skips the provider's other in-lease candidates, which share the same ChatGPT plan limit.
 */
const PI_CODEX_USAGE_LIMIT_MESSAGE = /\bYou have hit your ChatGPT usage limit\b/;

/**
 * Whether in-lease fallback should skip the failed provider's remaining candidates. The Codex message
 * counts only when the response was classified as an availability failure (Pi's 429), not when a
 * request error merely quotes it.
 */
export function isProviderSkipError(errorMessage: string | undefined, availabilityFailure: boolean): boolean {
  if (!errorMessage) return false;
  if (isProviderQuotaExhaustionError(errorMessage)) return true;
  return availabilityFailure && PI_CODEX_USAGE_LIMIT_MESSAGE.test(errorMessage);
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
    /** Skip open circuits encountered before the next eligible rung; later rungs can recover. */
    excluded?: (choice: RouteChoice) => boolean;
  },
): FallbackResolution {
  const skipProvider = options?.skipProvider;
  const excluded = options?.excluded;
  const untried = lease.fallbacks.slice(lease.attemptIndex);
  const providerKept =
    skipProvider === undefined ? untried : untried.filter((choice) => choice.provider !== skipProvider);
  const nextIndex = excluded === undefined ? 0 : providerKept.findIndex((choice) => !excluded(choice));
  const nextChoice = nextIndex < 0 ? undefined : providerKept[nextIndex];
  if (nextChoice) {
    const skippedProvider = providerKept.length < untried.length;
    const skippedCircuits = nextIndex > 0;
    // attemptIndex indexes into fallbacks, so preserve the consumed prefix when advancing.
    const remainingFallbacks =
      skippedProvider || skippedCircuits
        ? [...lease.fallbacks.slice(0, lease.attemptIndex), ...providerKept.slice(nextIndex)]
        : lease.fallbacks;
    const isBuilderFallback = false;
    const updated: TaskLease = {
      ...lease,
      updatedAt: now,
      attemptIndex: lease.attemptIndex + 1,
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
