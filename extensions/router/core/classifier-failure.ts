/**
 * Bounded, privacy-safe failure categories for classifier endpoint attempts.
 *
 * Provider error text can quote the request, credentials, or account details, so it never reaches
 * telemetry. These helpers read the text only in memory to choose one value from a closed set.
 * Telemetry records that value, plus the HTTP status class when a provider exposes one.
 */

export const CLASSIFIER_FAILURE_CATEGORIES = [
  "no_endpoint",
  "endpoint_unavailable",
  "unsupported_api",
  "auth",
  "rate_limited",
  "model_unsupported",
  "client_error",
  "server_error",
  "transport_timeout",
  "no_tool_call",
  "schema_invalid",
  "aborted",
  "unknown",
] as const;

export type ClassifierFailureCategory = (typeof CLASSIFIER_FAILURE_CATEGORIES)[number];

export type HttpStatusClass = "4xx" | "5xx";

export type ClassifierFailure = {
  category: ClassifierFailureCategory;
  httpStatusClass?: HttpStatusClass;
};

/** One endpoint tried within a single classifier attempt. Contains no free-form text. */
export type ClassifierCandidateOutcome = {
  provider: string;
  modelId: string;
  outcome: "success" | "failure";
  category?: ClassifierFailureCategory;
  httpStatusClass?: HttpStatusClass;
  latencyMs?: number;
};

const CATEGORY_SET: ReadonlySet<string> = new Set(CLASSIFIER_FAILURE_CATEGORIES);

export function isClassifierFailureCategory(value: unknown): value is ClassifierFailureCategory {
  return typeof value === "string" && CATEGORY_SET.has(value);
}

export function isHttpStatusClass(value: unknown): value is HttpStatusClass {
  return value === "4xx" || value === "5xx";
}

/** An endpoint failure whose bounded category was decided where the failure happened. */
export class ClassifierEndpointError extends Error {
  readonly failure: ClassifierFailure;

  constructor(message: string, failure: ClassifierFailure) {
    super(message);
    this.name = "ClassifierEndpointError";
    this.failure = failure;
  }
}

/** Every endpoint candidate for one attempt failed, or none was configured. */
export class ClassifierCandidatesError extends Error {
  readonly candidates: readonly ClassifierCandidateOutcome[];

  constructor(message: string, candidates: readonly ClassifierCandidateOutcome[]) {
    super(message);
    this.name = "ClassifierCandidatesError";
    this.candidates = candidates;
  }
}

function statusClass(status: number | undefined): HttpStatusClass | undefined {
  if (status === undefined || !Number.isInteger(status)) return undefined;
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return undefined;
}

// Status prefixes that pi-ai and the provider SDKs put at the start of a message:
// `429 Too Many Requests` (openai SDK), `429: {body}` (formatProviderError), and
// `Anthropic API error (429): ...`. A status mentioned later in the body is not trusted.
const LEADING_STATUS = /^(?:[\w .-]{1,60} \(([1-5]\d\d)\):|([1-5]\d\d)(?=[\s:]|$))/;

function statusFromMessage(message: string): number | undefined {
  const match = LEADING_STATUS.exec(message);
  const digits = match?.[1] ?? match?.[2];
  return digits === undefined ? undefined : Number(digits);
}

function statusFromError(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const shape = error as {
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  for (const value of [shape.statusCode, shape.status, shape.$metadata?.httpStatusCode]) {
    if (typeof value === "number") return value;
  }
  return undefined;
}

const AUTH =
  /no api key|unauthori[sz]ed|forbidden|invalid[_ ]api[_ ]key|authenticat|credential|access ?denied|expired ?token|token (?:has )?expired|not logged in|unrecognizedclient|invalid token|account ?id/i;
const RATE_LIMITED =
  /rate[_ ]?limit|too many requests|usage[_ ]limit|usage_not_included|quota|throttl|resource[_ ]exhausted|out of budget/i;
const TIMEOUT = /timed out|timeout|etimedout/i;
const MODEL_UNSUPPORTED =
  /\bmodel\b[^\n]{0,80}?(?:not supported|unsupported|not available|does not exist|not found|not enabled|not allowed)|model_not_found|unsupported[_ ]model|unknown[_ ]model|invalid[_ ]model/i;
const SERVER = /internal server error|service unavailable|bad gateway|overloaded|server_error|model stream error/i;
const CLIENT = /bad request|invalid[_ ]request|validation error|not supported|unsupported|not found/i;
const ABORTED = /request was aborted|operation was aborted/i;

function categoryFromStatus(status: number, message: string): ClassifierFailureCategory | undefined {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  if (status === 408) return "transport_timeout";
  if (status >= 400 && status < 500) return MODEL_UNSUPPORTED.test(message) ? "model_unsupported" : "client_error";
  if (status >= 500 && status < 600) return "server_error";
  return undefined;
}

function categoryFromMessage(message: string): ClassifierFailureCategory {
  if (AUTH.test(message)) return "auth";
  if (RATE_LIMITED.test(message)) return "rate_limited";
  if (TIMEOUT.test(message)) return "transport_timeout";
  if (MODEL_UNSUPPORTED.test(message)) return "model_unsupported";
  if (SERVER.test(message)) return "server_error";
  if (ABORTED.test(message)) return "aborted";
  if (CLIENT.test(message)) return "client_error";
  return "unknown";
}

/**
 * Maps a provider failure to a bounded category. A structured HTTP status (from the response or
 * the SDK error) wins over the message; the message is only read in memory and never returned.
 */
export function categorizeProviderFailure(input: { status?: number; message: string }): ClassifierFailure {
  const status = statusClass(input.status) ? input.status : statusFromMessage(input.message);
  const httpStatusClass = statusClass(status);
  const category =
    (status === undefined ? undefined : categoryFromStatus(status, input.message)) ??
    categoryFromMessage(input.message);
  return { category, ...(httpStatusClass ? { httpStatusClass } : {}) };
}

/** Bounded failure for any thrown classifier error, whether or not its origin categorized it. */
export function classifierFailureOf(error: unknown): ClassifierFailure {
  if (error instanceof ClassifierEndpointError) return error.failure;
  if (error instanceof ClassifierCandidatesError) {
    const last = [...error.candidates].reverse().find((candidate) => candidate.outcome === "failure");
    if (!last) return { category: "no_endpoint" };
    return {
      category: last.category ?? "unknown",
      ...(last.httpStatusClass ? { httpStatusClass: last.httpStatusClass } : {}),
    };
  }
  if (error instanceof Error) {
    if (error.name === "AbortError") return { category: "aborted" };
    if (error.name === "TimeoutError") return { category: "transport_timeout" };
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const status = statusFromError(error);
  return categorizeProviderFailure({ ...(status === undefined ? {} : { status }), message });
}

/**
 * Candidates retained per attempt, in the order they were tried. An attempt that tries more
 * endpoints keeps the first ones, which belong to the most preferred tiers.
 */
export const MAX_CLASSIFIER_CANDIDATE_OUTCOMES = 8;
