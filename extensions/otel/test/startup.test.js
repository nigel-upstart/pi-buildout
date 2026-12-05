/**
 * Default-on export at agent startup (pi-buildout#44).
 *
 * Drives the extension through its pi event handlers against in-process OTLP
 * receivers, covering: export from the first turn with no command, recovery
 * from an endpoint that is down at startup, a dead endpoint staying quiet (no
 * user-visible output, no replayed diagnostics, no added latency), bounded
 * shutdown against a hung endpoint, the enabled=false / PI_OTEL_DISABLED
 * opt-outs, metrics-only and logs-only configurations, and `/otel stop` /
 * resume as a runtime state transition.
 */

// Shorten SDK timers so the suite runs in seconds. Set before any SDK exists.
process.env.OTEL_BSP_SCHEDULE_DELAY = "100";
process.env.OTEL_EXPORTER_OTLP_TIMEOUT = "800";
for (const name of [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "PI_OTEL_DISABLED",
  "PI_OTEL_METRICS",
  "PI_OTEL_LOGS",
]) {
  delete process.env[name];
}

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttp2Server } from "node:http2";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { promisify } from "node:util";

// Isolate from any real ~/.pi/agent/settings.json on the machine running tests.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-otel-agent-"));

const { default: extension } = await import("../dist/index.js");
const { resolveConfig } = await import("../dist/config.js");
const { getExportHealth } = await import("../dist/otel/health.js");
const { SHUTDOWN_TIMEOUT_MS, shutdownSdk } = await import("../dist/otel/sdk.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const s = createNetServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/** OTLP/HTTP receiver recording each request's path and body. */
async function startReceiver(port = 0) {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ url: req.url, body: Buffer.concat(chunks) });
      res.writeHead(200, { "content-type": req.headers["content-type"] ?? "" });
      res.end(req.headers["content-type"]?.includes("json") ? "{}" : "");
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return {
    received,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    paths: () => new Set(received.map((r) => r.url)),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

function writeSettings(otel) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-otel-startup-"));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ otel }));
  return cwd;
}

/** A fresh extension instance with a recording fake pi. */
function boot(cwd, factory = extension) {
  const handlers = new Map();
  const channels = new Map();
  const commands = new Map();
  const notices = [];
  const session = { file: "/tmp/sessions/sess-startup.jsonl" };
  const pi = {
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, spec) => commands.set(name, spec),
    events: {
      on: (channel, handler) => {
        channels.set(channel, [...(channels.get(channel) ?? []), handler]);
      },
      emit: (channel, payload) => {
        for (const handler of channels.get(channel) ?? []) handler(payload);
      },
    },
  };
  factory(pi);
  const ctx = {
    cwd,
    ui: { notify: (msg, level) => notices.push({ msg, level }) },
    sessionManager: { getSessionFile: () => session.file },
  };
  return {
    notices,
    session,
    broadcast: pi.events.emit,
    onStatus: (handler) => pi.events.on("pi-otel:status", handler),
    fire: async (event, payload = {}) => {
      const handler = handlers.get(event);
      assert.ok(handler, `no handler registered for ${event}`);
      await handler(payload, ctx);
    },
    /** Emit on the bus and wait for every (possibly async) handler. */
    emit: async (channel, payload = {}) => {
      await Promise.all(
        (channels.get(channel) ?? []).map((handler) => handler(payload)),
      );
    },
    command: (name, args) => commands.get(name).handler(args, ctx),
  };
}

async function runTurn(app, prompt = "hello") {
  await app.fire("before_agent_start", { prompt });
  await app.fire("turn_start", { turnIndex: 0 });
  await app.fire("before_provider_request", { payload: { model: "claude-sonnet-4" } });
  await app.fire("message_end", {
    message: {
      role: "assistant",
      model: "claude-sonnet-4",
      stopReason: "stop",
      usage: { input: 10, output: 20 },
    },
  });
  await app.fire("turn_end");
  await app.fire("agent_end");
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) return false;
    await sleep(25);
  }
  return true;
}

const closers = [];
afterEach(async () => {
  await shutdownSdk();
  while (closers.length) await closers.pop()();
});

test("the default signal set is all three signals, enabled", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-otel-defaults-"));
  const cfg = resolveConfig(cwd);
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.signals, { traces: true, metrics: true, logs: true });
});

test("a fresh process exports its first turn without any /otel command", async () => {
  const rx = await startReceiver();
  closers.push(rx.close);
  const app = boot(writeSettings({ endpoint: rx.endpoint, protocol: "http/protobuf" }));

  await app.fire("session_start");
  assert.equal(getExportHealth().state, "active");
  await runTurn(app);
  await app.fire("session_shutdown");

  assert.deepEqual(
    [...rx.paths()].sort(),
    ["/v1/logs", "/v1/metrics", "/v1/traces"],
    "all three default signals reach the collector",
  );
  assert.ok(
    !app.notices.some((n) => /not reachable/.test(n.msg)),
    "no manual-recovery prompt is shown",
  );
});

test("an endpoint down at startup and up shortly after recovers with no command", async () => {
  const port = await freePort();
  const app = boot(
    writeSettings({ endpoint: `http://127.0.0.1:${port}`, protocol: "http/protobuf" }),
  );

  const t0 = performance.now();
  await app.fire("session_start");
  const startupMs = performance.now() - t0;
  assert.ok(startupMs < 100, `session_start must not wait on the network (${startupMs}ms)`);
  assert.equal(getExportHealth().state, "active");

  const rx = await startReceiver(port);
  closers.push(rx.close);
  await runTurn(app);
  await app.fire("session_shutdown");

  assert.ok(rx.paths().has("/v1/traces"), "the turn's spans are exported");
  assert.equal(app.notices.filter((n) => n.level === "error").length, 0);
});

test("an endpoint dead for the session is quiet and replays nothing when it returns", async () => {
  const port = await freePort();
  const app = boot(
    writeSettings({
      endpoint: `http://127.0.0.1:${port}`,
      // JSON so the replayed log scope names can be inspected.
      protocol: "http/json",
      logLevel: "debug",
    }),
  );

  const writes = [];
  const realWrite = process.stderr.write;
  const realError = console.error;
  process.stderr.write = (chunk, ...rest) => {
    writes.push(String(chunk));
    return realWrite.call(process.stderr, chunk, ...rest);
  };
  console.error = (...args) => writes.push(args.join(" "));
  try {
    await app.fire("session_start");
    const t0 = performance.now();
    await runTurn(app);
    const turnMs = performance.now() - t0;
    assert.ok(turnMs < 100, `the hot path must not wait on export (${turnMs}ms)`);

    // Wait until the dead endpoint has actually failed span and log exports,
    // so every diagnostic produced so far had the chance to be queued.
    assert.ok(
      await waitFor(() => {
        const { traces, logs } = getExportHealth().signals;
        return traces.failures > 0 && logs.failures > 0;
      }),
      "span and log exports must have been attempted and failed",
    );
    await sleep(300);
  } finally {
    process.stderr.write = realWrite;
    console.error = realError;
  }

  assert.deepEqual(writes, [], "no error output reaches the terminal");
  assert.deepEqual(
    app.notices.map((n) => n.level),
    ["info"],
    "only the wiring notice is shown",
  );

  // The endpoint comes back. A fresh record proves the log pipeline is live.
  const rx = await startReceiver(port);
  closers.push(rx.close);
  await app.emit("pi-otel:log", { eventName: "test.after-recovery", body: "x" });
  await app.fire("session_shutdown");

  const scopes = [];
  for (const r of rx.received.filter((r) => r.url === "/v1/logs")) {
    for (const rl of JSON.parse(r.body.toString()).resourceLogs ?? []) {
      for (const sl of rl.scopeLogs ?? []) {
        for (const _ of sl.logRecords ?? []) scopes.push(sl.scope?.name);
      }
    }
  }
  assert.ok(scopes.includes("pi-otel"), "post-recovery records are exported");
  assert.equal(
    scopes.filter((s) => s === "@opentelemetry/diag").length,
    0,
    "no buffered export-failure diagnostics are replayed",
  );
});

test("shutdown against an endpoint that never answers is bounded", async () => {
  const sockets = new Set();
  const hung = createNetServer((s) => sockets.add(s));
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  closers.push(
    () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        hung.close(r);
      }),
  );
  process.env.OTEL_EXPORTER_OTLP_TIMEOUT = "30000";
  try {
    const app = boot(
      writeSettings({
        endpoint: `http://127.0.0.1:${hung.address().port}`,
        protocol: "http/protobuf",
      }),
    );
    await app.fire("session_start");
    await runTurn(app);
    const t0 = performance.now();
    await app.fire("session_shutdown");
    const ms = performance.now() - t0;
    assert.ok(ms < SHUTDOWN_TIMEOUT_MS + 500, `shutdown took ${ms}ms`);
    assert.equal(getExportHealth().state, "inactive");
  } finally {
    process.env.OTEL_EXPORTER_OTLP_TIMEOUT = "800";
  }
});

for (const [label, protocol] of [
  ["a hung HTTP collector", "http/protobuf"],
  ["an HTTP collector asking for a delayed retry", "http/json"],
  ["a hung gRPC collector", "grpc"],
]) {
  test(`the process exits naturally after shutdown against ${label}`, async () => {
    const sockets = new Set();
    const paths = new Set();
    const server = (protocol === "grpc" ? createHttp2Server : createServer)((req, res) => {
      paths.add(req.url);
      req.resume();
      if (protocol === "http/json") {
        req.on("end", () => {
          res.writeHead(503, { "retry-after": "10" });
          res.end();
        });
      }
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    }));

    const cwd = writeSettings({
      endpoint: `http://127.0.0.1:${server.address().port}`,
      protocol,
      logLevel: "debug",
    });
    const script = `
      import { resolveConfig } from ${JSON.stringify(new URL("../dist/config.js", import.meta.url).href)};
      import { initSdk, shutdownSdk } from ${JSON.stringify(new URL("../dist/otel/sdk.js", import.meta.url).href)};
      import { emitLifecycleLog } from ${JSON.stringify(new URL("../dist/otel/logs.js", import.meta.url).href)};
      import { getDurationHistogram } from ${JSON.stringify(new URL("../dist/otel/metrics.js", import.meta.url).href)};
      const runtime = initSdk(resolveConfig(process.argv[1]));
      runtime.tracer.startSpan("shutdown-test").end();
      emitLifecycleLog("shutdown-test", 9, "shutdown test", {});
      getDurationHistogram().record(1);
      const start = performance.now();
      process.on("exit", () => console.log(performance.now() - start));
      await shutdownSdk();
    `;
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", script, cwd],
      {
        env: { ...process.env, NODE_USE_ENV_PROXY: "0", OTEL_EXPORTER_OTLP_TIMEOUT: "30000" },
        timeout: 6000,
      },
    );
    assert.equal(stderr, "", "export errors stay off stderr");
    assert.equal(paths.size, 3, "all three exporters tried to deliver before shutdown");
    const exitMs = Number.parseFloat(stdout);
    assert.ok(exitMs < SHUTDOWN_TIMEOUT_MS + 500, `natural exit took ${exitMs}ms`);
  });
}

test("a fresh extension load keeps /otel stop in effect until resumed", async () => {
  const rx = await startReceiver();
  closers.push(rx.close);
  const cwd = writeSettings({ endpoint: rx.endpoint, protocol: "http/protobuf" });
  const app = boot(cwd);
  await app.fire("session_start");
  await app.emit("pi-otel:dashboard-stopped");
  await app.fire("session_shutdown");

  // Pi reloads its extension modules with a fresh loader and calls the factory again.
  const { default: reloadedFactory } = await import("../dist/index.js?reload");
  const reloaded = boot(cwd, reloadedFactory);
  await reloaded.fire("session_start");
  assert.equal(getExportHealth().state, "stopped");
  const requestsAtStop = rx.received.length;
  await runTurn(reloaded);
  await sleep(200);
  assert.equal(rx.received.length, requestsAtStop);

  await reloaded.emit("pi-otel:resume");
  await runTurn(reloaded);
  await reloaded.fire("session_shutdown");
  assert.ok(rx.paths().has("/v1/traces"), "the reloaded extension can resume export");
});

for (const event of ["pi-otel:resume", "pi-otel:dashboard-ready"]) {
  for (const ending of ["stop", "session_shutdown"]) {
    test(`${ending} supersedes an in-flight ${event}`, async () => {
      const rx = await startReceiver();
      closers.push(rx.close);
      const app = boot(writeSettings({ endpoint: rx.endpoint, protocol: "http/protobuf" }));
      const ready = [];
      await app.fire("session_start");
      await app.emit("pi-otel:dashboard-stopped");

      app.onStatus((status) => {
        if (status.state === "ready") ready.push(status);
      });
      app.broadcast(event, { endpoint: rx.endpoint, protocol: "http/protobuf" });
      if (ending === "stop") {
        await app.emit("pi-otel:dashboard-stopped");
        assert.equal(getExportHealth().state, "stopped");
      } else {
        await app.fire("session_shutdown");
        assert.equal(getExportHealth().state, "inactive");
      }
      assert.deepEqual(ready, [], "a superseded event must never publish ready");

      // Restore automatic export in this process for the next scenario.
      await app.fire("session_start");
      await app.emit("pi-otel:resume");
      assert.equal(getExportHealth().state, "active", "a fresh resume still works");
      await app.fire("session_shutdown");
    });
  }
}

for (const [label, settings, env] of [
  ["otel.enabled=false", { enabled: false }, {}],
  ["PI_OTEL_DISABLED=1", {}, { PI_OTEL_DISABLED: "1" }],
]) {
  test(`${label} produces zero export, and runtime commands cannot override it`, async () => {
    const rx = await startReceiver();
    closers.push(rx.close);
    Object.assign(process.env, env);
    try {
      const app = boot(
        writeSettings({ ...settings, endpoint: rx.endpoint, protocol: "http/protobuf" }),
      );
      await app.fire("session_start");
      await runTurn(app);
      // The paths /otel start and /otel connect take must not re-enable export.
      await app.emit("pi-otel:resume");
      await app.emit("pi-otel:dashboard-ready", {
        endpoint: rx.endpoint,
        protocol: "http/protobuf",
      });
      await runTurn(app);
      await app.fire("session_shutdown");
      await sleep(200);
      assert.equal(rx.received.length, 0);
      assert.equal(getExportHealth().state, "inactive");
    } finally {
      for (const name of Object.keys(env)) delete process.env[name];
    }
  });
}

for (const [label, signals, expected] of [
  ["metrics-only", { traces: false, metrics: true, logs: false }, ["/v1/metrics"]],
  ["logs-only", { traces: false, metrics: false, logs: true }, ["/v1/logs"]],
]) {
  test(`a ${label} configuration exports only its signal`, async () => {
    const rx = await startReceiver();
    closers.push(rx.close);
    const app = boot(
      writeSettings({ endpoint: rx.endpoint, protocol: "http/protobuf", signals }),
    );
    await app.fire("session_start");
    await runTurn(app);
    await app.fire("session_shutdown");
    assert.deepEqual([...rx.paths()].sort(), expected);
  });
}

test("/otel stop disables export at runtime, /otel start resumes it, status reports it", async () => {
  const rx = await startReceiver();
  closers.push(rx.close);
  // JSON so the resumed session's span attributes can be inspected.
  const app = boot(writeSettings({ endpoint: rx.endpoint, protocol: "http/json" }));
  const tracesAt = () => rx.received.filter((r) => r.url === "/v1/traces");

  await app.fire("session_start");
  await runTurn(app, "before stop");

  await app.emit("pi-otel:dashboard-stopped");
  assert.equal(getExportHealth().state, "stopped");
  const tracesAtStop = tracesAt().length;
  assert.ok(tracesAtStop > 0, "stopping flushes what was already recorded");

  await runTurn(app, "while stopped");
  // A session transition keeps the runtime stop in force.
  await app.fire("session_shutdown");
  app.session.file = "/tmp/sessions/sess-after-clear.jsonl";
  await app.fire("session_start");
  assert.equal(getExportHealth().state, "stopped");
  await runTurn(app, "after transition");
  await sleep(300);
  assert.equal(tracesAt().length, tracesAtStop, "nothing is exported while stopped");

  app.notices.length = 0;
  await app.command("otel", "status");
  assert.match(app.notices.at(-1).msg, /^Export:\s+stopped/m);

  // /otel start with no dashboard falls back to resuming the configured endpoint.
  await app.emit("pi-otel:resume");
  assert.equal(getExportHealth().state, "active");
  app.notices.length = 0;
  await app.command("otel", "status");
  assert.match(app.notices.at(-1).msg, /^Export:\s+active/m);

  await runTurn(app, "after resume");
  await app.fire("session_shutdown");
  const resumed = tracesAt().slice(tracesAtStop);
  assert.ok(resumed.length > 0, "export resumes after /otel start");

  // The resumed session is labelled with the session that started while
  // export was stopped, not the one before `/otel stop`.
  const sessionIds = new Set();
  for (const r of resumed) {
    for (const rs of JSON.parse(r.body.toString()).resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) {
        for (const span of ss.spans ?? []) {
          const attr = span.attributes?.find((a) => a.key === "pi.session.id");
          if (attr) sessionIds.add(attr.value.stringValue);
        }
      }
    }
  }
  assert.deepEqual([...sessionIds], ["sess-after-clear"]);
});
