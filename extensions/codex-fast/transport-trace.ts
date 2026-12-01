export type Transport = "http" | "websocket";

function inspect(
  input: unknown,
  init: { headers?: HeadersInit } | undefined,
  report: (headers: Headers) => void,
): void {
  try {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "chatgpt.com" || url.pathname !== "/backend-api/codex/responses") return;
    report(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
  } catch {
    // Diagnostics must not affect the request.
  }
}

export function traceCodexTransport(header: string, report: (transport: Transport, value: string | null) => void) {
  const fetch = globalThis.fetch;
  const socket = globalThis.WebSocket;
  let reporter: typeof report | undefined = report;
  const tracedFetch: typeof fetch = function (input, init) {
    if (reporter) {
      inspect(input, init, (headers) => {
        reporter?.("http", headers.get(header));
      });
    }
    return fetch(input, init);
  };
  const tracedSocket =
    typeof socket === "function"
      ? new Proxy(socket, {
          construct(target, args: [string | URL, { headers?: HeadersInit }?], newTarget: typeof socket): object {
            if (reporter) {
              inspect(args[0], args[1], (headers) => {
                reporter?.("websocket", headers.get(header));
              });
            }
            return Reflect.construct(target, args, newTarget) as object;
          },
        })
      : undefined;
  globalThis.fetch = tracedFetch;
  if (tracedSocket) globalThis.WebSocket = tracedSocket;
  return () => {
    // A provider may retain a constructor even after we restore the global.
    reporter = undefined;
    if (globalThis.fetch === tracedFetch) globalThis.fetch = fetch;
    if (tracedSocket && globalThis.WebSocket === tracedSocket) globalThis.WebSocket = socket;
  };
}
