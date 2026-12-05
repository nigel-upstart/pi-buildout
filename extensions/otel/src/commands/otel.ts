/**
 * Modified from upstream pi-otel 0.3.0: status probes the configured endpoint
 * and reports resolved signal enablement, the live export state, and actual
 * exporter delivery health; stop disables export at runtime and start resumes
 * it even when no local dashboard comes up.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { join as joinPath } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveConfig } from "../config.js";
import {
  describeSignalHealth,
  type ExportState,
  getExportHealth,
} from "../otel/health.js";
import { probeTcp } from "../otel/sdk.js";

const OTEL_DIR = joinPath(homedir(), ".pi", "agent", "otel");
const PID_FILE = joinPath(OTEL_DIR, "aspire.pid");
const LOG_FILE = joinPath(OTEL_DIR, "aspire.log");
const META_FILE = joinPath(OTEL_DIR, "aspire.meta.json");
const CONN_FILE = joinPath(OTEL_DIR, "aspire.conn.json");

const OTLP_GRPC_PORT = 4317;
const OTLP_HTTP_PORT = 4318;
const UI_PORT = 18888;
const UI_URL = `http://localhost:${UI_PORT}`;
const DOCKER_CONTAINER = "pi-otel-aspire";

const SUBCOMMANDS = ["start", "stop", "connect", "status"] as const;
type Sub = (typeof SUBCOMMANDS)[number];

const PROTOCOLS = ["grpc", "http/protobuf", "http/json"] as const;
type Protocol = (typeof PROTOCOLS)[number];
const DEFAULT_CONNECT_ENDPOINT = `http://localhost:${4317}`;
const DEFAULT_CONNECT_PROTOCOL: Protocol = "grpc";

type Driver = "aspire" | "docker" | "podman";
type Meta = { driver: Driver; pid: number; startedAt: string };
type Conn = { endpoint: string; protocol: Protocol };

function ensureDir(): void {
  mkdirSync(OTEL_DIR, { recursive: true });
}

function isWindows(): boolean {
  return platform() === "win32";
}

function hasExe(cmd: string): boolean {
  const which = isWindows() ? "where" : "which";
  const r = spawnSync(which, [cmd], { stdio: "ignore" });
  return r.status === 0;
}

function detectDriver(): Driver | null {
  if (hasExe("aspire")) return "aspire";
  if (hasExe("docker")) {
    // verify daemon reachable
    const r = spawnSync("docker", ["info"], { stdio: "ignore" });
    if (r.status === 0) return "docker";
  }
  if (hasExe("podman")) {
    const r = spawnSync("podman", ["info"], { stdio: "ignore" });
    if (r.status === 0) return "podman";
  }
  return null;
}

const probePort = (p: number, timeoutMs = 300) =>
  probeTcp("127.0.0.1", p, timeoutMs);

/**
 * A configured collector is frequently remote, so its probe needs both the real
 * host (not loopback) and a WAN-tolerant timeout.
 */
const REMOTE_PROBE_TIMEOUT_MS = 1500;

/**
 * Reachability of an arbitrary configured endpoint. Unparseable endpoints are
 * reported unreachable rather than probed at a guessed address.
 */
export async function endpointReachable(
  endpoint: string,
  probe: (host: string, port: number, timeoutMs: number) => Promise<boolean> = probeTcp,
): Promise<boolean> {
  const parsed = parseEndpoint(endpoint);
  if (!parsed) return false;
  return probe(parsed.host, parsed.port, REMOTE_PROBE_TIMEOUT_MS);
}

async function waitForPort(p: number, totalMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < totalMs) {
    if (await probePort(p)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function readMeta(): Meta | null {
  try {
    return JSON.parse(readFileSync(META_FILE, "utf8")) as Meta;
  } catch {
    return null;
  }
}

function writeMeta(m: Meta): void {
  writeFileSync(META_FILE, JSON.stringify(m, null, 2));
  writeFileSync(PID_FILE, String(m.pid));
}

function clearMeta(): void {
  for (const f of [PID_FILE, META_FILE]) {
    try {
      rmSync(f, { force: true });
    } catch {}
  }
}

function readConn(): Conn | null {
  try {
    return JSON.parse(readFileSync(CONN_FILE, "utf8")) as Conn;
  } catch {
    return null;
  }
}

function writeConn(c: Conn): void {
  writeFileSync(CONN_FILE, JSON.stringify(c, null, 2));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid: number): void {
  if (isWindows()) {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
      stdio: "ignore",
    });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

function tailLog(maxBytes = 1500): string {
  try {
    const buf = readFileSync(LOG_FILE, "utf8");
    return buf.length > maxBytes ? buf.slice(-maxBytes) : buf;
  } catch {
    return "(no log)";
  }
}

const ASPIRE_INSTALL_HINT = isWindows()
  ? "Install Aspire CLI:   irm https://aspire.dev/install.ps1 | iex"
  : "Install Aspire CLI:   curl -sSL https://aspire.dev/install.sh | bash";
const DOCKER_INSTALL_HINT =
  "Install Docker Desktop (https://docs.docker.com/desktop/) or Podman (https://podman.io/).";

function noDriverMessage(): string {
  return [
    "Neither `aspire` CLI nor a container runtime (docker/podman) was found.",
    "Install one of:",
    `  - ${ASPIRE_INSTALL_HINT}`,
    `  - ${DOCKER_INSTALL_HINT}`,
  ].join("\n");
}

function spawnAspire(logFd: number): number {
  // Verified against `aspire dashboard run --help` (aspire CLI, May 2026):
  //   --frontend-url, --otlp-grpc-url, --otlp-http-url, --allow-anonymous, --non-interactive
  const args = [
    "dashboard",
    "run",
    "--allow-anonymous",
    "--non-interactive",
    "--frontend-url",
    `http://localhost:${UI_PORT}`,
    "--otlp-grpc-url",
    `http://localhost:${OTLP_GRPC_PORT}`,
    "--otlp-http-url",
    `http://localhost:${OTLP_HTTP_PORT}`,
  ];
  const child = spawn("aspire", args, {
    stdio: ["ignore", logFd, logFd],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  if (!child.pid) throw new Error("failed to spawn aspire");
  return child.pid;
}

function spawnContainer(driver: "docker" | "podman", logFd: number): number {
  // Remove any stale container with the same name (best-effort).
  spawnSync(driver, ["rm", "-f", DOCKER_CONTAINER], { stdio: "ignore" });

  const args = [
    "run",
    "--rm",
    "--name",
    DOCKER_CONTAINER,
    "-p",
    `${UI_PORT}:${UI_PORT}`,
    "-p",
    `${OTLP_GRPC_PORT}:${OTLP_GRPC_PORT}`,
    "-p",
    `${OTLP_HTTP_PORT}:${OTLP_HTTP_PORT}`,
    "-e",
    "ASPIRE_DASHBOARD_UNSECURED_ALLOW_ANONYMOUS=true",
    "mcr.microsoft.com/dotnet/aspire-dashboard:latest",
  ];
  const child = spawn(driver, args, {
    stdio: ["ignore", logFd, logFd],
    detached: true,
    windowsHide: true,
  });
  child.unref();
  if (!child.pid) throw new Error(`failed to spawn ${driver}`);
  return child.pid;
}

async function isRunning(): Promise<boolean> {
  const meta = readMeta();
  if (meta && pidAlive(meta.pid) && (await probePort(OTLP_GRPC_PORT)))
    return true;
  // pidfile stale but port open (manual aspire/docker) → treat as running
  if (await probePort(OTLP_GRPC_PORT)) return true;
  return false;
}

type Notify = (msg: string, level?: "info" | "error") => void;

/** Resolves true when a dashboard is running afterwards, false on any failure. */
async function startCmd(
  notify: Notify,
  forceDriver: Driver | undefined,
): Promise<boolean> {
  ensureDir();

  if (await isRunning()) {
    notify(`Aspire dashboard already running → ${UI_URL}`);
    return true;
  }

  // Pre-check: port conflict from an unrelated process.
  if (await probePort(OTLP_GRPC_PORT)) {
    notify(
      `Port ${OTLP_GRPC_PORT} is in use by another process. Free it or change ports.`,
      "error",
    );
    return false;
  }
  if (await probePort(UI_PORT)) {
    notify(
      `Port ${UI_PORT} is in use by another process. Free it or change ports.`,
      "error",
    );
    return false;
  }

  const driver = forceDriver ?? detectDriver();
  if (!driver) {
    notify(noDriverMessage(), "error");
    return false;
  }

  // Truncate the log so failure tails are scoped to this run.
  writeFileSync(LOG_FILE, "");
  const logFd = openSync(LOG_FILE, "a");

  let pid: number;
  try {
    if (driver === "aspire") {
      pid = spawnAspire(logFd);
    } else {
      pid = spawnContainer(driver, logFd);
    }
  } catch (e: any) {
    notify(`Failed to spawn ${driver}: ${e?.message ?? e}`, "error");
    return false;
  }

  writeMeta({ driver, pid, startedAt: new Date().toISOString() });

  const up = await waitForPort(OTLP_GRPC_PORT, 5000);
  if (!up) {
    // The metadata is deliberately retained: it holds the only PID and driver
    // record, and stopCmd can terminate an `aspire` process solely through it —
    // its no-metadata fallback tries container runtimes only. isRunning() never
    // reports a dashboard from metadata alone (it also requires the port), so
    // keeping it cannot manufacture a running dashboard.
    notify(
      [
        `Aspire dashboard (driver=${driver}) did not become ready on port ${OTLP_GRPC_PORT} within 5s.`,
        "It may still be starting. Run /otel stop to shut it down, or /otel status to re-check.",
        "--- log tail ---",
        tailLog(),
      ].join("\n"),
      "error",
    );
    return false;
  }

  writeConn({
    endpoint: `http://localhost:${OTLP_GRPC_PORT}`,
    protocol: "grpc",
  });
  notify(
    [
      `Aspire dashboard started (driver=${driver}, pid=${pid}).`,
      `UI:        ${UI_URL}`,
      `OTLP gRPC: http://localhost:${OTLP_GRPC_PORT}`,
      `OTLP HTTP: http://localhost:${OTLP_HTTP_PORT}`,
    ].join("\n"),
  );
  return true;
}

/**
 * Payload for `pi-otel:dashboard-ready`, or null when startup failed. Emitting
 * unconditionally would rewire the SDK to a dashboard that never came up and
 * away from the endpoint it was exporting to. On null, `/otel start` emits
 * `pi-otel:resume` instead, which only resumes a runtime-stopped export at the
 * resolved endpoint.
 */
export function dashboardReadyEvent(
  started: boolean,
): { endpoint: string; protocol: Protocol } | null {
  return started
    ? { endpoint: `http://localhost:${OTLP_GRPC_PORT}`, protocol: "grpc" }
    : null;
}

async function stopCmd(notify: Notify): Promise<void> {
  const meta = readMeta();
  const portUp = await probePort(OTLP_GRPC_PORT);

  if (!meta && !portUp) {
    notify("Aspire dashboard is not running (port 4317 closed, no pidfile).");
    return;
  }

  const attempts: string[] = [];

  // 1. Meta-driven stop (fast path when we started it).
  if (meta) {
    if (meta.driver === "docker" || meta.driver === "podman") {
      const r = spawnSync(meta.driver, ["stop", DOCKER_CONTAINER], {
        stdio: "ignore",
      });
      attempts.push(
        `${meta.driver} stop ${DOCKER_CONTAINER} → ${r.status === 0 ? "ok" : "fail"}`,
      );
      if (r.status !== 0 && pidAlive(meta.pid)) {
        killPid(meta.pid);
        attempts.push(`kill pid ${meta.pid}`);
      }
    } else if (pidAlive(meta.pid)) {
      killPid(meta.pid);
      attempts.push(`kill pid ${meta.pid}`);
    }
  }

  // 2. No-meta / fallback: try the well-known container in each available runtime.
  if (!meta || (await probePort(OTLP_GRPC_PORT))) {
    for (const drv of ["docker", "podman"] as const) {
      if (!hasExe(drv)) continue;
      const r = spawnSync(drv, ["stop", DOCKER_CONTAINER], { stdio: "ignore" });
      if (r.status === 0) attempts.push(`${drv} stop ${DOCKER_CONTAINER} → ok`);
    }
  }

  // Give it a moment to release the port.
  for (let i = 0; i < 10; i++) {
    if (!(await probePort(OTLP_GRPC_PORT))) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  const stillUp = await probePort(OTLP_GRPC_PORT);
  clearMeta();

  if (stillUp) {
    notify(
      [
        `Port ${OTLP_GRPC_PORT} is still open after stop attempts.`,
        "Tried: " +
          (attempts.join("; ") || "(nothing — no meta and no known container)"),
        "Find the process manually:",
        isWindows()
          ? `  netstat -ano | findstr :${OTLP_GRPC_PORT}`
          : `  lsof -iTCP:${OTLP_GRPC_PORT} -sTCP:LISTEN`,
      ].join("\n"),
      "error",
    );
    return;
  }

  notify(
    meta
      ? `Aspire dashboard stopped (driver=${meta.driver}).`
      : `Aspire dashboard stopped (${attempts.join("; ") || "port closed on its own"}).`,
  );
}

function splitArgs(s: string): string[] {
  return s.trim().split(/\s+/).filter(Boolean);
}

function parseEndpoint(
  endpoint: string,
): { host: string; port: number } | null {
  // Accept "host:port", "http(s)://host:port", or "http(s)://host:port/path".
  let raw = endpoint.trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) {
    // Only a scheme-less input gets http:// prepended. Prepending it to an
    // explicit non-HTTP scheme yields "http://ftp://host", which parses as the
    // host "ftp" and would probe an unrelated address.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null;
    raw = `http://${raw}`;
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  // URL.hostname keeps the brackets around an IPv6 literal, and net treats a
  // bracketed value as a hostname to resolve rather than an address.
  const host =
    u.hostname.startsWith("[") && u.hostname.endsWith("]")
      ? u.hostname.slice(1, -1)
      : u.hostname;
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (!host || !Number.isFinite(port)) return null;
  return { host, port };
}

async function statusCmd(
  notify: Notify,
  getCwd: () => string | undefined,
): Promise<void> {
  const cwd = getCwd();
  const baseCfg = cwd ? resolveConfig(cwd) : null;
  const conn = readConn();
  const meta = readMeta();
  const health = getExportHealth();

  // Once the SDK is running, report the endpoint its exporters actually use so
  // delivery health and the Connected line describe the same pipeline. The
  // persisted conn file is shared across processes and can be stale, so it
  // only overrides resolved config before initialization.
  const configuredEndpoint = health.configured
    ? health.endpoint
    : (conn?.endpoint ?? baseCfg?.endpoint);
  const activeEndpoint = configuredEndpoint ?? "(unknown)";
  const activeProtocol = health.configured
    ? (health.protocol ?? "grpc")
    : (conn?.protocol ?? baseCfg?.protocol ?? "grpc");

  // Only probe a real endpoint: the placeholder above is a valid URL hostname,
  // so probing it would spend the timeout on a DNS lookup for "(unknown)".
  const reachable = configuredEndpoint
    ? await endpointReachable(configuredEndpoint)
    : false;

  const lines: string[] = [];
  lines.push(`Extension: ${baseCfg?.enabled ? "enabled" : "disabled"}`);
  lines.push(`Export:    ${describeExportState(health.state, Boolean(baseCfg?.enabled))}`);
  if (baseCfg) {
    lines.push(
      `Signals:   traces=${baseCfg.signals.traces ? "on" : "off"}, metrics=${baseCfg.signals.metrics ? "on" : "off"}, logs=${baseCfg.signals.logs ? "on" : "off"}`,
    );
  }
  lines.push(
    `Connected: ${activeEndpoint} (${activeProtocol}) — ${reachable ? "reachable" : "UNREACHABLE"}`,
  );

  for (const signal of ["traces", "metrics", "logs"] as const) {
    const state = health.signals[signal];
    // Before SDK initialization, derive enabled/disabled from resolved config
    // while making the lack of an accepted export explicit.
    const effective = health.configured
      ? state
      : {
          ...state,
          enabled: Boolean(baseCfg?.enabled && baseCfg.signals[signal]),
        };
    lines.push(
      `Delivery ${signal.padEnd(7)} ${describeSignalHealth(effective)}`,
    );
  }

  if (baseCfg && baseCfg.endpoint !== activeEndpoint) {
    lines.push(`  (config default: ${baseCfg.endpoint})`);
  }

  const uiUp = await probePort(UI_PORT);
  if (uiUp) lines.push(`UI:        ${UI_URL}`);

  if (meta) {
    lines.push(`Driver:    ${meta.driver}`);
    lines.push(`PID:       ${meta.pid}`);
    lines.push(`Started:   ${meta.startedAt}`);
  }

  notify(lines.join("\n"));
}

/** Live export state for `/otel status`, distinct from resolved config. */
export function describeExportState(
  state: ExportState,
  configEnabled: boolean,
): string {
  if (state === "active") return "active";
  if (!configEnabled) return "off (otel.enabled=false or PI_OTEL_DISABLED)";
  if (state === "stopped") return "stopped (/otel stop) — /otel start resumes";
  return "inactive (no session wired yet)";
}

async function connectCmd(
  notify: Notify,
  endpoint: string,
  protocol: Protocol,
  emit: (payload: { endpoint: string; protocol: Protocol }) => void,
): Promise<void> {
  const parsed = parseEndpoint(endpoint);
  if (!parsed) {
    notify(`Could not parse endpoint: ${endpoint}`, "error");
    return;
  }
  const reachable = await probeTcp(parsed.host, parsed.port, 1500);
  if (!reachable) {
    notify(
      `OTLP endpoint ${endpoint} (${parsed.host}:${parsed.port}) is not reachable. Start a collector first, or pass a different endpoint.`,
      "error",
    );
    return;
  }
  writeConn({ endpoint, protocol });
  emit({ endpoint, protocol });
  notify(`pi-otel connected → ${endpoint} (protocol=${protocol}).`);
}

export function registerOtelCommand(
  pi: ExtensionAPI,
  getCwd: () => string | undefined,
): void {
  pi.registerCommand("otel", {
    description:
      "Aspire OTel dashboard launcher: start | stop | status | connect",
    getArgumentCompletions: (prefix) => {
      return SUBCOMMANDS.filter((s) => s.startsWith(prefix)).map((s) => ({
        value: s,
        label: s,
      }));
    },
    handler: async (args, ctx) => {
      const tokens = splitArgs(args);
      const rawSub = tokens[0] || "";
      const sub = (rawSub === "stat" ? "status" : rawSub) as Sub | "";
      const notify: Notify = (m, l = "info") => ctx.ui.notify(m, l);

      if (sub === "start") {
        // optional override: /otel start --driver=docker
        const drvArg = tokens.find((t) => t.startsWith("--driver="));
        const forced = drvArg?.split("=")[1] as Driver | undefined;
        if (forced && !["aspire", "docker", "podman"].includes(forced)) {
          notify(
            `Unknown driver: ${forced}. Use aspire|docker|podman.`,
            "error",
          );
          return;
        }
        const event = dashboardReadyEvent(await startCmd(notify, forced));
        if (event) pi.events.emit("pi-otel:dashboard-ready", event);
        // Without a dashboard, still resume an export `/otel stop` disabled;
        // the extension reports the rewire itself once it completes.
        else pi.events.emit("pi-otel:resume", {});
        return;
      }

      if (sub === "stop") {
        await stopCmd(notify);
        // Also a runtime export disable, whether or not a dashboard was running.
        pi.events.emit("pi-otel:dashboard-stopped", {});
        notify(
          resolveConfig(ctx.cwd).enabled
            ? "pi-otel: export stopped for this pi process — /otel start resumes."
            : "pi-otel: export is disabled by configuration.",
        );
        return;
      }

      if (sub === "status") {
        await statusCmd(notify, getCwd);
        return;
      }

      if (sub === "connect") {
        const positional = tokens.slice(1).filter((t) => !t.startsWith("--"));
        const endpoint = positional[0] ?? DEFAULT_CONNECT_ENDPOINT;
        const protoArg = tokens.find((t) => t.startsWith("--protocol="));
        const protocol = (protoArg?.split("=")[1] ??
          DEFAULT_CONNECT_PROTOCOL) as Protocol;
        if (!(PROTOCOLS as readonly string[]).includes(protocol)) {
          notify(
            `Unknown protocol: ${protocol}. Use ${PROTOCOLS.join("|")}.`,
            "error",
          );
          return;
        }
        await connectCmd(notify, endpoint, protocol, (payload) =>
          pi.events.emit("pi-otel:dashboard-ready", payload),
        );
        return;
      }

      notify(
        [
          "Usage: /otel <command>",
          "",
          "  start [--driver=aspire|docker|podman]   Start the Aspire dashboard and resume export",
          "  stop                                    Stop the Aspire dashboard and stop export",
          "  status                                  Show export state, delivery, and dashboard status",
          "  connect [endpoint] [--protocol=grpc|http/protobuf|http/json]",
          "                                          Re-wire pi-otel to an existing OTLP endpoint",
          "                                          (default: http://localhost:4317, grpc)",
          "",
          `State dir: ${OTEL_DIR}`,
        ].join("\n"),
        sub ? "error" : "info",
      );
    },
  });
}
