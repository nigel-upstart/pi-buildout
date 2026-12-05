import type { Agent, ClientRequest, RequestOptions } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

type Send = (data: Uint8Array, timeoutMs: number) => Promise<unknown>;
type Transport = { send: Send; shutdown(): void };
type RequestAgent = Agent & {
  addRequest(request: ClientRequest, options: RequestOptions): void;
};
type HttpTransport = Transport & {
  _transport: Transport & {
    _parameters: { agentFactory: (protocol: string) => Agent | Promise<Agent> };
  };
  retry(data: Uint8Array, timeoutMs: number, delayMs: number): Promise<unknown>;
};
type GrpcCall = { cancel(): void };
type GrpcCallback = (error: unknown, response: unknown) => void;
type GrpcClient = {
  export(data: Buffer, metadata: unknown, options: unknown, callback: GrpcCallback): GrpcCall;
};

/**
 * The pinned OTLP exporters wait for pending sends before closing transports.
 * Bind cancellation at the transport boundary so a retired runtime can close
 * its own clients even when that wait times out. Upstream still owns protocol
 * configuration, serialization, and retry policy.
 */
export function bindExporterShutdown(
  exporter: object,
  protocol: string,
  signal: AbortSignal,
): void {
  // This is the OpenTelemetry JS 0.222.0 transport layout. The natural-exit
  // tests cover both transports and the HTTP retry timer on dependency bumps.
  const transport = (exporter as { _delegate?: { _transport?: Transport } })._delegate
    ?._transport;
  if (
    !transport ||
    typeof transport.send !== "function" ||
    typeof transport.shutdown !== "function"
  ) {
    throw new Error("Unsupported OTLP exporter transport");
  }
  const error = new Error("OTLP export cancelled during SDK shutdown");
  const cancelled = { status: "failure", error };
  const send = transport.send.bind(transport);
  transport.send = (data, timeoutMs) =>
    signal.aborted ? Promise.resolve(cancelled) : send(data, timeoutMs);

  if (protocol === "grpc") {
    bindGrpcShutdown(transport, signal);
    return;
  }

  // The HTTP delegate wraps its transport in RetryingTransport. Keep its
  // backoff calculation, but let shutdown cancel the scheduled wait.
  const http = transport as HttpTransport;
  const underlying = http._transport;
  const parameters = underlying?._parameters;
  if (
    typeof http.retry !== "function" ||
    typeof underlying?.send !== "function" ||
    typeof parameters?.agentFactory !== "function"
  ) {
    throw new Error("Unsupported OTLP HTTP retry transport");
  }
  http.retry = async (data, timeoutMs, delayMs) => {
    try {
      await delay(delayMs, undefined, { signal });
    } catch {
      return cancelled;
    }
    return signal.aborted ? cancelled : underlying.send(data, timeoutMs);
  };

  // Wrap the configured factory so per-signal TLS and keep-alive settings
  // remain intact. Reject requests that reach the agent after cancellation,
  // including requests delayed by the exporter's lazy module loading.
  const createAgent = parameters.agentFactory.bind(parameters);
  let agentPromise: Promise<Agent> | undefined;
  parameters.agentFactory = (scheme) =>
    (agentPromise ??= Promise.resolve(createAgent(scheme)).then((agent) => {
      const requestAgent = agent as RequestAgent;
      const addRequest = requestAgent.addRequest.bind(requestAgent);
      const pending = new Set<ClientRequest>();
      requestAgent.addRequest = (request, options) => {
        if (signal.aborted) {
          request.destroy(error);
          return;
        }
        pending.add(request);
        request.once("close", () => pending.delete(request));
        addRequest(request, options);
      };
      signal.addEventListener("abort", () => {
        for (const request of pending) request.destroy(error);
        agent.destroy();
      }, { once: true });
      return agent;
    }));
}

function bindGrpcShutdown(transport: Transport, signal: AbortSignal): void {
  if (!Object.hasOwn(transport, "_client")) {
    throw new Error("Unsupported OTLP gRPC transport");
  }
  // The SDK constructs and sometimes replaces its client lazily. Keep the
  // call handles each client returns: grpc-js channel.close() alone leaves
  // already-started calls and their deadline timers running.
  const pending = new Set<GrpcCall>();
  let client: GrpcClient | undefined;
  Object.defineProperty(transport, "_client", {
    get: () => client,
    set: (next: GrpcClient | undefined) => {
      client = next;
      if (!next) return;
      const send = next.export.bind(next);
      next.export = (data, metadata, options, callback) => {
        const call = send(data, metadata, options, (error, response) => {
          pending.delete(call);
          callback(error, response);
        });
        pending.add(call);
        return call;
      };
    },
  });
  signal.addEventListener("abort", () => {
    for (const call of pending) call.cancel();
    transport.shutdown();
  }, { once: true });
}
