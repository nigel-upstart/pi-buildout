/**
 * Export delivery health shared by the scoped SDK runtime and `/otel status`,
 * plus the live export state and the delivery-settled signal the diag bridge
 * uses to stay quiet while an endpoint is failing.
 *
 * A successful callback means the configured OTLP endpoint accepted the
 * payload. It deliberately does not claim that a downstream backend indexed
 * the data; that remains a collector/backend health concern.
 */

export type ExportSignal = "traces" | "metrics" | "logs";

export interface SignalExportHealth {
  enabled: boolean;
  attempts: number;
  successes: number;
  failures: number;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastError?: string;
}

/**
 * Live export state, independent of resolved configuration:
 * - `inactive`: no Pi SDK is wired (disabled, not yet started, or shut down).
 * - `active`: Pi's providers are wired and exporting.
 * - `stopped`: `/otel stop` disabled export at runtime; `/otel start` resumes.
 */
export type ExportState = "inactive" | "active" | "stopped";

export interface ExportHealthSnapshot {
  configured: boolean;
  state: ExportState;
  endpoint?: string;
  protocol?: string;
  signals: Record<ExportSignal, SignalExportHealth>;
}

type ExportResult = { code: number; error?: Error };
type ExportCallback = (result: ExportResult) => void;
type ExporterShape = {
  export(items: unknown, callback: ExportCallback): void;
  shutdown(): Promise<void>;
  forceFlush?: () => Promise<void>;
};

function emptySignal(enabled = false): SignalExportHealth {
  return { enabled, attempts: 0, successes: 0, failures: 0 };
}

let exportState: ExportState = "inactive";

// Delivery activity across all signals. Every signal targets the same
// endpoint, so the most recently completed export is the best available proxy
// for whether that endpoint is currently accepting data.
let inFlight = 0;
// Incremented whenever health is (re)configured or reset. Exporters remember
// the generation they were wrapped under, so a retired runtime whose flush
// outlived a bounded shutdown cannot report into its successor's health.
let generation = 0;
let lastResultOk: boolean | undefined;

let health: Omit<ExportHealthSnapshot, "state"> = {
  configured: false,
  signals: {
    traces: emptySignal(),
    metrics: emptySignal(),
    logs: emptySignal(),
  },
};

export function configureExportHealth(args: {
  endpoint: string;
  protocol: string;
  signals: Record<ExportSignal, boolean>;
}): void {
  generation += 1;
  inFlight = 0;
  lastResultOk = undefined;
  health = {
    configured: true,
    endpoint: args.endpoint,
    protocol: args.protocol,
    signals: {
      traces: emptySignal(args.signals.traces),
      metrics: emptySignal(args.signals.metrics),
      logs: emptySignal(args.signals.logs),
    },
  };
}

export function setExportState(state: ExportState): void {
  exportState = state;
}

export function getExportState(): ExportState {
  return exportState;
}

/**
 * True when no export is in flight and the latest completed export (if any)
 * succeeded. While an endpoint is unreachable, OTel's own diagnostics describe
 * that failure; routing them into the log pipeline would queue them and replay
 * them to the collector once it returns, so the diag bridge consults this.
 */
export function deliverySettled(): boolean {
  return inFlight === 0 && lastResultOk !== false;
}

export function resetExportHealth(): void {
  generation += 1;
  inFlight = 0;
  lastResultOk = undefined;
  health = {
    configured: false,
    signals: {
      traces: emptySignal(),
      metrics: emptySignal(),
      logs: emptySignal(),
    },
  };
}

export function getExportHealth(): ExportHealthSnapshot {
  return { ...structuredClone(health), state: exportState };
}

function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}

function beginAttempt(signal: ExportSignal): void {
  inFlight += 1;
  const state = health.signals[signal];
  state.attempts += 1;
  state.lastAttemptAt = new Date().toISOString();
}

function finishAttempt(signal: ExportSignal, result: ExportResult): void {
  inFlight = Math.max(0, inFlight - 1);
  lastResultOk = result.code === 0;
  const state = health.signals[signal];
  const now = new Date().toISOString();
  // ExportResultCode.SUCCESS is 0 in @opentelemetry/core. Avoiding a runtime
  // import keeps the health wrapper independent of exporter implementation.
  if (result.code === 0) {
    state.successes += 1;
    state.lastSuccessAt = now;
    delete state.lastError;
    return;
  }
  state.failures += 1;
  state.lastFailureAt = now;
  state.lastError = result.error ? errorMessage(result.error) : "export failed";
}

/** Wrap an exporter without changing its protocol-specific optional methods. */
export function instrumentExporter<T extends ExporterShape>(
  signal: ExportSignal,
  exporter: T,
): T {
  const owner = generation;
  const current = () => owner === generation;
  return new Proxy(exporter, {
    get(target, property, receiver) {
      if (property === "export") {
        return (items: unknown, callback: ExportCallback): void => {
          if (current()) beginAttempt(signal);
          try {
            target.export(items, (result) => {
              if (current()) finishAttempt(signal, result);
              callback(result);
            });
          } catch (error) {
            const result = { code: 1, error: error as Error };
            if (current()) finishAttempt(signal, result);
            callback(result);
          }
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function describeSignalHealth(state: SignalExportHealth): string {
  if (!state.enabled) return "disabled";
  if (state.lastSuccessAt) {
    const suffix = state.lastFailureAt && state.lastFailureAt > state.lastSuccessAt
      ? `; latest failure ${state.lastFailureAt}${state.lastError ? ` (${state.lastError})` : ""}`
      : "";
    return `accepted ${state.lastSuccessAt}${suffix}`;
  }
  if (state.lastFailureAt) {
    return `failed ${state.lastFailureAt}${state.lastError ? ` (${state.lastError})` : ""}`;
  }
  return "no export attempted yet";
}
