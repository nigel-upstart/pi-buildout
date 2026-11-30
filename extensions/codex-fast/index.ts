import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const provider = "openai-codex";
const api = "openai-codex-responses";
const requestedServiceTier = "priority";
const terminalEvents = new Set(["response.completed", "response.done", "response.incomplete"]);

type Selection = { model: string; recorded: boolean };
type Sample = { selection: Selection; response: { serviceTier: string | null } | undefined };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTerminalTier(data: unknown): Sample["response"] {
  if (!isRecord(data) || typeof data.type !== "string" || !terminalEvents.has(data.type)) return;
  const tier = isRecord(data.response) ? data.response.service_tier : undefined;
  return { serviceTier: typeof tier === "string" && tier.length > 0 ? tier : null };
}

export default function codexFast(pi: ExtensionAPI): void {
  let selection: Selection | undefined;
  let pending: Sample | undefined;

  function observeSelection(model: ExtensionContext["model"]): Selection | undefined {
    if (model?.provider !== provider || model.api !== api) selection = undefined;
    else if (selection?.model !== model.id) selection = { model: model.id, recorded: false };
    return selection;
  }

  pi.on("session_start", (_event, ctx) => {
    selection = undefined;
    pending = undefined;
    observeSelection(ctx.model);
  });

  pi.on("model_select", ({ model }) => {
    observeSelection(model);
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

  pi.on("turn_end", ({ message, entries }) => {
    const sample = pending;
    pending = undefined;
    if (!sample || message.role !== "assistant") return;
    const { model } = sample.selection;
    if (message.provider !== provider || message.api !== api || message.model !== model) return;

    sample.selection.recorded = true;
    return {
      entries: [
        ...entries,
        {
          type: "custom",
          customType: "codex-fast-service-tier",
          data: { provider, model, requestedServiceTier, reportedServiceTier: sample.response?.serviceTier ?? null },
        },
      ],
    };
  });
}
