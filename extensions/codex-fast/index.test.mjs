import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import codexFast from "./index.ts";
import { traceCodexTransport } from "./transport-trace.ts";

const codex = "openai-codex";
const modelId = "fixture";
const entryType = "codex-fast-service-tier";
const baseUrl = "https://chatgpt.com";
const cutoff = Date.parse("2026-12-08T00:00:00Z");

/** @param {string | undefined} tier @param {string} type */
function streamResponse(tier, type) {
  // A preliminary event is not proof of the tier that served the completed request.
  const started = { type: "response.created", response: { service_tier: "priority" } };
  const done = { type, response: { id: "resp_fixture", output: [], status: "completed", service_tier: tier } };
  return new Response(`data: ${JSON.stringify(started)}\n\ndata: ${JSON.stringify(done)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

/** @param {string | null} reportedServiceTier */
function sample(reportedServiceTier, model = modelId) {
  return {
    provider: codex,
    model,
    requestedServiceTier: "priority",
    reportedServiceTier,
    transport: { kind: "http", routingHint: `model=${model};tier=priority`, status: "matched" },
  };
}

test("real Pi sends Fast hints and samples per selection only before the cutoff", async (t) => {
  let now = cutoff - 60_000;
  t.mock.method(Date, "now", () => now);
  const previousTrace = process.env.PI_CODEX_FAST_TRACE;
  process.env.PI_CODEX_FAST_TRACE = "1";
  t.after(() => {
    if (previousTrace === undefined) delete process.env.PI_CODEX_FAST_TRACE;
    else process.env.PI_CODEX_FAST_TRACE = previousTrace;
  });
  const cwd = await mkdtemp(join(tmpdir(), "pi-codex-fast-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    extensionFactories: [codexFast],
  });
  await loader.reload();
  const runtime = await ModelRuntime.create({
    authPath: join(cwd, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  /** @type {import('@earendil-works/pi-coding-agent').ProviderModelConfig} */
  const model = {
    id: modelId,
    name: "Fixture",
    input: ["text"],
    contextWindow: 100_000,
    maxTokens: 1000,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }));
  runtime.registerProvider(codex, {
    api: "openai-codex-responses",
    baseUrl: `${baseUrl}/backend-api`,
    apiKey: `fixture.${claims.toString("base64")}.fixture`,
    headers: { "X-Codex-Routing-Hint": "model=stale;tier=default", "x-fixture-keep": "keep" },
    models: [model, { ...model, id: "fixture-next" }],
  });
  runtime.registerProvider("fixture-openai", {
    api: "openai-responses",
    baseUrl,
    apiKey: "fixture",
    models: [model],
  });
  const fastModel = runtime.getModel(codex, modelId);
  const otherModel = runtime.getModel("fixture-openai", modelId);
  const nextModel = runtime.getModel(codex, "fixture-next");
  assert.ok(fastModel && otherModel && nextModel);

  /** @type {unknown[]} */
  const requestedTiers = [];
  /** @type {(string | null)[]} */
  const routingHints = [];
  /** @type {typeof fetch} */
  const mockFetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, baseUrl);
    const body =
      request.headers.get("content-encoding") === "zstd"
        ? zstdDecompressSync(Buffer.from(await request.arrayBuffer())).toString()
        : await request.text();
    const payload = JSON.parse(body);
    requestedTiers.push(payload.service_tier);
    routingHints.push(request.headers.get("x-codex-routing-hint"));
    if (payload.service_tier) assert.equal(request.headers.get("x-fixture-keep"), "keep");
    const tier = ["default", "priority", "default", undefined, "priority"][requestedTiers.length - 1];
    return streamResponse(tier, requestedTiers.length === 5 ? "response.done" : "response.completed");
  };
  const originalFetch = t.mock.method(globalThis, "fetch", mockFetch);
  const originalSocket = globalThis.WebSocket;
  /** @type {(string | null)[]} */
  const socketHints = [];
  /** @type {unknown[]} */
  const socketTiers = [];
  /** @type {TestSocket[]} */
  const sockets = [];
  class TestSocket extends EventTarget {
    readyState = 1;
    /** @param {string} url @param {{headers: HeadersInit}} options */
    constructor(url, options) {
      super();
      assert.equal(url, "wss://chatgpt.com/backend-api/codex/responses");
      socketHints.push(new Headers(options.headers).get("x-codex-routing-hint"));
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    /** @param {string} data */
    send(data) {
      socketTiers.push(JSON.parse(data).service_tier);
      if (socketTiers.length === 1) now = cutoff;
      queueMicrotask(() => {
        assert.equal(this.readyState, 1, "the cutoff must not close an in-flight response");
        const data = JSON.stringify({ type: "response.completed", response: { output: [], status: "completed" } });
        this.dispatchEvent(new MessageEvent("message", { data }));
      });
    }
    close() {
      this.readyState = 3;
    }
  }
  const socketConstructor = /** @type {typeof WebSocket} */ (/** @type {unknown} */ (TestSocket));
  globalThis.WebSocket = socketConstructor;
  t.after(() => {
    globalThis.WebSocket = originalSocket;
  });
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  settingsManager.setTransport("sse");
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    modelRuntime: runtime,
    model: fastModel,
    resourceLoader: loader,
    sessionManager: manager,
    settingsManager,
    noTools: "all",
  });
  t.after(() => session.dispose());
  /** @type {string[]} */
  const notifications = [];
  const uiContext = /** @type {import('@earendil-works/pi-coding-agent').ExtensionUIContext} */ ({
    notify(message) {
      notifications.push(message);
    },
  });
  await session.bindExtensions({ uiContext });

  const prompt = async () => {
    await session.prompt("fixture prompt");
    const message = session.messages.at(-1);
    assert.equal(message?.role, "assistant");
    assert.equal(message.stopReason, "stop", message.errorMessage);
  };
  const samples = async () => {
    const file = manager.getSessionFile();
    assert.ok(file);
    const jsonl = await readFile(file, "utf8");
    return jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.type === "custom" && entry.customType === entryType)
      .map((entry) => entry.data);
  };

  await prompt();
  await prompt();
  assert.deepEqual(await samples(), [sample("default")], "repeat calls do not create or overwrite the sample");
  await session.setModel(otherModel);
  await prompt();
  assert.deepEqual(await samples(), [sample("default")], "other providers are ignored, even with the same model ID");
  await session.setModel(fastModel);
  await prompt();
  assert.deepEqual(await samples(), [sample("default"), sample(null)], "missing tier stays unknown on reselection");
  await session.setModel(nextModel);
  await prompt();
  assert.deepEqual(await samples(), [sample("default"), sample(null), sample("priority", nextModel.id)]);
  assert.deepEqual(requestedTiers, ["priority", "priority", undefined, "priority", "priority"]);
  const hint = "model=fixture;tier=priority";
  assert.deepEqual(routingHints, [hint, hint, null, hint, "model=fixture-next;tier=priority"]);
  assert.deepEqual(notifications, [
    `Codex Fast transport (fixture): http: ${hint}`,
    `Codex Fast transport (fixture): http: ${hint}`,
    "Codex Fast transport (fixture-next): http: model=fixture-next;tier=priority",
  ]);

  // Cross the deadline during a WebSocket response. The next turn must use a new handshake and preserve user headers.
  session.agent.transport = "websocket";
  await session.setModel(fastModel);
  await prompt();
  assert.equal(globalThis.fetch, originalFetch, "expiry restores the original transport");
  assert.equal(globalThis.WebSocket, socketConstructor);
  assert.equal(sockets[0]?.readyState, 3, "the hinted socket is retired after its response");
  await prompt();
  assert.deepEqual(socketTiers, ["priority", undefined]);
  assert.deepEqual(socketHints, [hint, "model=stale;tier=default"]);
  assert.deepEqual(await samples(), [sample("default"), sample(null), sample("priority", nextModel.id)]);
  assert.equal(notifications.length, 3);
});

test("loading at or after the cutoff registers no handlers", (t) => {
  const now = t.mock.method(Date, "now", () => cutoff);
  const on = t.mock.fn();
  const pi = /** @type {import('@earendil-works/pi-coding-agent').ExtensionAPI} */ (/** @type {unknown} */ ({ on }));
  codexFast(pi);
  now.mock.mockImplementation(() => cutoff + 1);
  codexFast(pi);
  assert.equal(on.mock.callCount(), 0);
});

test("expiry restores both transports even while the session is idle", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: cutoff - 10 });
  const previousTrace = process.env.PI_CODEX_FAST_TRACE;
  process.env.PI_CODEX_FAST_TRACE = "1";
  const originalFetch = globalThis.fetch;
  const originalSocket = globalThis.WebSocket;
  /** @type {Map<string, () => void>} */
  const handlers = new Map();
  const pi = /** @type {import('@earendil-works/pi-coding-agent').ExtensionAPI} */ (
    /** @type {unknown} */ ({
      /** @param {string} event @param {() => void} handler */
      on(event, handler) {
        handlers.set(event, handler);
      },
    })
  );
  try {
    codexFast(pi);
    const start = /** @type {((event: object, ctx: object) => void) | undefined} */ (handlers.get("session_start"));
    assert.ok(start);
    start({}, {});
    t.mock.timers.tick(9);
    assert.notEqual(globalThis.fetch, originalFetch);
    assert.notEqual(globalThis.WebSocket, originalSocket);
    t.mock.timers.tick(1);
    assert.equal(globalThis.fetch, originalFetch);
    assert.equal(globalThis.WebSocket, originalSocket);
  } finally {
    handlers.get("session_shutdown")?.();
    if (previousTrace === undefined) delete process.env.PI_CODEX_FAST_TRACE;
    else process.env.PI_CODEX_FAST_TRACE = previousTrace;
  }
});

test("WebSocket handshake trace sees the hint, ignores other endpoints, and restores the constructor", (t) => {
  class FakeSocket {
    /** @param {string} url @param {{headers: Record<string, string>}} options */
    constructor(url, options) {
      this.url = url;
      this.options = options;
    }
  }
  const original = globalThis.WebSocket;
  const fake = /** @type {typeof WebSocket} */ (/** @type {unknown} */ (FakeSocket));
  globalThis.WebSocket = fake;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const header = "x-codex-routing-hint";
  const hint = "model=fixture;tier=priority";
  /** @type {unknown[]} */
  const seen = [];
  const stop = traceCodexTransport(header, (kind, value) => {
    seen.push({ kind, value });
  });
  const options = { headers: { [header]: hint, Authorization: "fixture-not-for-trace" } };
  const url = "wss://chatgpt.com/backend-api/codex/responses";
  const tracedConstructor = globalThis.WebSocket;
  try {
    const socket = Reflect.construct(globalThis.WebSocket, [url, options]);
    assert.ok(socket instanceof FakeSocket);
    assert.equal(socket.options, options, "trace forwards the handshake options unchanged");
    Reflect.construct(globalThis.WebSocket, ["wss://other.invalid/backend-api/codex/responses", options]);
    Reflect.construct(globalThis.WebSocket, [url, { headers: {} }]);
    assert.deepEqual(seen, [
      { kind: "websocket", value: hint },
      { kind: "websocket", value: null },
    ]);
  } finally {
    stop();
  }
  assert.equal(globalThis.WebSocket, fake);
  Reflect.construct(tracedConstructor, [url, options]);
  assert.equal(seen.length, 2, "a retained constructor must stop tracing too");
});
