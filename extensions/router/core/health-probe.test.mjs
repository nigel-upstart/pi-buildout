import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { claimHealthProbe, halfOpenCircuits, recordCircuitFailure, tripCircuit } from "./circuit-breaker.ts";
import {
  ADAPTER_TIMEOUT_SEMANTICS,
  adapterTimeoutSemantics,
  buildHealthProbeContext,
  classifyHealthProbeOutcome,
  DEFAULT_HEALTH_PROBE_CONFIG,
  HEALTH_PROBE_PROMPT,
  healthProbeRequestOptions,
  selectHealthProbeTargets,
} from "./health-probe.ts";

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE = 60_000;

describe("synthetic probe request", () => {
  it("contains only the constant probe text: no system prompt, tools, or caller content", () => {
    const context = buildHealthProbeContext(T0);
    assert.deepEqual(context, {
      messages: [{ role: "user", content: [{ type: "text", text: HEALTH_PROBE_PROMPT }], timestamp: T0 }],
    });
    assert.equal(buildHealthProbeContext.length, 1, "the builder accepts nothing but a timestamp");
  });

  it("uses the router deadline as the adapter timeout, disables retries, and requests no remote state", () => {
    const signal = new AbortController().signal;
    const options = healthProbeRequestOptions(signal);
    assert.deepEqual(options, {
      signal,
      timeoutMs: DEFAULT_HEALTH_PROBE_CONFIG.deadlineMs,
      websocketConnectTimeoutMs: DEFAULT_HEALTH_PROBE_CONFIG.deadlineMs,
      maxRetries: 0,
      maxTokens: DEFAULT_HEALTH_PROBE_CONFIG.maxTokens,
      cacheRetention: "none",
      disableContinuation: true,
    });
    for (const field of ["sessionId", "metadata", "systemPrompt", "tools", "reasoning"]) {
      assert.equal(field in options, false, `${field} must not be set on a probe`);
    }
    assert.ok(DEFAULT_HEALTH_PROBE_CONFIG.leaseMs > DEFAULT_HEALTH_PROBE_CONFIG.deadlineMs);
  });
});

describe("adapter timeout semantics", () => {
  it("covers every streaming adapter shipped by the pinned pi-ai and claims no remote cancellation", () => {
    const apiDir = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/compat"))), "api");
    // Each adapter ships a `.lazy.js` loader, so an upgrade that adds a streaming adapter fails here
    // until its timeout semantics are reviewed. Classifier and image APIs never serve chat probes.
    const nonStreaming = new Set([
      "cloudflare-workers-ai-system-one",
      "llama-cpp-classify",
      "openai-decisions",
      "openrouter-chat-images",
      "openrouter-images",
      "pi-decision",
      "pi-image",
      "typesafe-system-one",
    ]);
    const shipped = readdirSync(apiDir)
      .filter((file) => file.endsWith(".lazy.js"))
      .map((file) => file.slice(0, -".lazy.js".length))
      .filter((api) => !nonStreaming.has(api))
      .sort();
    assert.deepEqual(Object.keys(ADAPTER_TIMEOUT_SEMANTICS).sort(), shipped);
    for (const semantics of Object.values(ADAPTER_TIMEOUT_SEMANTICS)) {
      assert.equal(semantics.remoteCancellation, "none");
    }
  });

  it("assumes an unreviewed adapter ignores timeoutMs and retries internally", () => {
    assert.deepEqual(adapterTimeoutSemantics("future-api"), {
      timeoutMs: "none",
      residualRetries: "sdk_internal",
      remoteCancellation: "none",
    });
    assert.equal(adapterTimeoutSemantics("anthropic-messages").timeoutMs, "per_attempt");
  });
});

describe("probe outcome classification", () => {
  const base = { deadlineExpired: false, cancelled: false };

  it("treats any answered request as healthy without inspecting the answer", () => {
    for (const stopReason of ["stop", "length", "toolUse"]) {
      assert.deepEqual(classifyHealthProbeOutcome({ ...base, stopReason }), {
        kind: "healthy",
        remoteState: "answered",
      });
    }
  });

  it("counts the router deadline as a timeout whose remote state is unknown", () => {
    assert.deepEqual(classifyHealthProbeOutcome({ ...base, stopReason: "aborted", deadlineExpired: true }), {
      kind: "unhealthy",
      signal: "timeout",
      remoteState: "unknown",
    });
  });

  it("never claims remote cancellation and records no evidence for a caller cancellation", () => {
    for (const input of [
      { ...base, cancelled: true },
      { ...base, stopReason: "aborted" },
      { ...base, cancelled: true, errorMessage: "503 Service Unavailable" },
    ]) {
      assert.deepEqual(classifyHealthProbeOutcome(input), {
        kind: "inconclusive",
        reason: "cancelled",
        remoteState: "unknown",
      });
    }
  });

  it("maps availability failures with the live breaker classifier", () => {
    assert.deepEqual(classifyHealthProbeOutcome({ ...base, stopReason: "error", status: 503 }), {
      kind: "unhealthy",
      signal: "server_error",
      remoteState: "answered",
    });
    assert.deepEqual(classifyHealthProbeOutcome({ ...base, errorMessage: "fetch failed: ECONNRESET" }), {
      kind: "unhealthy",
      signal: "transport",
      remoteState: "unknown",
    });
    assert.deepEqual(classifyHealthProbeOutcome({ ...base, stopReason: "error", status: 401 }), {
      kind: "unhealthy",
      signal: "auth",
      remoteState: "answered",
    });
    // A request problem says nothing about availability.
    assert.deepEqual(classifyHealthProbeOutcome({ ...base, stopReason: "error", status: 400 }), {
      kind: "inconclusive",
      reason: "no_signal",
      remoteState: "answered",
    });
  });
});

describe("probe target selection", () => {
  const scoped = [
    { provider: "openai-codex", modelId: "gpt-6-sol" },
    { provider: "openai-codex", modelId: "gpt-6-luna" },
    { provider: "anthropic", modelId: "claude-opus-5-5" },
  ];

  it("probes only scoped half-open circuits, one per provider, within the sweep budget", () => {
    let store = new Map();
    store = tripCircuit(store, { provider: "openai-codex", modelId: "gpt-6-sol" }, T0 - 2 * MINUTE, MINUTE).store;
    store = tripCircuit(store, { provider: "openai-codex", modelId: "gpt-6-luna" }, T0 - 2 * MINUTE, MINUTE).store;
    store = tripCircuit(store, { provider: "anthropic", modelId: "claude-opus-5-5" }, T0 - MINUTE, MINUTE).store;
    store = tripCircuit(store, { provider: "unscoped", modelId: "model" }, T0 - 3 * MINUTE, MINUTE).store;
    const halfOpen = halfOpenCircuits(store, T0);
    assert.deepEqual(selectHealthProbeTargets(halfOpen, scoped, store, T0, 1), [
      { provider: "openai-codex", modelId: "gpt-6-luna", scope: "endpoint" },
    ]);
    assert.deepEqual(
      selectHealthProbeTargets(halfOpen, scoped, store, T0, 10).map(
        ({ provider, modelId }) => `${provider}/${modelId}`,
      ),
      ["openai-codex/gpt-6-luna", "anthropic/claude-opus-5-5"],
    );
    assert.deepEqual(selectHealthProbeTargets(halfOpen, scoped, store, T0, 0), []);
  });

  it("skips a circuit whose lease another process holds", () => {
    let store = tripCircuit(
      new Map(),
      { provider: "anthropic", modelId: "claude-opus-5-5" },
      T0 - MINUTE,
      MINUTE,
    ).store;
    store = claimHealthProbe(store, { provider: "anthropic", modelId: "claude-opus-5-5" }, T0, 30_000, {
      modelId: "claude-opus-5-5",
      leaseId: "anthropic-probe",
    }).store;
    assert.deepEqual(selectHealthProbeTargets(halfOpenCircuits(store, T0), scoped, store, T0 + 1, 1), []);
  });

  it("skips provider and endpoint targets with overlapping leases without spending the sweep budget", () => {
    const [endpoint, sibling, unrelated] = scoped;
    const provider = { provider: endpoint.provider };
    for (const [first, second] of [
      [endpoint, provider],
      [provider, sibling],
    ]) {
      const open = tripCircuit(new Map(), first, T0 - MINUTE, MINUTE).store;
      const leased = claimHealthProbe(open, first, T0, 30_000, { modelId: endpoint.modelId, leaseId: "first" }).store;
      const tripped = tripCircuit(leased, second, T0 + 1, 1).store;
      const store = tripCircuit(tripped, unrelated, T0 + 2, 1).store;
      const targetsAt = (now) => selectHealthProbeTargets(halfOpenCircuits(store, now), scoped, store, now, 1);
      assert.deepEqual(targetsAt(T0 + 3), [{ ...unrelated, scope: "endpoint" }]);
      assert.equal(targetsAt(T0 + 30_000)[0].provider, endpoint.provider);
    }
  });

  it("waits for provider cooldowns before probing half-open endpoints", () => {
    const endpoint = scoped[0];
    for (const [signal, cooldown] of [
      ["auth", 5 * MINUTE],
      ["quota", 15 * MINUTE],
    ]) {
      let store = tripCircuit(new Map(), endpoint, T0, MINUTE).store;
      for (let count = 0; count < 2; count++) {
        store = recordCircuitFailure(store, { ...endpoint, signal, now: T0 }).store;
      }
      const targetsAt = (now) => selectHealthProbeTargets(halfOpenCircuits(store, now), scoped, store, now, 1);
      assert.deepEqual(targetsAt(T0 + cooldown - 1), [], signal);
      assert.deepEqual(targetsAt(T0 + cooldown), [{ ...endpoint, scope: "endpoint" }], signal);
    }
  });

  it("probes a provider circuit on a scoped endpoint whose own circuit is not open", () => {
    let store = tripCircuit(new Map(), { provider: "openai-codex" }, T0 - MINUTE, MINUTE).store;
    store = tripCircuit(store, { provider: "openai-codex", modelId: "gpt-6-sol" }, T0, 10 * MINUTE).store;
    assert.deepEqual(selectHealthProbeTargets(halfOpenCircuits(store, T0), scoped, store, T0, 1), [
      { provider: "openai-codex", modelId: "gpt-6-luna", scope: "provider" },
    ]);
  });
});
