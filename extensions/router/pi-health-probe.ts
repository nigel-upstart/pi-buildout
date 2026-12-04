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
 * One deadline covers authentication and the provider request. Pi may finish a credential refresh
 * after the probe returns, but the probe cannot dispatch after a deadline or cancellation.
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
  const remaining = () => Math.ceil(config.deadlineMs - (performance.now() - started));
  const model = input.modelRegistry.find(input.provider, input.modelId);
  // A probe that cannot be sent observed nothing about the endpoint.
  const unsent = (reason: "cancelled" | "unavailable"): HealthProbeResult => ({
    kind: "inconclusive",
    reason,
    remoteState: "not_sent",
    latencyMs: elapsed(),
  });
  if (input.cancel?.aborted) return unsent("cancelled");
  if (!model) return unsent("unavailable");

  const controller = new AbortController();
  let resolveInterrupted!: (value: undefined) => void;
  const interrupted = new Promise<undefined>((resolve) => {
    resolveInterrupted = resolve;
  });
  const onInterrupted = () => {
    resolveInterrupted(undefined);
  };
  controller.signal.addEventListener("abort", onInterrupted, { once: true });
  let deadlineExpired = false;
  const timer = setTimeout(
    () => {
      deadlineExpired = true;
      controller.abort();
    },
    Math.max(0, remaining()),
  );
  const onCancel = () => {
    controller.abort();
  };
  input.cancel?.addEventListener("abort", onCancel, { once: true });
  let status: number | undefined;
  let dispatched = false;
  try {
    const auth = await Promise.race([input.modelRegistry.getApiKeyAndHeaders(model), interrupted]);
    if (input.cancel?.aborted) return unsent("cancelled");
    const remainingMs = remaining();
    if (!auth?.ok || remainingMs <= 0) return unsent("unavailable");
    const timestamp = now();
    if (input.leaseExpiresAt !== undefined && timestamp + remainingMs > input.leaseExpiresAt) {
      return unsent("cancelled");
    }

    const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
    dispatched = true;
    const response = await Promise.race([
      (input.complete ?? completeSimple)(requestModel, buildHealthProbeContext(timestamp), {
        ...healthProbeRequestOptions(controller.signal, config),
        ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
        ...(auth.headers ? { headers: auth.headers } : {}),
        ...(auth.env ? { env: auth.env } : {}),
        onResponse: (providerResponse) => {
          status = providerResponse.status;
        },
      }),
      interrupted,
    ]);
    const responseStatus = status !== undefined && status >= 400 ? status : diagnosticHttpStatus(response?.diagnostics);
    return {
      ...classifyHealthProbeOutcome({
        ...(response === undefined ? {} : { stopReason: response.stopReason }),
        ...(response?.errorMessage === undefined ? {} : { errorMessage: response.errorMessage }),
        ...(responseStatus === undefined ? {} : { status: responseStatus }),
        deadlineExpired,
        cancelled: input.cancel?.aborted === true,
      }),
      latencyMs: elapsed(),
    };
  } catch (error) {
    if (!dispatched) return unsent(input.cancel?.aborted ? "cancelled" : "unavailable");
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
    controller.signal.removeEventListener("abort", onInterrupted);
    input.cancel?.removeEventListener("abort", onCancel);
  }
}
