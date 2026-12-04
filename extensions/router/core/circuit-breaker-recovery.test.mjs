import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  circuitVerdict,
  claimHealthProbe,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  halfOpenCircuits,
  inspectCircuits,
  parseCircuitStore,
  recordCircuitFailure,
  recordCircuitSuccess,
  resetCircuits,
  serializeCircuitStore,
  tripCircuit,
} from "./circuit-breaker.ts";

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE = 60_000;
const endpoint = { provider: "openai-codex", modelId: "gpt-6-sol" };
const PROBE = { mode: "probe", graceMs: 2 * MINUTE };
const probe = { modelId: endpoint.modelId, leaseId: "first-probe" };

/** An endpoint circuit opened at T0 with a one-minute cooldown. */
function openedEndpoint() {
  let store = new Map();
  for (let index = 0; index < DEFAULT_CIRCUIT_BREAKER_CONFIG.endpointFailureThreshold; index++) {
    store = recordCircuitFailure(store, { ...endpoint, signal: "server_error", now: T0 - 2 + index }).store;
  }
  assert.equal(circuitVerdict(store, endpoint.provider, endpoint.modelId, T0).usable, false);
  return store;
}

describe("probe-gated half-open admission", () => {
  it("holds a half-open circuit for a probe, then admits passively once the grace window ends", () => {
    const store = openedEndpoint();
    const expiry = T0 + MINUTE;
    // Passive admission (the #53 behavior) admits the trial as soon as the cooldown ends.
    assert.deepEqual(circuitVerdict(store, endpoint.provider, endpoint.modelId, expiry), {
      usable: true,
      state: "half_open",
    });
    assert.deepEqual(circuitVerdict(store, endpoint.provider, endpoint.modelId, expiry, PROBE), {
      usable: false,
      reason: "endpoint circuit half-open awaiting health probe",
    });
    // A still-open circuit keeps its open reason under probe admission.
    assert.match(
      circuitVerdict(store, endpoint.provider, endpoint.modelId, expiry - 1, PROBE).reason,
      /^endpoint circuit open until/,
    );
    // No probe could run within the grace window: selection falls back to the passive trial.
    assert.deepEqual(circuitVerdict(store, endpoint.provider, endpoint.modelId, expiry + PROBE.graceMs, PROBE), {
      usable: true,
      state: "half_open",
    });
  });

  it("re-admits only after a probe success closes the circuit and its provider", () => {
    const store = openedEndpoint();
    const now = T0 + MINUTE + 1_000;
    const claim = claimHealthProbe(store, endpoint, now, 30_000, probe);
    assert.equal(claim.claimed, true);
    assert.deepEqual(
      claim.transitions.map(({ from, to, cause }) => [from, to, cause]),
      [["open", "half_open", "cooldown"]],
    );
    const success = recordCircuitSuccess(claim.store, { ...endpoint, now: now + 500, cause: "probe" });
    assert.deepEqual(
      success.transitions.map(({ scope, from, to, cause }) => [scope, from, to, cause]),
      [["endpoint", "half_open", "closed", "probe"]],
    );
    assert.deepEqual(circuitVerdict(success.store, endpoint.provider, endpoint.modelId, now + 500, PROBE), {
      usable: true,
      state: "closed",
    });
    const record = success.store.get(`endpoint:${endpoint.provider}/${endpoint.modelId}`);
    assert.equal(record.probeLeaseUntil, undefined, "closing drops the probe lease");
    assert.equal(record.tripCount, 0, "a probe success resets backoff like a real success");
  });

  it("re-opens with a doubled cooldown when the probe fails, dropping the lease", () => {
    const store = openedEndpoint();
    const now = T0 + MINUTE + 1_000;
    const claimed = claimHealthProbe(store, endpoint, now, 30_000, probe).store;
    const failed = recordCircuitFailure(claimed, { ...endpoint, signal: "timeout", now: now + 10_000, cause: "probe" });
    assert.deepEqual(
      failed.transitions.map(({ from, to, cause, tripCount, openedUntil }) => [
        from,
        to,
        cause,
        tripCount,
        openedUntil,
      ]),
      [["half_open", "open", "probe", 2, now + 10_000 + 2 * MINUTE]],
    );
    const record = failed.store.get(`endpoint:${endpoint.provider}/${endpoint.modelId}`);
    assert.equal(record.probeLeaseUntil, undefined);
    assert.equal(circuitVerdict(failed.store, endpoint.provider, endpoint.modelId, now + 10_000, PROBE).usable, false);
  });
});

describe("health probe lease", () => {
  it("lets exactly one claimant probe a half-open circuit until its lease expires", () => {
    const store = openedEndpoint();
    const now = T0 + MINUTE;
    assert.equal(claimHealthProbe(store, endpoint, now - 1, 30_000, probe).claimed, false, "still open");
    const first = claimHealthProbe(store, endpoint, now, 30_000, probe);
    assert.equal(first.claimed, true);
    const nextProbe = { ...probe, leaseId: "second-probe" };
    assert.equal(claimHealthProbe(first.store, endpoint, now + 29_999, 30_000, nextProbe).claimed, false, "lease held");
    // A crashed or cancelled prober never releases; expiry frees the circuit for the next sweep.
    assert.equal(first.claim.matches(first.store, now + 30_000), false);
    assert.equal(claimHealthProbe(first.store, endpoint, now + 30_000, 30_000, nextProbe).claimed, true);
  });

  it("revokes a manually tripped probe without freeing its lease before expiry", () => {
    const now = T0 + MINUTE;
    const nextProbe = { ...probe, leaseId: "replacement" };
    for (const target of [endpoint, { provider: endpoint.provider }]) {
      const open = tripCircuit(new Map(), target, T0, MINUTE).store;
      const first = claimHealthProbe(open, target, now, 30_000, probe);
      assert.equal(first.claimed, true);
      const tripped = tripCircuit(first.store, target, now + 1, 1).store;
      const reloaded = parseCircuitStore(serializeCircuitStore(tripped));
      assert.equal(first.claim.matches(reloaded, now + 2), false, "the old result has lost authority");
      assert.equal(claimHealthProbe(reloaded, target, now + 2, 30_000, nextProbe).claimed, false);
      assert.equal(claimHealthProbe(reloaded, target, now + 30_000, 30_000, nextProbe).claimed, true);
    }
  });

  it("blocks overlapping provider and endpoint claims until the existing lease expires", () => {
    const provider = { provider: endpoint.provider };
    const now = T0 + MINUTE;
    const nextProbe = { modelId: "gpt-6-luna", leaseId: "replacement" };
    const sibling = { ...provider, modelId: nextProbe.modelId };

    const first = claimHealthProbe(openedEndpoint(), endpoint, now, 30_000, probe);
    assert.equal(first.claimed, true);
    const tripped = tripCircuit(first.store, provider, now + 1, 1).store;
    const reloaded = parseCircuitStore(serializeCircuitStore(tripped));
    assert.equal(first.claim.matches(reloaded, now + 2), false, "a provider trip revokes endpoint results");
    assert.equal(claimHealthProbe(reloaded, provider, now + 2, 30_000, nextProbe).claimed, false);
    assert.equal(claimHealthProbe(reloaded, provider, now + 30_000, 30_000, nextProbe).claimed, true);

    const providerOpen = tripCircuit(new Map(), provider, T0, MINUTE).store;
    const providerClaim = claimHealthProbe(providerOpen, provider, now, 30_000, probe);
    assert.equal(providerClaim.claimed, true);
    const siblingTrip = tripCircuit(providerClaim.store, sibling, now + 1, 1).store;
    assert.equal(claimHealthProbe(siblingTrip, sibling, now + 2, 30_000, nextProbe).claimed, false);
    assert.equal(claimHealthProbe(siblingTrip, sibling, now + 30_000, 30_000, nextProbe).claimed, true);
  });

  it("does not claim closed or unknown circuits, and persists the lease across processes", () => {
    assert.equal(claimHealthProbe(new Map(), endpoint, T0, 30_000, probe).claimed, false);
    const beforeClaim = openedEndpoint();
    const now = T0 + MINUTE;
    const first = claimHealthProbe(beforeClaim, endpoint, now, 30_000, probe);
    const reloaded = parseCircuitStore(JSON.parse(JSON.stringify(serializeCircuitStore(first.store))));
    assert.equal(
      reloaded.get(`endpoint:${endpoint.provider}/${endpoint.modelId}`).probeLeaseUntil,
      T0 + MINUTE + 30_000,
    );
    assert.equal(first.claim.matches(reloaded, now + 1), true);
    const nextProbe = { ...probe, leaseId: "second-probe" };
    assert.equal(claimHealthProbe(reloaded, endpoint, now + 1, 30_000, nextProbe).claimed, false);
    const replacement = claimHealthProbe(beforeClaim, endpoint, now, 30_000, nextProbe);
    assert.equal(
      first.claim.matches(replacement.store, now + 1),
      false,
      "the same expiry does not establish ownership",
    );
  });

  it("drops a malformed or closed-record lease when parsing", () => {
    const base = { scope: "endpoint", ...endpoint, consecutiveFailures: 0, tripCount: 0, updatedAt: T0 };
    const store = parseCircuitStore({
      schemaVersion: 1,
      records: [
        { ...base, state: "closed", probeLeaseUntil: T0 + 1 },
        { ...base, modelId: "other", state: "half_open", openedUntil: T0, probeLeaseUntil: "soon" },
      ],
    });
    assert.equal(store.size, 2);
    for (const record of store.values()) assert.equal(record.probeLeaseUntil, undefined);
  });

  it("lists half-open circuits oldest cooldown expiry first", () => {
    let store = openedEndpoint();
    store = tripCircuit(store, { provider: "anthropic" }, T0 - MINUTE, MINUTE).store;
    const names = halfOpenCircuits(store, T0 + MINUTE).map(({ scope, provider }) => `${scope}:${provider}`);
    assert.deepEqual(names, ["provider:anthropic", "endpoint:openai-codex"]);
  });
});

describe("operator circuit controls", () => {
  it("trips an endpoint or provider for a bounded duration without touching backoff", () => {
    const tripped = tripCircuit(new Map(), endpoint, T0, 10 * MINUTE);
    assert.deepEqual(
      tripped.transitions.map(({ from, to, cause, openedUntil, tripCount }) => [
        from,
        to,
        cause,
        openedUntil,
        tripCount,
      ]),
      [["closed", "open", "operator", T0 + 10 * MINUTE, 0]],
    );
    const bounded = tripCircuit(new Map(), { provider: "anthropic" }, T0, 24 * 60 * MINUTE);
    assert.equal(bounded.transitions[0].openedUntil, T0 + DEFAULT_CIRCUIT_BREAKER_CONFIG.maxCooldownMs);
    assert.equal(
      circuitVerdict(bounded.store, "anthropic", "claude-opus-5-5", T0).reason,
      "provider circuit open until 2026-12-01T13:00:00.000Z",
    );
    // An operator trip of an already-open circuit keeps its trip counter and failure history.
    const existing = tripCircuit(openedEndpoint(), endpoint, T0, MINUTE).store.get(
      `endpoint:${endpoint.provider}/${endpoint.modelId}`,
    );
    assert.equal(existing.tripCount, 1);
    assert.equal(existing.lastSignal, "server_error");
  });

  it("resets one endpoint, a provider with its endpoints, or everything", () => {
    let store = openedEndpoint();
    store = tripCircuit(store, { provider: "openai-codex" }, T0, MINUTE).store;
    store = tripCircuit(store, { provider: "anthropic", modelId: "claude-opus-5-5" }, T0, MINUTE).store;

    const one = resetCircuits(store, endpoint, T0);
    assert.deepEqual(
      one.transitions.map(({ scope, provider, from, to, cause }) => [scope, provider, from, to, cause]),
      [["endpoint", "openai-codex", "open", "closed", "operator"]],
    );
    assert.equal(one.store.size, 2);

    const provider = resetCircuits(store, { provider: "openai-codex" }, T0);
    assert.deepEqual(
      provider.transitions.map(({ scope }) => scope).sort(),
      ["endpoint", "provider"],
      "a provider reset covers its endpoint circuits",
    );
    assert.deepEqual([...provider.store.keys()], ["endpoint:anthropic/claude-opus-5-5"]);

    const all = resetCircuits(store, "all", T0);
    assert.equal(all.store.size, 0);
    assert.equal(all.transitions.length, 3);
    // Reset records no success: a failure observed before the reset still counts afterwards.
    const after = recordCircuitFailure(all.store, { ...endpoint, signal: "server_error", now: T0 - 1 });
    assert.equal(after.store.get(`endpoint:${endpoint.provider}/${endpoint.modelId}`).consecutiveFailures, 1);
  });

  it("does not report a transition when resetting a record that is already closed", () => {
    const closed = recordCircuitFailure(new Map(), { ...endpoint, signal: "server_error", now: T0 });
    const reset = resetCircuits(closed.store, endpoint, T0);
    assert.deepEqual(reset.transitions, []);
    assert.equal(reset.store.size, 0, "the failure history is still forgotten");
    assert.equal(resetCircuits(new Map(), "all", T0).transitions.length, 0);
  });

  it("inspects effective state with providers listed before their endpoints", () => {
    let store = openedEndpoint();
    store = tripCircuit(store, { provider: "openai-codex" }, T0, 10 * MINUTE).store;
    store = claimHealthProbe(store, endpoint, T0 + MINUTE, 30_000, probe).store;
    assert.deepEqual(inspectCircuits(store, T0 + MINUTE), [
      {
        scope: "provider",
        provider: "openai-codex",
        state: "open",
        consecutiveFailures: 0,
        tripCount: 0,
        openedUntil: T0 + 10 * MINUTE,
      },
      {
        scope: "endpoint",
        provider: "openai-codex",
        modelId: "gpt-6-sol",
        state: "half_open",
        consecutiveFailures: 3,
        tripCount: 1,
        lastSignal: "server_error",
        openedUntil: T0 + MINUTE,
        probeLeaseUntil: T0 + MINUTE + 30_000,
      },
    ]);
  });
});
