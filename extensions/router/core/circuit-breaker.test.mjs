import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  advanceCircuits,
  circuitVerdict,
  classifyAvailabilitySignal,
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  parseCircuitStore,
  recordCircuitFailure,
  recordCircuitSuccess,
  serializeCircuitStore,
} from "./circuit-breaker.ts";

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const MINUTE = 60_000;
const endpoint = { provider: "openai-codex", modelId: "gpt-6-sol" };

function fail(store, signal, now, target = endpoint) {
  return recordCircuitFailure(store, { ...target, signal, now });
}

function failTimes(count, signal, now, store = new Map()) {
  let update = { store, transitions: [] };
  const transitions = [];
  for (let index = 0; index < count; index++) {
    update = fail(update.store, signal, now + index);
    transitions.push(...update.transitions);
  }
  return { store: update.store, transitions };
}

describe("circuit breaker state machine", () => {
  it("stays closed below the endpoint threshold and opens on the bounded consecutive failure", () => {
    const below = failTimes(DEFAULT_CIRCUIT_BREAKER_CONFIG.endpointFailureThreshold - 1, "server_error", T0);
    assert.deepEqual(below.transitions, []);
    assert.deepEqual(circuitVerdict(below.store, endpoint.provider, endpoint.modelId, T0), {
      usable: true,
      state: "closed",
    });

    const tripped = fail(below.store, "server_error", T0 + 10);
    assert.equal(tripped.transitions.length, 1);
    assert.deepEqual(tripped.transitions[0], {
      scope: "endpoint",
      provider: "openai-codex",
      modelId: "gpt-6-sol",
      from: "closed",
      to: "open",
      at: T0 + 10,
      signal: "server_error",
      consecutiveFailures: 3,
      tripCount: 1,
      openedUntil: T0 + 10 + MINUTE,
    });
    const verdict = circuitVerdict(tripped.store, endpoint.provider, endpoint.modelId, T0 + 10);
    assert.equal(verdict.usable, false);
    assert.match(verdict.reason, /^endpoint circuit open until 2026-12-01T12:01:00\.010Z after server_error$/);
    // Other endpoints of the provider stay usable: endpoint-scoped signals never open the provider.
    assert.equal(circuitVerdict(tripped.store, "openai-codex", "gpt-5.6-terra", T0 + 10).usable, true);
  });

  it("becomes half-open exactly at cooldown expiry and closes on a successful trial", () => {
    const { store } = failTimes(3, "timeout", T0);
    const openedUntil = store.get("endpoint:openai-codex/gpt-6-sol").openedUntil;
    assert.equal(circuitVerdict(store, endpoint.provider, endpoint.modelId, openedUntil - 1).usable, false);
    assert.deepEqual(circuitVerdict(store, endpoint.provider, endpoint.modelId, openedUntil), {
      usable: true,
      state: "half_open",
    });

    const success = recordCircuitSuccess(store, { ...endpoint, now: openedUntil + 5 });
    assert.deepEqual(
      success.transitions.map(({ from, to, at }) => [from, to, at]),
      [
        ["open", "half_open", openedUntil],
        ["half_open", "closed", openedUntil + 5],
      ],
    );
    const closed = success.store.get("endpoint:openai-codex/gpt-6-sol");
    assert.deepEqual(
      { state: closed.state, consecutiveFailures: closed.consecutiveFailures, tripCount: closed.tripCount },
      { state: "closed", consecutiveFailures: 0, tripCount: 0 },
    );
  });

  it("re-opens a half-open circuit on its first failure with a bounded exponential cooldown", () => {
    let { store } = failTimes(3, "server_error", T0);
    const cooldowns = [];
    let now = T0 + 2;
    for (let trip = 0; trip < 10; trip++) {
      const record = store.get("endpoint:openai-codex/gpt-6-sol");
      cooldowns.push(record.openedUntil - now);
      now = record.openedUntil;
      const update = fail(store, "server_error", now);
      assert.deepEqual(
        update.transitions.map(({ from, to }) => [from, to]),
        [
          ["open", "half_open"],
          ["half_open", "open"],
        ],
      );
      store = update.store;
    }
    // Cooldown doubles per consecutive trip and stops at the configured maximum.
    assert.deepEqual(
      cooldowns.map((ms) => ms / MINUTE),
      [1, 2, 4, 8, 16, 32, 60, 60, 60, 60],
    );
    assert.equal(store.get("endpoint:openai-codex/gpt-6-sol").tripCount, DEFAULT_CIRCUIT_BREAKER_CONFIG.maxTripCount);
  });

  it("does not extend the cooldown of a circuit that is still open", () => {
    const { store } = failTimes(3, "server_error", T0);
    const before = structuredClone(store.get("endpoint:openai-codex/gpt-6-sol"));
    const update = fail(store, "server_error", T0 + 30_000);
    assert.deepEqual(update.transitions, []);
    assert.deepEqual(update.store.get("endpoint:openai-codex/gpt-6-sol"), before);
    assert.deepEqual(store.get("endpoint:openai-codex/gpt-6-sol"), before);
  });

  it("opens the whole provider immediately on quota exhaustion and after repeated auth failures", () => {
    const quota = fail(new Map(), "quota", T0);
    assert.deepEqual(
      quota.transitions.map(({ scope, provider, modelId, to, openedUntil }) => ({
        scope,
        provider,
        modelId,
        to,
        openedUntil,
      })),
      [{ scope: "provider", provider: "openai-codex", modelId: undefined, to: "open", openedUntil: T0 + 15 * MINUTE }],
    );
    for (const modelId of ["gpt-6-sol", "gpt-5.6-terra"]) {
      const verdict = circuitVerdict(quota.store, "openai-codex", modelId, T0 + MINUTE);
      assert.equal(verdict.usable, false);
      assert.match(verdict.reason, /^provider circuit open until .* after quota$/);
    }
    assert.equal(circuitVerdict(quota.store, "anthropic", "claude-opus-5-5", T0).usable, true);

    const firstAuth = fail(new Map(), "auth", T0);
    assert.deepEqual(firstAuth.transitions, []);
    const secondAuth = fail(firstAuth.store, "auth", T0 + 1, { provider: "openai-codex", modelId: "gpt-5.6-terra" });
    assert.deepEqual(
      secondAuth.transitions.map(({ scope, to, openedUntil }) => [scope, to, openedUntil]),
      [["provider", "open", T0 + 1 + 5 * MINUTE]],
    );
  });

  it("an answered request resets consecutive failures and closes the provider", () => {
    const partial = failTimes(2, "rate_limit", T0);
    const reset = recordCircuitSuccess(partial.store, { ...endpoint, now: T0 + 10 });
    assert.deepEqual(reset.transitions, [], "closed → closed is not a transition");
    const after = failTimes(2, "rate_limit", T0 + 20, reset.store);
    assert.deepEqual(after.transitions, [], "failures before the success are not consecutive with later ones");

    const providerOpen = fail(new Map(), "quota", T0);
    const closed = recordCircuitSuccess(providerOpen.store, { ...endpoint, now: T0 + 1 });
    assert.deepEqual(
      closed.transitions.map(({ scope, from, to }) => [scope, from, to]),
      [["provider", "open", "closed"]],
    );
    assert.equal(circuitVerdict(closed.store, "openai-codex", "gpt-6-sol", T0 + 1).usable, true);
  });

  it("does not let a success close a failure recorded after it", () => {
    const opened = fail(new Map(), "quota", T0 + 10);
    const stale = recordCircuitSuccess(opened.store, { ...endpoint, now: T0 + 5 });
    assert.deepEqual(stale.transitions, []);
    assert.equal(circuitVerdict(stale.store, endpoint.provider, endpoint.modelId, T0 + 10).usable, false);
  });

  it("returns the same store when a success adds no newer evidence", () => {
    const store = recordCircuitSuccess(new Map(), { ...endpoint, now: T0 }).store;
    assert.equal(recordCircuitSuccess(store, { ...endpoint, now: T0 }).store, store);
    assert.equal(recordCircuitSuccess(store, { ...endpoint, now: T0 - 1 }).store, store);
  });

  it("closes on a success applied after a failure in the same millisecond", () => {
    const succeeded = recordCircuitSuccess(new Map(), { ...endpoint, now: T0 }).store;
    const exhausted = fail(succeeded, "quota", T0);
    assert.equal(exhausted.transitions[0]?.to, "open");
    const recovered = recordCircuitSuccess(exhausted.store, { ...endpoint, now: T0 });
    assert.deepEqual(
      recovered.transitions.map(({ scope, from, to }) => [scope, from, to]),
      [["provider", "open", "closed"]],
    );
    assert.equal(circuitVerdict(recovered.store, endpoint.provider, endpoint.modelId, T0).usable, true);
  });

  it("remembers a success on a healthy circuit so an older quota failure applied later is ignored", () => {
    const healthy = recordCircuitSuccess(new Map(), { ...endpoint, now: T0 + 5 });
    assert.deepEqual(healthy.transitions, []);
    assert.equal(healthy.store.get("provider:openai-codex").lastSuccessAt, T0 + 5);
    assert.equal(healthy.store.get("endpoint:openai-codex/gpt-6-sol").lastSuccessAt, T0 + 5);
    const replayed = fail(healthy.store, "quota", T0 + 2);
    assert.deepEqual(replayed.transitions, []);
    assert.equal(circuitVerdict(replayed.store, endpoint.provider, endpoint.modelId, T0 + 5).usable, true);
    // A quota failure after the success is new evidence and still opens the provider.
    assert.equal(fail(healthy.store, "quota", T0 + 6).transitions[0]?.to, "open");
  });

  it("ignores a failure observed before a success even after newer failures were counted", () => {
    const first = fail(new Map(), "server_error", T0).store;
    const succeeded = recordCircuitSuccess(first, { ...endpoint, now: T0 + 10 }).store;
    const newer = fail(succeeded, "server_error", T0 + 20).store;
    const replayed = fail(newer, "server_error", T0 + 5);
    assert.deepEqual(replayed.transitions, []);
    assert.equal(replayed.store.get("endpoint:openai-codex/gpt-6-sol").consecutiveFailures, 1);
    assert.equal(replayed.store.get("endpoint:openai-codex/gpt-6-sol").lastSuccessAt, T0 + 10);
  });

  it("does not count a failure applied after the stale window against a newer streak", () => {
    const later = T0 + DEFAULT_CIRCUIT_BREAKER_CONFIG.staleAfterMs + 1;
    const newer = failTimes(2, "server_error", later).store;
    const replayed = fail(newer, "server_error", T0);
    assert.deepEqual(replayed.transitions, []);
    assert.equal(replayed.store.get("endpoint:openai-codex/gpt-6-sol").consecutiveFailures, 2);
  });

  it("does not count a failure observed during the cooldown as a failed half-open trial", () => {
    const { store } = failTimes(3, "server_error", T0);
    const openedUntil = store.get("endpoint:openai-codex/gpt-6-sol").openedUntil;
    const halfOpen = advanceCircuits(store, openedUntil + 1).store;
    assert.equal(halfOpen.get("endpoint:openai-codex/gpt-6-sol").openedUntil, openedUntil);
    // Another process replays a failure from the cooldown after this circuit became half-open.
    const restored = parseCircuitStore(JSON.parse(JSON.stringify(serializeCircuitStore(halfOpen))));
    const replayed = fail(restored, "server_error", openedUntil - 1);
    assert.deepEqual(replayed.transitions, []);
    assert.equal(
      circuitVerdict(replayed.store, endpoint.provider, endpoint.modelId, openedUntil + 2).state,
      "half_open",
    );
    // The trial itself still re-opens the circuit.
    assert.equal(fail(restored, "server_error", openedUntil + 2).transitions[0]?.to, "open");
  });

  it("forgets stale closed failures and bounds the number of records", () => {
    const partial = failTimes(2, "server_error", T0);
    const later = fail(partial.store, "server_error", T0 + DEFAULT_CIRCUIT_BREAKER_CONFIG.staleAfterMs + 1);
    assert.deepEqual(later.transitions, [], "a failure an hour later starts a new consecutive count");
    assert.equal(later.store.get("endpoint:openai-codex/gpt-6-sol").consecutiveFailures, 1);

    let store = new Map();
    for (let index = 0; index < DEFAULT_CIRCUIT_BREAKER_CONFIG.maxRecords + 20; index++) {
      store = fail(store, "server_error", T0 + index, { provider: "p", modelId: `m${String(index)}` }).store;
    }
    assert.equal(store.size, DEFAULT_CIRCUIT_BREAKER_CONFIG.maxRecords);
    assert.equal(store.has("endpoint:p/m0"), false, "the oldest closed record is evicted first");
  });

  it("materializes expired circuits as half-open once", () => {
    const { store } = failTimes(3, "server_error", T0);
    const openedUntil = store.get("endpoint:openai-codex/gpt-6-sol").openedUntil;
    assert.deepEqual(advanceCircuits(store, openedUntil - 1).transitions, []);
    const advanced = advanceCircuits(store, openedUntil + MINUTE);
    assert.deepEqual(
      advanced.transitions.map(({ from, to, at }) => [from, to, at]),
      [["open", "half_open", openedUntil]],
    );
    assert.deepEqual(advanceCircuits(advanced.store, openedUntil + 2 * MINUTE).transitions, []);
    assert.equal(
      advanced.store.get("endpoint:openai-codex/gpt-6-sol").updatedAt,
      store.get("endpoint:openai-codex/gpt-6-sol").updatedAt,
    );
  });
});

describe("circuit breaker persistence", () => {
  it("round-trips through JSON so an open circuit survives a restart", () => {
    const { store } = failTimes(3, "server_error", T0);
    const restored = parseCircuitStore(JSON.parse(JSON.stringify(serializeCircuitStore(store))));
    assert.deepEqual(restored, store);
    assert.equal(circuitVerdict(restored, endpoint.provider, endpoint.modelId, T0 + 10).usable, false);
  });

  it("round-trips the success time and a half-open cooldown deadline", () => {
    const succeeded = recordCircuitSuccess(new Map(), { ...endpoint, now: T0 }).store;
    const { store } = failTimes(3, "server_error", T0 + 1, succeeded);
    const halfOpen = advanceCircuits(store, T0 + 2 * MINUTE).store;
    const restored = parseCircuitStore(JSON.parse(JSON.stringify(serializeCircuitStore(halfOpen))));
    assert.deepEqual(restored, halfOpen);
    assert.equal(restored.get("endpoint:openai-codex/gpt-6-sol").lastSuccessAt, T0);
    assert.equal(restored.get("endpoint:openai-codex/gpt-6-sol").state, "half_open");
    assert.equal(restored.get("endpoint:openai-codex/gpt-6-sol").openedUntil, T0 + 3 + MINUTE);
  });

  it("resets to an empty store on a foreign schema or corrupt file and drops malformed records", () => {
    assert.equal(parseCircuitStore(undefined).size, 0);
    assert.equal(parseCircuitStore("garbage").size, 0);
    assert.equal(parseCircuitStore({ schemaVersion: 2, records: [] }).size, 0);
    const valid = {
      scope: "provider",
      provider: "anthropic",
      state: "open",
      consecutiveFailures: 1,
      tripCount: 1,
      openedUntil: T0,
      updatedAt: T0,
      lastSignal: "quota",
    };
    const parsed = parseCircuitStore({
      schemaVersion: 1,
      records: [
        valid,
        { ...valid, provider: "" },
        { ...valid, scope: "endpoint" },
        { ...valid, state: "open", openedUntil: "soon" },
        { ...valid, consecutiveFailures: -1 },
        { ...valid, updatedAt: Number.NaN },
        { ...valid, openedUntil: 1e20 },
        null,
      ],
    });
    assert.deepEqual([...parsed.keys()], ["provider:anthropic"]);
    // The malformed duplicates share the valid record's key; none of them may replace it.
    assert.deepEqual(parsed.get("provider:anthropic"), valid);
  });

  it("ignores an older queued quota failure after a newer success closes the circuit", () => {
    const opened = fail(new Map(), "quota", T0).store;
    const closed = recordCircuitSuccess(opened, { ...endpoint, now: T0 + 5 }).store;
    const replayed = fail(closed, "quota", T0 + 2);
    assert.deepEqual(replayed.store, closed);
    assert.deepEqual(replayed.transitions, []);
  });
});

describe("availability signal classification", () => {
  it("maps status codes and transport messages, and ignores errors that say nothing about availability", () => {
    assert.equal(classifyAvailabilitySignal({ status: 429, errorMessage: "insufficient_quota" }), "quota");
    assert.equal(
      classifyAvailabilitySignal({ errorMessage: "Codex error: The usage limit has been reached" }),
      "quota",
    );
    assert.equal(classifyAvailabilitySignal({ status: 401 }), "auth");
    assert.equal(classifyAvailabilitySignal({ status: 403 }), "auth");
    assert.equal(classifyAvailabilitySignal({ status: 429 }), "rate_limit");
    assert.equal(classifyAvailabilitySignal({ status: 503 }), "server_error");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "Request timed out after 600s" }), "timeout");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "fetch failed: ECONNRESET" }), "transport");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "429 Too Many Requests" }), "rate_limit");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "Overloaded" }), "server_error");
    assert.equal(
      classifyAvailabilitySignal({ errorMessage: "Invalid tool schema: missing required field" }),
      undefined,
    );
    assert.equal(classifyAvailabilitySignal({}), undefined);
  });

  it("does not treat validation errors that mention a limit word or number as availability failures", () => {
    for (const errorMessage of [
      "Invalid tool schema for function 'rate_limit'",
      "Input must contain at most 500 items",
      '400: {"error":{"message":"Invalid tool schema for function \'rate_limit\'"}}',
      "OpenAI API error (400): array too long, at most 503 items",
    ]) {
      assert.equal(classifyAvailabilitySignal({ errorMessage }), undefined, errorMessage);
    }
    assert.equal(classifyAvailabilitySignal({ status: 400, errorMessage: "Too many requests in batch" }), undefined);
    assert.equal(classifyAvailabilitySignal({ errorMessage: "Anthropic API error (503): busy" }), "server_error");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "Request failed with status code 502" }), "server_error");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "529 overloaded_error" }), "server_error");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "Rate limit exceeded, retry later" }), "rate_limit");
    assert.equal(classifyAvailabilitySignal({ status: 200, errorMessage: "Overloaded" }), "server_error");
  });

  it("requires explicit quota exhaustion evidence before counting a provider failure", () => {
    assert.equal(
      classifyAvailabilitySignal({ status: 400, errorMessage: "Invalid tool schema for function 'billing_report'" }),
      undefined,
    );
    assert.equal(
      classifyAvailabilitySignal({ status: 429, errorMessage: "Billing history is temporarily unavailable" }),
      "rate_limit",
    );
    assert.equal(classifyAvailabilitySignal({ errorMessage: "billing_hard_limit_reached" }), "quota");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "Billing hard limit has been reached." }), "quota");
    assert.equal(classifyAvailabilitySignal({ errorMessage: "usage_limit_reached" }), "quota");
  });
});
