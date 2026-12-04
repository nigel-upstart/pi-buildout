import { addAbortListener } from "node:events";
import { completeSimple, validateToolArguments } from "@earendil-works/pi-ai/compat";
import type { Api, Model, Tool } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CLASSIFIER_TOOL_NAME,
  classifierCancellationCategory,
  classifyTaskPrimary,
  classifyTaskSecondary,
  isClassifierCancellationError,
} from "./classifier.ts";
import type {
  ClassificationResult,
  ClassifierAttemptObservation,
  ClassifierRequest,
  ClassifierTransport,
  PrimaryClassificationResult,
} from "./classifier.ts";
import { calculateEndpointEffectiveCost, compareEndpointEffectiveCost } from "./core/endpoint-cost.ts";
import type { EndpointEffectiveCostComparable } from "./core/endpoint-cost.ts";
import {
  categorizeProviderFailure,
  ClassifierCandidatesError,
  ClassifierEndpointError,
  classifierFailureOf,
  MAX_CLASSIFIER_CANDIDATE_OUTCOMES,
} from "./core/classifier-failure.ts";
import type { ClassifierCandidateOutcome } from "./core/classifier-failure.ts";
import { TaskFeaturesSchema } from "./core/features.ts";
import { healthVerdict } from "./core/health.ts";
import type { ModelVendor } from "./core/profiles.ts";
import { providerWeightFor } from "./core/provider-weights.ts";
import type { RegistryModelSnapshot } from "./core/routing.ts";
import { canonicalModelId } from "./core/scope.ts";
import type { SessionSynopsis } from "./core/synopsis.ts";
import { requireToolCall } from "./core/tool-choice.ts";

const CLASSIFIER_TOOL: Tool = {
  name: CLASSIFIER_TOOL_NAME,
  description: "Return validated semantic task features. Never select a model or route.",
  parameters: TaskFeaturesSchema,
};

type ClassifierModel = {
  model: Pick<Model<Api>, "provider" | "id">;
  vendor: ModelVendor;
  endpointEffectiveCost?: number;
};

// Logical classifier tiers are resolved only against the operator's scoped registry snapshot.
// Scoped Luna latest and Haiku latest aliases lead, followed by the versioned stack.
// The shared endpoint comparator orders alternatives serving the same logical model. We do not
// invent aliases or guess an older Sonnet ID: an endpoint must canonicalize to a listed ID.
// GPT-5.6 Luna remains behind GPT-6 Luna for scoped registries still serving the older generation.
// MAI-Code Flash follows the versioned Lunas, then Haiku 5.5 and Gemini 3.5 Flash Lite.
// Haiku 4.5 and then Sonnet 5.5 are the last-resort primaries.
// Keep classifier effort independent of the effort chosen for the agent that runs the task.
const CLASSIFIER_EFFORT = "low";
const PRIMARY_CLASSIFIER_TIERS = [
  "gpt-luna-latest",
  "claude-haiku-latest",
  "gpt-6-luna",
  "gpt-5.6-luna",
  "mai-code-1.1-flash",
  "claude-haiku-5-5",
  "gemini-3.5-flash-lite",
  "claude-haiku-4-5",
  "claude-sonnet-5-5",
] as const;

// Microsoft tiers that may reconcile a non-Microsoft primary. Listed after the stronger established
// vendors' tiers, so they are consulted only when those are unreachable.
const MICROSOFT_SECONDARY_CLASSIFIER_TIERS: readonly string[] = ["mai-code-1.1-flash"];

const ANTHROPIC_SECONDARY_CLASSIFIER_TIERS = ["claude-sonnet-5-5", "claude-sonnet-5"] as const;

// OpenAI tiers that may reconcile a non-OpenAI primary, in preference order. More than one tier is
// listed so a single rate-limited or unscoped OpenAI model cannot leave the safety latch unresolved.
const OPENAI_SECONDARY_CLASSIFIER_TIERS: readonly string[] = ["gpt-5.6-terra", "gpt-6-luna", "gpt-5.6-luna"];

// First-party Google Gemini tiers, newest Flash first. They give every primary a third independent
// vendor, so one vendor being rate limited cannot by itself leave the safety latch unresolved.
// Open-weight Gemma endpoints are deliberately absent: they are not Gemini, and the registry does not
// attribute them to the `google` vendor.
const GOOGLE_SECONDARY_CLASSIFIER_TIERS: readonly string[] = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-2.5-pro",
  "gemini-3.5-flash-lite",
];

// The key is the primary tier's canonical vendor; each logical secondary tier deliberately belongs
// to a different vendor for independent reconciliation. Endpoint providers do not determine this:
// an Amazon Bedrock endpoint serving Sonnet is still an Anthropic secondary, for example.
//
// Declared as a partial map rather than a total record over ModelVendor, so supporting a new vendor
// does not oblige anyone to invent a secondary tier for it. A primary whose vendor is absent falls
// back to DEFAULT_SECONDARY_CLASSIFIER_TIERS, which preserves the provider-diversity rule because
// resolveSecondary rejects any candidate sharing the primary's vendor.
const SECONDARY_CLASSIFIER_TIERS_BY_PRIMARY_VENDOR: Partial<Record<ModelVendor, readonly string[]>> = {
  openai: [
    ...ANTHROPIC_SECONDARY_CLASSIFIER_TIERS,
    ...GOOGLE_SECONDARY_CLASSIFIER_TIERS,
    ...MICROSOFT_SECONDARY_CLASSIFIER_TIERS,
  ],
  anthropic: [
    ...OPENAI_SECONDARY_CLASSIFIER_TIERS,
    ...GOOGLE_SECONDARY_CLASSIFIER_TIERS,
    ...MICROSOFT_SECONDARY_CLASSIFIER_TIERS,
  ],
  google: [
    ...OPENAI_SECONDARY_CLASSIFIER_TIERS,
    ...ANTHROPIC_SECONDARY_CLASSIFIER_TIERS,
    ...MICROSOFT_SECONDARY_CLASSIFIER_TIERS,
  ],
  // A Microsoft primary uses DEFAULT_SECONDARY_CLASSIFIER_TIERS, which already filters out MAI.
};

// If a primary vendor has no dedicated list, use the shared tiers and skip its own vendor at runtime.
const DEFAULT_SECONDARY_CLASSIFIER_TIERS: readonly string[] = [
  ...ANTHROPIC_SECONDARY_CLASSIFIER_TIERS,
  ...OPENAI_SECONDARY_CLASSIFIER_TIERS,
  ...GOOGLE_SECONDARY_CLASSIFIER_TIERS,
  ...MICROSOFT_SECONDARY_CLASSIFIER_TIERS,
];

function secondaryClassifierTiers(primaryVendor: ModelVendor): readonly string[] {
  return SECONDARY_CLASSIFIER_TIERS_BY_PRIMARY_VENDOR[primaryVendor] ?? DEFAULT_SECONDARY_CLASSIFIER_TIERS;
}

// Any thrown failure (rate limiting, transient 5xx, missing credentials, an unhealthy endpoint,
// etc.) falls through to the next endpoint candidate. Cancellation is the one exception: retrying
// a different endpoint would be wasted and user-surprising work rather than resilience.

function candidateLabel(candidate: ClassifierModel): string {
  return `${candidate.model.provider}/${candidate.model.id}`;
}

function comparable(candidate: ClassifierModel): EndpointEffectiveCostComparable {
  return {
    provider: candidate.model.provider,
    modelId: candidate.model.id,
    ...(candidate.endpointEffectiveCost === undefined
      ? {}
      : { endpointEffectiveCost: candidate.endpointEffectiveCost }),
  };
}

function resolveClassifierTier(registry: readonly RegistryModelSnapshot[], logicalModelId: string): ClassifierModel[] {
  const candidates: ClassifierModel[] = [];
  for (const endpoint of registry) {
    if (!endpoint.available || canonicalModelId(endpoint.modelId) !== logicalModelId) continue;
    if (!endpoint.toolCapable) continue;
    // Do not let a reasoner that only supports higher efforts consume the classifier's latency
    // budget. Non-reasoning fallback models can still return the required structured tool call.
    if (endpoint.reasoning && !endpoint.supportedEfforts.includes(CLASSIFIER_EFFORT)) continue;
    if (!healthVerdict(endpoint.health).usable) continue;
    if (endpoint.circuitOpen !== undefined) continue;
    let endpointEffectiveCost: number | undefined;
    try {
      endpointEffectiveCost = calculateEndpointEffectiveCost(
        endpoint,
        (endpoint.providerWeight ?? providerWeightFor(endpoint.provider)).weight,
      );
    } catch (error) {
      if (error instanceof RangeError) continue;
      throw error;
    }
    candidates.push({
      model: { provider: endpoint.provider, id: endpoint.modelId },
      vendor: endpoint.vendor,
      ...(endpointEffectiveCost === undefined ? {} : { endpointEffectiveCost }),
    });
  }
  return candidates.sort((left, right) => compareEndpointEffectiveCost(comparable(left), comparable(right)));
}

function resolveClassifierTiers(
  registry: readonly RegistryModelSnapshot[],
  logicalModelIds: readonly string[],
): ClassifierModel[] {
  return logicalModelIds.flatMap((logicalModelId) => resolveClassifierTier(registry, logicalModelId));
}

function selectSecondaryClassifierModels(
  registry: readonly RegistryModelSnapshot[],
  primaryVendor: ModelVendor | undefined,
): ClassifierModel[] {
  if (!primaryVendor) return [];
  return resolveClassifierTiers(registry, secondaryClassifierTiers(primaryVendor)).filter(
    // Independence is enforced here rather than assumed from the tier table, so a vendor that
    // declares no secondary tier of its own still cannot reconcile against itself.
    (candidate) => candidate.vendor !== primaryVendor,
  );
}

export function selectClassifierModels(registry: readonly RegistryModelSnapshot[]): {
  primary: ClassifierModel[];
  secondary: ClassifierModel[];
} {
  const primary = resolveClassifierTiers(registry, PRIMARY_CLASSIFIER_TIERS);
  // The vendor guess only decides which independent secondary tier to search; tier order (Luna
  // before Haiku) means this reflects whichever logical tier has any eligible scoped endpoint.
  return { primary, secondary: selectSecondaryClassifierModels(registry, primary[0]?.vendor) };
}

type CandidateCaller = (candidate: ClassifierModel, request: ClassifierRequest) => Promise<ClassifierTransportResult>;

type ClassifierTransportResult = Awaited<ReturnType<ClassifierTransport>>;

// Pure fallback iterator, deliberately decoupled from the network call so the failover behavior
// (try every candidate in order, stop on first success, only give up once the whole list is
// exhausted) is unit-testable without mocking the underlying provider SDKs.
export function transportFromCandidates(
  candidates: readonly ClassifierModel[],
  call: CandidateCaller,
): ClassifierTransport {
  return async (request) => {
    if (candidates.length === 0) {
      throw new ClassifierCandidatesError(`No configured ${request.stage} classifier from the required vendor`, []);
    }
    // `failures` keeps the provider text for in-process warnings only. `outcomes` is the bounded,
    // text-free record that telemetry may persist.
    const failures: string[] = [];
    const outcomes: ClassifierCandidateOutcome[] = [];
    const { signal, onCancelledCandidates } = request;
    const reportCancellation = (snapshot: ClassifierCandidateOutcome[]) => {
      try {
        onCancelledCandidates?.(snapshot);
      } catch {
        // Diagnostics must never replace the original cancellation.
      }
    };
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      const started = performance.now();
      const identity = { provider: candidate.model.provider, modelId: candidate.model.id };
      // The router snapshots telemetry as soon as abort returns, even if the provider is still
      // pending. Reserve a slot for the active endpoint so it survives the telemetry cap.
      const abortListener =
        signal &&
        addAbortListener(signal, () => {
          reportCancellation([
            ...outcomes.slice(0, MAX_CLASSIFIER_CANDIDATE_OUTCOMES - 1),
            {
              ...identity,
              outcome: "failure",
              category: classifierCancellationCategory(undefined, signal),
              latencyMs: Math.round(performance.now() - started),
            },
          ]);
        });
      try {
        const result = await call(candidate, request);
        signal?.throwIfAborted();
        outcomes.push({ ...identity, outcome: "success", latencyMs: Math.round(performance.now() - started) });
        return { ...result, candidates: outcomes };
      } catch (error) {
        if (signal?.aborted) throw error; // The abort listener already reported the active endpoint.
        const cancelled = isClassifierCancellationError(error);
        outcomes.push({
          ...identity,
          outcome: "failure",
          ...(cancelled ? { category: classifierCancellationCategory(error) } : classifierFailureOf(error)),
          latencyMs: Math.round(performance.now() - started),
        });
        if (cancelled) {
          reportCancellation(outcomes);
          throw error;
        }
        failures.push(`${candidateLabel(candidate)}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        abortListener?.[Symbol.dispose]();
      }
    }
    throw new ClassifierCandidatesError(
      `All ${request.stage} classifier candidates failed: ${failures.join(" | ")}`,
      outcomes,
    );
  };
}

/** Numeric HTTP status from an adapter diagnostic, such as Bedrock's `bedrock_response_failure`. */
export function diagnosticHttpStatus(diagnostics: readonly { details?: unknown }[] | undefined): number | undefined {
  for (const diagnostic of diagnostics ?? []) {
    const details = diagnostic.details;
    if (!details || typeof details !== "object") continue;
    const status = (details as { status?: unknown }).status;
    if (typeof status === "number" && Number.isInteger(status)) return status;
  }
  return undefined;
}

async function callClassifierModel(
  ctx: ExtensionContext,
  candidate: ClassifierModel,
  request: Pick<ClassifierRequest, "systemPrompt" | "userPrompt" | "signal">,
  tool: Tool = CLASSIFIER_TOOL,
): Promise<ClassifierTransportResult> {
  const model = ctx.modelRegistry.find(candidate.model.provider, candidate.model.id);
  if (!model) {
    throw new ClassifierEndpointError(`Classifier endpoint disappeared from registry: ${candidateLabel(candidate)}`, {
      category: "endpoint_unavailable",
    });
  }
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new ClassifierEndpointError(auth.error, { category: "auth" });
  // `ok: true` is the registry's statement that the request can be authenticated. Providers such as
  // Amazon Bedrock authenticate through an ambient credential chain and legitimately resolve no API
  // key, so requiring one here rejected every Bedrock endpoint before any request was made. This
  // mirrors the agent session's own request path, which also applies a resolved base URL override.
  const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
  const started = performance.now();
  // Structured signals for the bounded failure category. The last HTTP status wins because the
  // provider may retry, and a payload rejection means the endpoint's API cannot force a tool call.
  let httpStatus: number | undefined;
  let payloadRejected = false;
  const failure = (error: unknown, diagnosticStatus?: number) => {
    const message = error instanceof Error ? error.message : String(error);
    if (payloadRejected) return new ClassifierEndpointError(message, { category: "unsupported_api" });
    // Prefer an observed HTTP failure. Bedrock can report a status in a diagnostic, and a thrown
    // SDK error can carry structured status metadata even when no HTTP failure was observed.
    const status = httpStatus !== undefined && httpStatus >= 400 ? httpStatus : diagnosticStatus;
    return new ClassifierEndpointError(
      message,
      status === undefined ? classifierFailureOf(error) : categorizeProviderFailure({ status, message }),
    );
  };
  const response = await completeSimple(
    requestModel,
    {
      systemPrompt: request.systemPrompt,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: request.userPrompt }],
          timestamp: Date.now(),
        },
      ],
      tools: [tool],
    },
    {
      ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
      ...(auth.headers ? { headers: auth.headers } : {}),
      ...(auth.env ? { env: auth.env } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      maxTokens: 4_096,
      maxRetries: 1,
      reasoning: CLASSIFIER_EFFORT,
      onPayload: (payload) => {
        try {
          return requireToolCall(payload, model.api, tool.name, candidate.model.id);
        } catch (error) {
          payloadRejected = true;
          throw error;
        }
      },
      onResponse: (providerResponse) => {
        httpStatus = providerResponse.status;
      },
    },
  ).catch((error: unknown) => {
    if (request.signal?.aborted || isClassifierCancellationError(error)) throw error;
    throw failure(error);
  });
  if (response.stopReason === "aborted") {
    const error = new Error(response.errorMessage ?? "Classifier stopped with aborted");
    error.name = "AbortError";
    throw error;
  }
  if (response.stopReason === "error") {
    throw failure(response.errorMessage ?? "Classifier stopped with error", diagnosticHttpStatus(response.diagnostics));
  }
  const toolCall = response.content.find((content) => content.type === "toolCall" && content.name === tool.name);
  if (toolCall?.type !== "toolCall") {
    throw new ClassifierEndpointError(`Classifier did not return the required ${tool.name} tool call`, {
      category: "no_tool_call",
    });
  }
  let validatedArguments: unknown;
  try {
    validatedArguments = validateToolArguments(tool, toolCall);
  } catch (error) {
    throw new ClassifierEndpointError(error instanceof Error ? error.message : String(error), {
      category: "schema_invalid",
    });
  }
  return {
    arguments: validatedArguments,
    provider: candidate.model.provider,
    modelId: candidate.model.id,
    vendor: candidate.vendor,
    latencyMs: Math.round(performance.now() - started),
    usage: {
      input: response.usage.input,
      output: response.usage.output,
      cacheRead: response.usage.cacheRead,
      cacheWrite: response.usage.cacheWrite,
      cost: response.usage.cost.total,
    },
  };
}

/** One schema-validated structured answer from the primary classifier tiers (manager discovery). */
export async function callStructuredWithPi(input: {
  ctx: ExtensionContext;
  registry: readonly RegistryModelSnapshot[];
  tool: Tool;
  systemPrompt: string;
  userPrompt: string;
  signal: AbortSignal;
}): Promise<unknown> {
  const failures: string[] = [];
  for (const candidate of selectClassifierModels(input.registry).primary) {
    try {
      return (await callClassifierModel(input.ctx, candidate, input, input.tool)).arguments;
    } catch (error) {
      if (input.signal.aborted || isClassifierCancellationError(error)) throw error;
      failures.push(`${candidateLabel(candidate)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`No ${input.tool.name} candidate succeeded: ${failures.join(" | ") || "none configured"}`);
}

function transportFor(ctx: ExtensionContext, candidates: readonly ClassifierModel[]): ClassifierTransport {
  return transportFromCandidates(candidates, (candidate, request) => callClassifierModel(ctx, candidate, request));
}

export async function classifyTaskWithPi(input: {
  ctx: ExtensionContext;
  registry: readonly RegistryModelSnapshot[];
  prompt: string;
  synopsis: SessionSynopsis;
  signal?: AbortSignal;
  onAttempt?: (observation: ClassifierAttemptObservation) => void;
}): Promise<ClassificationResult> {
  const primary = await classifyTaskPrimaryWithPi(input);
  if (!primary.escalated) return primary;
  return classifyTaskSecondaryWithPi({ ...input, primary });
}

/**
 * Run only the first classifier stage against the scoped Pi model registry.
 *
 * The router uses this on the critical path for fresh-task routing so it can select a provisional
 * model quickly and launch secondary reconciliation only when the primary result escalates. It is a
 * separate function rather than a mode flag on `classifyTaskWithPi` because the return type exposes
 * primary-only metadata that callers must handle before a final reconciled `ClassificationResult`
 * exists.
 */
export async function classifyTaskPrimaryWithPi(input: {
  ctx: ExtensionContext;
  registry: readonly RegistryModelSnapshot[];
  prompt: string;
  synopsis: SessionSynopsis;
  signal?: AbortSignal;
  onAttempt?: (observation: ClassifierAttemptObservation) => void;
}): Promise<PrimaryClassificationResult> {
  const selected = selectClassifierModels(input.registry);
  const primaryVendor = selected.primary[0]?.vendor;
  return classifyTaskPrimary({
    prompt: input.prompt,
    synopsis: input.synopsis,
    primary: transportFor(input.ctx, selected.primary),
    ...(primaryVendor ? { primaryVendor } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onAttempt ? { onAttempt: input.onAttempt } : {}),
  });
}

/**
 * Run the provider-diverse secondary classifier for an already completed primary result.
 *
 * This preserves the same transport and registry selection rules as `classifyTaskWithPi`, but it is
 * callable independently so the router can execute it in the background with its own abort signal,
 * timeout, telemetry purpose, and safe-boundary reconciliation. Keeping the primary and secondary
 * entrypoints distinct makes the async lifecycle explicit in the type system instead of threading a
 * boolean or string mode parameter through one overloaded function.
 */
export async function classifyTaskSecondaryWithPi(input: {
  ctx: ExtensionContext;
  registry: readonly RegistryModelSnapshot[];
  prompt: string;
  synopsis: SessionSynopsis;
  primary: PrimaryClassificationResult;
  signal?: AbortSignal;
  onAttempt?: (observation: ClassifierAttemptObservation) => void;
}): Promise<ClassificationResult> {
  const selected = selectClassifierModels(input.registry);
  const primaryVendor = input.primary.primaryVendor ?? selected.primary[0]?.vendor;
  // Choose the independent tier from the vendor that actually answered. The primary transport falls
  // through Luna to Haiku, so the first-candidate guess can name a vendor that never produced the
  // result, and a secondary chosen from it would share the answering vendor and fail closed.
  const secondary = selectSecondaryClassifierModels(input.registry, primaryVendor);
  const secondaryVendor = secondary[0]?.vendor;
  return classifyTaskSecondary({
    prompt: input.prompt,
    synopsis: input.synopsis,
    primary: input.primary,
    secondary: transportFor(input.ctx, secondary),
    ...(primaryVendor ? { primaryVendor } : {}),
    ...(secondaryVendor ? { secondaryVendor } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onAttempt ? { onAttempt: input.onAttempt } : {}),
  });
}
