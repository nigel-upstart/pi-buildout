import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { diagnosticHttpStatus } from "./pi-classifier.ts";
import {
  buildHealthProbeContext,
  classifyHealthProbeOutcome,
  DEFAULT_HEALTH_PROBE_CONFIG,
  healthProbeRequestOptions,
} from "./core/health-probe.ts";
import type { HealthProbeConfig, HealthProbeOutcome } from "./core/health-probe.ts";

/** The provider call; tests replace it to observe the exact request a probe sends. */
export type HealthProbeComplete = typeof completeSimple;

export type HealthProbeResult = HealthProbeOutcome & { latencyMs: number };

/**
 * Sends one synthetic health probe to one endpoint through Pi's model registry and stored
 * credentials. It receives only the registry and the endpoint identity, never the session, the
 * conversation, or the working directory, so it has nothing but the constant probe text to send.
 *
 * The router deadline is enforced here with its own timer and abort, independent of the adapter's
 * `timeoutMs` handling; `cancel` aborts without producing health evidence.
 */
export async function runHealthProbe(input: {
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "find" | "getApiKeyAndHeaders">;
  provider: string;
  modelId: string;
  cancel?: AbortSignal;
  config?: HealthProbeConfig;
  /** Shared lease expiry for background probes. The transport deadline must fit within it. */
  leaseExpiresAt?: number;
  complete?: HealthProbeComplete;
  now?: () => number;
}): Promise<HealthProbeResult> {
  const config = input.config ?? DEFAULT_HEALTH_PROBE_CONFIG;
  const now = input.now ?? Date.now;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const model = input.modelRegistry.find(input.provider, input.modelId);
  // A probe that cannot be sent observed nothing about the endpoint.
  const unsent = (reason: "cancelled" | "unavailable"): HealthProbeResult => ({
    kind: "inconclusive",
    reason,
    remoteState: "not_sent",
    latencyMs: elapsed(),
  });
  if (!model) return unsent("unavailable");
  const auth = await input.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) return unsent("unavailable");
  // Credential resolution can wait on a refresh. Check the lease immediately before dispatch.
  if (
    input.cancel?.aborted ||
    (input.leaseExpiresAt !== undefined && now() + config.deadlineMs > input.leaseExpiresAt)
  ) {
    return unsent("cancelled");
  }

  const controller = new AbortController();
  let deadlineExpired = false;
  const timer = setTimeout(() => {
    deadlineExpired = true;
    controller.abort();
  }, config.deadlineMs);
  const onCancel = () => {
    controller.abort();
  };
  input.cancel?.addEventListener("abort", onCancel, { once: true });
  let status: number | undefined;
  try {
    const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
    const response = await (input.complete ?? completeSimple)(requestModel, buildHealthProbeContext(now()), {
      ...healthProbeRequestOptions(controller.signal, config),
      ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
      ...(auth.headers ? { headers: auth.headers } : {}),
      ...(auth.env ? { env: auth.env } : {}),
      onResponse: (providerResponse) => {
        status = providerResponse.status;
      },
    });
    const responseStatus = status !== undefined && status >= 400 ? status : diagnosticHttpStatus(response.diagnostics);
    return {
      ...classifyHealthProbeOutcome({
        stopReason: response.stopReason,
        ...(response.errorMessage === undefined ? {} : { errorMessage: response.errorMessage }),
        ...(responseStatus === undefined ? {} : { status: responseStatus }),
        deadlineExpired,
        cancelled: input.cancel?.aborted === true,
      }),
      latencyMs: elapsed(),
    };
  } catch (error) {
    return {
      ...classifyHealthProbeOutcome({
        errorMessage: error instanceof Error ? error.message : String(error),
        ...(status !== undefined && status >= 400 ? { status } : {}),
        deadlineExpired,
        cancelled: input.cancel?.aborted === true,
      }),
      latencyMs: elapsed(),
    };
  } finally {
    clearTimeout(timer);
    input.cancel?.removeEventListener("abort", onCancel);
  }
}
