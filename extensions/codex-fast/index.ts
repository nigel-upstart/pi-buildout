import { closeOpenAICodexWebSocketSessions } from "@earendil-works/pi-ai/api/openai-codex-responses";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Transport } from "./transport-trace.ts";
import { traceCodexTransport } from "./transport-trace.ts";

const provider = "openai-codex";
const api = "openai-codex-responses";
const requestedServiceTier = "priority";
const routingHintHeader = "x-codex-routing-hint";
const expiresAt = Date.parse("2026-12-08T00:00:00Z");
const maxTimerDelay = 2_147_483_647;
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
  if (Date.now() >= expiresAt) return;

  let selection: Selection | undefined;
  let pending: Sample | undefined;
  let hintedSessionId: string | undefined;
  let turnInProgress = false;
  let stopTrace: (() => void) | undefined;
  let traceTimer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const traceEnabled = process.env.PI_CODEX_FAST_TRACE === "1";

  function cleanupTrace(): void {
    clearTimeout(traceTimer);
    traceTimer = undefined;
    stopTrace?.();
    stopTrace = undefined;
  }

  function isActive(): boolean {
    if (expired) return false;
    if (Date.now() < expiresAt) return true;
    expired = true;
    selection = undefined;
    pending = undefined;
    cleanupTrace();
    return false;
  }

  function scheduleTraceExpiry(): void {
    if (!isActive()) return;
    // Node clamps timeouts above this limit to one millisecond.
    traceTimer = setTimeout(scheduleTraceExpiry, Math.min(maxTimerDelay, Math.max(1, expiresAt - Date.now())));
    traceTimer.unref();
  }

  function observeSelection(model: ExtensionContext["model"]): Selection | undefined {
    if (!isCodexModel(model)) selection = undefined;
    else if (selection?.model !== model.id) selection = { model: model.id, recorded: false };
    return selection;
  }

  pi.on("session_start", (_event, ctx) => {
    if (!isActive()) return;
    selection = undefined;
    pending = undefined;
    turnInProgress = false;
    observeSelection(ctx.model);
    if (!traceEnabled || stopTrace) return;
    stopTrace = traceCodexTransport(routingHintHeader, (kind, actual) => {
      if (!isActive() || !pending || pending.transport) return;
      const expected = `model=${pending.selection.model};tier=${requestedServiceTier}`;
      pending.transport = {
        kind,
        routingHint: actual === expected ? expected : null,
        status: actual === expected ? "matched" : actual === null ? "missing" : "different",
      };
    });
    scheduleTraceExpiry();
  });

  function retireHintedSocket(): void {
    if (hintedSessionId === undefined) return;
    closeOpenAICodexWebSocketSessions(hintedSessionId);
    hintedSessionId = undefined;
  }

  pi.on("session_shutdown", () => {
    cleanupTrace();
    retireHintedSocket();
  });

  pi.on("model_select", ({ model }) => {
    if (isActive()) observeSelection(model);
  });

  pi.on("turn_start", () => {
    turnInProgress = isActive();
    if (!turnInProgress) retireHintedSocket();
  });

  pi.on("cache_warming_decision", () => {
    if (hintedSessionId !== undefined && !isActive()) return { action: "stop" };
  });

  pi.on("before_provider_headers", ({ headers }, { model, sessionManager }) => {
    if (!isCodexModel(model)) return;
    if (!isActive()) {
      // An already-started cache warm can overlap a live response. The pool cleanup
      // closes busy sockets too, so let the turn boundary retire it in that case.
      if (!turnInProgress) retireHintedSocket();
      return;
    }
    hintedSessionId = sessionManager.getSessionId();

    // Use one canonical key even when another configuration supplied a differently cased hint.
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === routingHintHeader) Reflect.deleteProperty(headers, name);
    }
    headers[routingHintHeader] = `model=${model.id};tier=${requestedServiceTier}`;
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!isActive()) return;
    const current = observeSelection(ctx.model);
    if (!current || !isRecord(payload) || payload.model !== current.model) return;

    if (!current.recorded) pending ??= { selection: current, response: undefined };
    return { ...payload, service_tier: requestedServiceTier };
  });

  pi.on("provider_stream_event", (event) => {
    if (!isActive()) return;
    if (event.provider !== provider || event.api !== api || event.model !== pending?.selection.model) return;
    pending.response ??= readTerminalTier(event.data);
  });

  pi.on("turn_end", ({ message, entries }, ctx) => {
    turnInProgress = false;
    if (!isActive()) {
      retireHintedSocket();
      return;
    }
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
