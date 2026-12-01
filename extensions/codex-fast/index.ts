import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Transport } from "./transport-trace.ts";
import { traceCodexTransport } from "./transport-trace.ts";

const provider = "openai-codex";
const api = "openai-codex-responses";
const requestedServiceTier = "priority";
const routingHintHeader = "x-codex-routing-hint";
const terminalEvents = new Set(["response.completed", "response.done", "response.incomplete"]);

type Selection = { model: string; recorded: boolean };
type Sample = {
  selection: Selection;
  response: { serviceTier: string | null } | undefined;
  transport?: { kind: Transport; routingHint: string | null; status: "matched" | "missing" | "different" };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCodexModel(model: ExtensionContext["model"]): model is NonNullable<ExtensionContext["model"]> {
  return model?.provider === provider && model.api === api;
}

function readTerminalTier(data: unknown): Sample["response"] {
  if (!isRecord(data) || typeof data.type !== "string" || !terminalEvents.has(data.type)) return;
  const tier = isRecord(data.response) ? data.response.service_tier : undefined;
  return { serviceTier: typeof tier === "string" && tier.length > 0 ? tier : null };
}

export default function codexFast(pi: ExtensionAPI): void {
  let selection: Selection | undefined;
  let pending: Sample | undefined;
  let stopTrace: (() => void) | undefined;
  const traceEnabled = process.env.PI_CODEX_FAST_TRACE === "1";

  function observeSelection(model: ExtensionContext["model"]): Selection | undefined {
    if (!isCodexModel(model)) selection = undefined;
    else if (selection?.model !== model.id) selection = { model: model.id, recorded: false };
    return selection;
  }

  pi.on("session_start", (_event, ctx) => {
    selection = undefined;
    pending = undefined;
    observeSelection(ctx.model);
    if (!traceEnabled || stopTrace) return;
    stopTrace = traceCodexTransport(routingHintHeader, (kind, actual) => {
      if (!pending || pending.transport) return;
      const expected = `model=${pending.selection.model};tier=${requestedServiceTier}`;
      pending.transport = {
        kind,
        routingHint: actual === expected ? expected : null,
        status: actual === expected ? "matched" : actual === null ? "missing" : "different",
      };
    });
  });

  pi.on("session_shutdown", () => {
    stopTrace?.();
    stopTrace = undefined;
  });

  pi.on("model_select", ({ model }) => {
    observeSelection(model);
  });

  pi.on("before_provider_headers", ({ headers }, { model }) => {
    if (!isCodexModel(model)) return;

    // Use one canonical key even when another configuration supplied a differently cased hint.
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === routingHintHeader) Reflect.deleteProperty(headers, name);
    }
    headers[routingHintHeader] = `model=${model.id};tier=${requestedServiceTier}`;
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    const current = observeSelection(ctx.model);
    if (!current || !isRecord(payload) || payload.model !== current.model) return;

    if (!current.recorded) pending ??= { selection: current, response: undefined };
    return { ...payload, service_tier: requestedServiceTier };
  });

  pi.on("provider_stream_event", (event) => {
    if (event.provider !== provider || event.api !== api || event.model !== pending?.selection.model) return;
    pending.response ??= readTerminalTier(event.data);
  });

  pi.on("turn_end", ({ message, entries }, ctx) => {
    const sample = pending;
    pending = undefined;
    if (!sample || message.role !== "assistant") return;
    const { model } = sample.selection;
    if (message.provider !== provider || message.api !== api || message.model !== model) return;

    sample.selection.recorded = true;
    const transport = sample.transport ?? { status: "not-observed" as const };
    if (traceEnabled && ctx.hasUI) {
      const detail =
        "kind" in transport ? `${transport.kind}: ${transport.routingHint ?? transport.status}` : transport.status;
      ctx.ui.notify(`Codex Fast transport (${model}): ${detail}`, "info");
    }
    return {
      entries: [
        ...entries,
        {
          type: "custom",
          customType: "codex-fast-service-tier",
          data: {
            provider,
            model,
            requestedServiceTier,
            reportedServiceTier: sample.response?.serviceTier ?? null,
            ...(traceEnabled ? { transport } : {}),
          },
        },
      ],
    };
  });
}
