/**
 * Modified from upstream pi-otel 0.3.0: passes owned configuration to the span
 * tracker, uses the scoped SDK tracer, exposes export-delivery health, wires
 * the SDK at session_start without a reachability gate, and treats `/otel
 * stop` / `/otel start` as a runtime disable and resume across reloads.
 * Superseded transitions cannot rewire the SDK. GenAI span names are
 * unconditional.
 *
 * pi-otel — OpenTelemetry traces for pi-coding-agent.
 *
 * Wires pi lifecycle events into an OTel span tree:
 *   invoke_agent pi (per user prompt)
 *   └─ pi.turn
 *      ├─ chat {model}
 *      └─ execute_tool {tool}
 *
 * See `_plans/SPEC.md` for the full design.
 *
 * Export is on from session_start whenever `otel.enabled` resolves true; no
 * command is needed. The `/otel` command (Aspire launcher) registered below via
 * `registerOtelCommand` only changes that state: start/stop the local
 * dashboard, stop/resume export at runtime, repoint the endpoint, and report
 * status. We also expose `pi.events` channels (`pi-otel:status`,
 * `pi-otel:trace-active`) for future consumers.
 *
 * ## pi-otel:log — extensibility API for other pi packages
 *
 * Any pi extension can route structured log records through pi-otel by emitting:
 *
 *   pi.events.emit("pi-otel:log", {
 *     eventName: "my-package.something",   // lands as event.name attribute
 *     severity: "info",                    // "debug" | "info" | "warn" | "error"
 *     body: "human-readable message",
 *     attributes: { "key": "value" },      // optional; string | number | boolean values
 *   });
 *
 * No-op if signals.logs is disabled or the OTel SDK is not yet initialized.
 * pi-otel uses this channel internally for its own lifecycle events.
 */

import { basename } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { SeverityNumber } from "@opentelemetry/api-logs";
import {
  ATTR_FINISH_REASONS,
  ATTR_HTTP_STATUS_CODE,
  ATTR_PI_CWD,
  ATTR_PI_SESSION_ID,
  ATTR_REQUEST_MODEL,
  ATTR_RESPONSE_ID,
  ATTR_RESPONSE_MODEL,
  ATTR_SYSTEM,
  applyUsageAttrs,
  GEN_AI_SYSTEM_PI,
} from "./attrs.js";
import { registerOtelCommand } from "./commands/otel.js";
import type { OtelConfig } from "./config.js";
import { normalizeProtocol, resolveConfig } from "./config.js";
import {
  createLogChannelEmitter,
  emitLifecycleLog,
  LOG_CHANNEL,
} from "./otel/logs.js";
import {
  getExportHealth,
  resetExportHealth,
  setExportState,
} from "./otel/health.js";
import { initSdk, shutdownSdk } from "./otel/sdk.js";
import { registerShellPropagation } from "./shell-propagation.js";
import { SpanTracker } from "./spans.js";

const SEVERITY_MAP: Record<string, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

// Pi reloads extension modules without their module cache. Keep only the
// explicit stop override on the process, where it survives a fresh load.
const EXPORT_CONTROL_KEY = Symbol.for("pi-buildout.otel.export-control");
const globals = globalThis as typeof globalThis & {
  [EXPORT_CONTROL_KEY]?: { stopped: boolean };
};
const exportControl = (globals[EXPORT_CONTROL_KEY] ??= { stopped: false });

export default function (pi: ExtensionAPI): void {
  registerOtelCommand(pi, () => ctx0?.cwd);

  // Typed emitter for this extension's own records. It rejects the event names
  // SpanTracker emits when a span ends, so a duplicate cannot be reintroduced
  // here without failing the build.
  const emitLog = createLogChannelEmitter((channel, payload) => {
    pi.events.emit(channel, payload);
  });

  // pi-otel:log — any pi extension can emit structured log records through
  // pi-otel. No-op when signals.logs is disabled (LoggerProvider not registered).
  pi.events.on(LOG_CHANNEL, (data: unknown) => {
    if (!data || typeof data !== "object") return;
    const {
      eventName = "pi-otel.log",
      severity = "info",
      body = "",
      attributes = {},
    } = data as {
      eventName?: string;
      severity?: string;
      body?: string;
      attributes?: Record<string, string | number | boolean>;
    };
    emitLifecycleLog(
      eventName,
      SEVERITY_MAP[severity] ?? SeverityNumber.INFO,
      body,
      attributes,
    );
  });

  let ctx0: ExtensionContext | undefined;
  let tracker: SpanTracker | null = null;
  let sessionIdRef: string | undefined;
  let sessionStartLogged = false;
  let shellPropagationOn = false;
  // The bus does not await listeners. A newer transition invalidates any
  // earlier listener still waiting for the retired SDK to flush.
  let transition = 0;

  const notify = (
    msg: string,
    severity: "info" | "warning" | "error" = "info",
  ) => {
    try {
      ctx0?.ui?.notify?.(msg, severity);
    } catch {
      // best-effort
    }
  };

  function wireSdk(
    cfg: OtelConfig,
    opts: { silentSuccess?: boolean } = {},
  ): void {
    const runtime = initSdk(cfg, notify, opts);
    if (!runtime) {
      tracker = null;
      pi.events.emit("pi-otel:status", { state: "disabled" });
      return;
    }
    tracker = new SpanTracker({
      tracer: runtime.tracer,
      captureContent: cfg.captureContent,
      maxAttributeBytes: cfg.maxAttributeBytes,
      cwd: cfg.cwd,
      sessionId: () => sessionIdRef,
    });
    pi.events.emit("pi-otel:status", {
      state: "ready",
      endpoint: cfg.endpoint,
      protocol: cfg.protocol,
      health: getExportHealth(),
    });
    // Fire once: wiring can happen at session_start OR later via dashboard-ready.
    if (!sessionStartLogged) {
      sessionStartLogged = true;
      emitLog({
        eventName: "pi.session.start",
        severity: "info",
        body: `pi session ${sessionIdRef ?? "(ephemeral)"} started`,
        attributes: {
          [ATTR_SYSTEM]: GEN_AI_SYSTEM_PI,
          [ATTR_PI_CWD]: cfg.cwd,
          "service.name": cfg.serviceName,
          ...(sessionIdRef ? { [ATTR_PI_SESSION_ID]: sessionIdRef } : {}),
        },
      });
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    ctx0 = ctx;
    // A reused Pi process must not report the prior session's accepted export
    // as health for a new session that has not wired or delivered anything.
    resetExportHealth();
    const cfg = resolveConfig(ctx.cwd);
    if (!cfg.enabled) {
      tracker = null;
      setExportState("inactive");
      return;
    }
    if (cfg.propagateToShell && cfg.signals.traces && !shellPropagationOn) {
      shellPropagationOn = true;
      registerShellPropagation(pi, ctx.cwd, () => tracker);
    }
    // Best-effort session id from the session manager. Cleared first: a session
    // transition reuses this process, so a retained id would label the new
    // session's telemetry with the previous session's identifier whenever no
    // session file is available. Refreshed even while export is stopped, so a
    // later `/otel start` labels this session, not the one before the stop.
    sessionIdRef = undefined;
    try {
      const file = ctx.sessionManager?.getSessionFile?.();
      if (file) sessionIdRef = basename(file, ".jsonl");
    } catch {
      // ignore
    }
    if (exportControl.stopped) {
      tracker = null;
      setExportState("stopped");
      pi.events.emit("pi-otel:status", { state: "stopped" });
      return;
    }
    // Wire unconditionally (#44). Upstream gated this on a one-shot 300 ms TCP
    // probe, so a collector that was briefly unreachable cost the whole
    // session's telemetry. The exporters retry on their own schedule, data
    // produced while the endpoint is down is dropped rather than queued for
    // replay, and the diag bridge drops failure diagnostics until delivery
    // recovers (see otel/logs.ts), so a dead endpoint stays quiet. Nothing here
    // waits on the network, so startup gains no latency.
    wireSdk(cfg);
  });

  pi.on("before_agent_start", async (event, _ctx) => {
    // Pi 1.6.0 also starts runs from idle custom messages, which carry no user prompt.
    tracker?.startInteraction(event?.messageType === "user" ? event.prompt : undefined);
    const tid = tracker?.activeTraceId();
    if (tid) pi.events.emit("pi-otel:trace-active", { traceId: tid });
  });

  pi.on("turn_start", async (event, _ctx) => {
    const idx = (event as any)?.turnIndex;
    tracker?.startTurn(typeof idx === "number" ? idx : undefined);
  });

  pi.on("turn_end", async (_event, _ctx) => {
    tracker?.endTurn();
  });

  pi.on("message_start", async (event, _ctx) => {
    const msg = (event as any)?.message;
    if (!msg) return;
    if (msg.role === "assistant") {
      // Custom providers that skip options.onPayload never emit
      // before_provider_request (#10). The stream `start` event still reaches
      // us here, so open the span now and let message_end close it as usual.
      if (tracker && !tracker.hasOpenLlmRequest()) {
        tracker.startLlmRequest(
          typeof msg.model === "string" ? msg.model : undefined,
          typeof msg.provider === "string" ? msg.provider : undefined,
          { synthesized: true },
        );
      }
    } else if (msg.role === "user") {
      tracker?.noteUserMessage(msg.content);
    } else if (msg.role === "toolResult") {
      tracker?.noteToolResultMessage({
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: msg.content,
      });
    }
  });

  pi.on("before_provider_request", async (event, ctx) => {
    // event.payload shape varies per provider; try to lift a model field.
    const payload = (event as any)?.payload;
    const model =
      payload?.model ?? payload?.modelId ?? payload?.modelName ?? undefined;
    // ctx.model is a live getter for the active model — best-known provider
    // at request start; noteAssistantMessage corrects/fills it from the
    // response if this guess is wrong or missing.
    tracker?.startLlmRequest(
      typeof model === "string" ? model : undefined,
      ctx.model?.provider,
    );
    if (typeof model === "string") {
      tracker?.setLlmAttrs({ [ATTR_REQUEST_MODEL]: model });
    }
  });

  pi.on("after_provider_response", async (event, _ctx) => {
    const status = (event as any)?.status;
    const headers = (event as any)?.headers ?? {};
    const attrs: Record<string, unknown> = {};
    if (typeof status === "number") attrs[ATTR_HTTP_STATUS_CODE] = status;
    // Common response-id headers across providers.
    const respId =
      headers["x-request-id"] ??
      headers["request-id"] ??
      headers["anthropic-request-id"] ??
      headers["openai-response-id"];
    if (typeof respId === "string") attrs[ATTR_RESPONSE_ID] = respId;
    tracker?.setLlmAttrs(attrs);
    // Note: end is deferred to message_end so we can attach usage/cost.
  });

  pi.on("message_end", async (event, _ctx) => {
    const msg = (event as any)?.message;
    if (!msg || msg.role !== "assistant") return;
    const attrs: Record<string, unknown> = {};
    if (typeof msg.model === "string") attrs[ATTR_RESPONSE_MODEL] = msg.model;
    const finish = msg.finishReason ?? msg.stopReason ?? msg.finish_reason;
    if (typeof finish === "string") attrs[ATTR_FINISH_REASONS] = [finish];
    applyUsageAttrs(attrs, msg.usage);
    tracker?.setLlmAttrs(attrs);
    tracker?.noteAssistantMessage(msg);
    if (finish === "error") {
      // Pass the error to endLlmRequest so the span records the failure: it sets
      // the span status, error.type, and the error label on the duration metric.
      // Ending without it would leave a failed request looking identical to a
      // successful one on both the span and the metric.
      //
      // endLlmRequest also emits the pi.llm_request.error record itself, with
      // request/response model and stacktrace, so this path deliberately emits
      // nothing further.
      const message =
        typeof msg.errorMessage === "string" && msg.errorMessage
          ? msg.errorMessage
          : `LLM request failed (${finish})`;
      tracker?.endLlmRequest(new Error(message));
      return;
    }
    tracker?.endLlmRequest();
  });

  pi.on("tool_execution_start", async (event, _ctx) => {
    const e = event as any;
    if (!e?.toolCallId || !e?.toolName) return;
    tracker?.startTool(e.toolCallId, e.toolName, e.args);
  });

  pi.on("tool_execution_end", async (event, _ctx) => {
    const e = event as any;
    if (!e?.toolCallId) return;
    // endTool owns the pi.tool.error record, emitting it with the tool name, call
    // id, and (under full capture) the result.
    tracker?.endTool(e.toolCallId, { isError: !!e.isError, result: e.result });
  });

  pi.on("agent_end", async (_event, _ctx) => {
    tracker?.endInteraction();
  });

  pi.on("session_shutdown", async (_event, _ctx) => {
    const current = ++transition;
    ctx0 = undefined;
    // Defensive: close any in-flight interaction before flushing.
    tracker?.endInteraction();
    tracker = null;
    emitLog({
      eventName: "pi.session.end",
      severity: "info",
      body: `pi session ${sessionIdRef ?? "(ephemeral)"} ended`,
      attributes: {
        [ATTR_SYSTEM]: GEN_AI_SYSTEM_PI,
        ...(sessionIdRef ? { [ATTR_PI_SESSION_ID]: sessionIdRef } : {}),
      },
    });
    // A session transition (/clear, /reload, /resume) shuts this session down and
    // starts another in the same process. Without resetting, the next session
    // wires successfully but never records pi.session.start, while still
    // recording pi.session.end — leaving unpaired session records.
    sessionStartLogged = false;
    await shutdownSdk();
    if (current === transition) {
      pi.events.emit("pi-otel:status", { state: "shutdown" });
    }
  });

  // Anchor exported for the launcher extension. The launcher can call
  // `pi.events.emit("pi-otel:request-status", null)` and we reply with state.
  pi.events.on("pi-otel:request-status", () => {
    pi.events.emit("pi-otel:status", {
      state: tracker ? "ready" : exportControl.stopped ? "stopped" : "disabled",
      health: getExportHealth(),
    });
  });

  // `/otel stop`: disable export at runtime, whether or not a local dashboard
  // was running. Pending data is flushed best-effort (bounded) and new spans,
  // metrics, and logs are not recorded until `/otel start` resumes export.
  pi.events.on("pi-otel:dashboard-stopped", async () => {
    ++transition;
    exportControl.stopped = true;
    tracker?.endInteraction();
    tracker = null;
    const shutdown = shutdownSdk();
    setExportState("stopped");
    pi.events.emit("pi-otel:status", { state: "stopped" });
    await shutdown;
  });

  async function rewireSdk(cfg: OtelConfig, opts?: { silentSuccess?: boolean }) {
    const current = ++transition;
    exportControl.stopped = false;
    tracker?.endInteraction();
    tracker = null;
    setExportState("inactive");
    await shutdownSdk();
    if (current === transition) wireSdk(cfg, opts);
  }

  // `/otel start` when no local dashboard came up: resume a runtime-stopped
  // export at the resolved endpoint. A no-op when export was never stopped, so
  // a failed dashboard launch never disturbs a working remote pipeline.
  pi.events.on("pi-otel:resume", async () => {
    if (!exportControl.stopped || !ctx0) return;
    const cfg = resolveConfig(ctx0.cwd);
    // Runtime commands never override otel.enabled=false / PI_OTEL_DISABLED.
    if (!cfg.enabled) return;
    await rewireSdk(cfg);
  });

  // Re-init the SDK when the dashboard becomes available mid-session, or when
  // `/otel connect` rewires us to an external collector. Without this, the
  // exporter keeps retrying against the dead endpoint it was wired to at
  // session_start. Payload `endpoint`/`protocol` override resolved config.
  pi.events.on("pi-otel:dashboard-ready", async (payload) => {
    if (!ctx0) return;
    const cfg = resolveConfig(ctx0.cwd);
    if (!cfg.enabled) return;
    const override = (payload ?? {}) as {
      endpoint?: string;
      protocol?: string;
    };
    if (typeof override.endpoint === "string" && override.endpoint) {
      cfg.endpoint = override.endpoint;
    }
    if (typeof override.protocol === "string" && override.protocol) {
      cfg.protocol = normalizeProtocol(override.protocol);
    }
    // Caller (e.g. /otel start) already notified success; don't clobber it.
    await rewireSdk(cfg, { silentSuccess: true });
  });

  // TODO(SPEC §9 q1): inject TRACEPARENT into bash subprocesses once pi
  // exposes a subprocess-env hook for the bash tool.
  // TODO(SPEC §7 P3): redaction + truncation for captureContent != "full".
}
