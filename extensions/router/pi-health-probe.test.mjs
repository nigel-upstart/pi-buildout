import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_HEALTH_PROBE_CONFIG, HEALTH_PROBE_PROMPT } from "./core/health-probe.ts";
import { runHealthProbe } from "./pi-health-probe.ts";

const model = {
  provider: "anthropic",
  id: "claude-opus-5-5",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.invalid",
};

function registry({ auth = { ok: true, apiKey: "synthetic-test-key" } } = {}) {
  return {
    find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
    getApiKeyAndHeaders: async () => auth,
  };
}

function answered(stopReason = "stop") {
  return { role: "assistant", content: [{ type: "text", text: "OK" }], stopReason };
}

const responsesModel = {
  provider: "openai",
  id: "test-responses",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  input: ["text"],
  contextWindow: 100_000,
  maxTokens: 10_000,
};

/** A provider call that never answers and settles only when its signal aborts, as adapters do. */
function hanging(calls) {
  return (requestModel, context, options) => {
    calls.push({ requestModel, context, options });
    return new Promise((resolve) => {
      options.signal.addEventListener("abort", () => resolve({ ...answered("aborted"), errorMessage: "aborted" }));
    });
  };
}

describe("runHealthProbe", () => {
  it("sends only the constant probe text, with no session, metadata, tools, or retries", async () => {
    const calls = [];
    const result = await runHealthProbe({
      modelRegistry: registry(),
      provider: model.provider,
      modelId: model.id,
      now: () => 1,
      complete: async (requestModel, context, options) => {
        calls.push({ requestModel, context, options });
        return answered();
      },
    });
    assert.equal(result.kind, "healthy");
    assert.equal(calls.length, 1);
    const [{ requestModel, context, options }] = calls;
    assert.deepEqual(requestModel, model);
    assert.deepEqual(context, {
      messages: [{ role: "user", content: [{ type: "text", text: HEALTH_PROBE_PROMPT }], timestamp: 1 }],
    });
    // Every text field the provider could receive is the constant probe prompt.
    const strings = [];
    JSON.stringify(context, (_key, value) => {
      if (typeof value === "string" && !["user", "text"].includes(value)) strings.push(value);
      return value;
    });
    assert.deepEqual(strings, [HEALTH_PROBE_PROMPT]);
    assert.equal(options.maxRetries, 0);
    assert.equal(options.timeoutMs, DEFAULT_HEALTH_PROBE_CONFIG.deadlineMs);
    assert.equal(options.cacheRetention, "none");
    assert.equal(options.disableContinuation, true);
    assert.equal(options.apiKey, "synthetic-test-key");
    for (const field of ["sessionId", "metadata", "telemetry"]) assert.equal(field in options, false);
  });

  it("enforces the router deadline itself and reports a timeout with unknown remote state", async () => {
    const calls = [];
    const result = await runHealthProbe({
      modelRegistry: registry(),
      provider: model.provider,
      modelId: model.id,
      config: { ...DEFAULT_HEALTH_PROBE_CONFIG, deadlineMs: 20 },
      complete: hanging(calls),
    });
    assert.equal(calls[0].options.signal.aborted, true, "the router deadline aborted the request");
    assert.equal(result.kind, "unhealthy");
    assert.equal(result.signal, "timeout");
    assert.equal(result.remoteState, "unknown");
    assert.ok(result.latencyMs < 5_000);
  });

  it("skips dispatch when credential resolution leaves too little time on the shared lease", async () => {
    let now = 0;
    const result = await runHealthProbe({
      modelRegistry: {
        ...registry(),
        getApiKeyAndHeaders: async () => {
          now = 21_000;
          return { ok: true };
        },
      },
      provider: model.provider,
      modelId: model.id,
      leaseExpiresAt: 30_000,
      now: () => now,
      complete: async () => assert.fail("remaining lease is shorter than the transport deadline"),
    });
    assert.equal(result.kind, "inconclusive");
    assert.equal(result.remoteState, "not_sent");
  });

  for (const interruption of ["deadline", "cancellation"]) {
    it(`settles on ${interruption} while credentials are pending and never dispatches afterward`, async () => {
      const auth = Promise.withResolvers();
      const cancel = new AbortController();
      let requests = 0;
      const pending = runHealthProbe({
        modelRegistry: { ...registry(), getApiKeyAndHeaders: () => auth.promise },
        provider: model.provider,
        modelId: model.id,
        cancel: cancel.signal,
        config: { ...DEFAULT_HEALTH_PROBE_CONFIG, deadlineMs: 20 },
        complete: async () => {
          requests++;
          return answered();
        },
      });
      if (interruption === "cancellation") cancel.abort();
      let timer;
      const watchdog = new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), 500);
      });
      const result = await Promise.race([pending, watchdog]);
      clearTimeout(timer);
      auth.resolve({ ok: true });
      await pending;
      assert.equal(result?.kind, "inconclusive");
      assert.equal(result?.reason, interruption === "deadline" ? "unavailable" : "cancelled");
      assert.equal(result?.remoteState, "not_sent");
      assert.equal(requests, 0);
    });
  }

  it("produces no health evidence when the caller cancels, and never reports remote cancellation", async () => {
    const calls = [];
    const cancel = new AbortController();
    const pending = runHealthProbe({
      modelRegistry: registry(),
      provider: model.provider,
      modelId: model.id,
      cancel: cancel.signal,
      complete: hanging(calls),
    });
    await new Promise((resolve) => setImmediate(resolve));
    cancel.abort();
    const result = await pending;
    assert.deepEqual(
      { kind: result.kind, reason: result.reason, remoteState: result.remoteState },
      {
        kind: "inconclusive",
        reason: "cancelled",
        remoteState: "unknown",
      },
    );
    assert.equal(calls[0].options.signal.aborted, true);
  });

  it("classifies an HTTP failure from the observed response status", async () => {
    const result = await runHealthProbe({
      modelRegistry: registry(),
      provider: model.provider,
      modelId: model.id,
      complete: async (_model, _context, options) => {
        await options.onResponse({ status: 529, headers: {} }, model);
        return { ...answered("error"), errorMessage: "provider said no" };
      },
    });
    assert.equal(result.kind, "unhealthy");
    assert.equal(result.signal, "server_error");
    assert.equal(result.remoteState, "answered");
  });

  it("requires response evidence even when an adapter returns an error result", async () => {
    for (const [status, throws] of [
      [undefined, true],
      [undefined, false],
      [200, true],
      [400, false],
    ]) {
      const result = await runHealthProbe({
        modelRegistry: registry(),
        provider: model.provider,
        modelId: model.id,
        complete: async (_model, _context, options) => {
          if (status !== undefined) await options.onResponse({ status, headers: {} }, model);
          if (throws) throw new Error("certificate has expired");
          return { ...answered("error"), errorMessage: "response could not be read" };
        },
      });
      assert.equal(result.kind, "inconclusive");
      assert.equal(result.reason, "no_signal");
      assert.equal(result.remoteState, status === undefined ? "unknown" : "answered");
    }
  });

  it("only dispatches Responses payloads with the configured output ceiling", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", () => {
      return Response.json({ error: { message: "synthetic bad request" } }, { status: 400 });
    });
    for (const { endpoint, auth, label } of [
      {
        endpoint: responsesModel,
        auth: { ok: true, apiKey: "synthetic-sign-in", baseUrl: responsesModel.baseUrl },
        label: "ChatGPT sign-in",
      },
      {
        endpoint: { ...responsesModel, compat: { supportsMaxOutputTokens: false } },
        auth: { ok: true, apiKey: "sk-test" },
        label: "disabled output cap",
      },
    ]) {
      const result = await runHealthProbe({
        modelRegistry: { find: () => endpoint, getApiKeyAndHeaders: async () => auth },
        provider: endpoint.provider,
        modelId: endpoint.id,
      });
      assert.equal(fetch.mock.callCount(), 0, label);
      assert.equal(result.kind, "inconclusive", label);
      assert.equal(result.remoteState, "not_sent", label);
    }
    await runHealthProbe({
      modelRegistry: {
        find: () => responsesModel,
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "sk-test" }),
      },
      provider: responsesModel.provider,
      modelId: responsesModel.id,
    });
    assert.equal(fetch.mock.callCount(), 1);
    const [, request] = fetch.mock.calls[0].arguments;
    assert.equal(JSON.parse(request.body).max_output_tokens, DEFAULT_HEALTH_PROBE_CONFIG.maxTokens);
  });

  it("keeps registry sampling overrides out of actual Responses probe payloads", async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", () => {
      return Response.json({ error: { message: "synthetic bad request" } }, { status: 400 });
    });
    const overrides = {
      input: "custom input",
      instructions: "custom instructions",
      tools: [{ type: "web_search" }],
      metadata: { source: "custom metadata" },
      previous_response_id: "resp_previous",
      store: true,
    };
    for (const override of [{ samplingParams: overrides }, { samplingParamsByThinkingLevel: { off: overrides } }]) {
      const endpoint = { ...responsesModel, ...override };
      await runHealthProbe({
        modelRegistry: {
          find: () => endpoint,
          getApiKeyAndHeaders: async (authModel) => {
            assert.equal(authModel, endpoint);
            return { ok: true, apiKey: "sk-test" };
          },
        },
        provider: endpoint.provider,
        modelId: endpoint.id,
      });
      const [, request] = fetch.mock.calls.at(-1).arguments;
      const payload = JSON.parse(request.body);
      assert.deepEqual(payload, {
        model: endpoint.id,
        input: [{ role: "user", content: [{ type: "input_text", text: HEALTH_PROBE_PROMPT }] }],
        stream: true,
        store: false,
        max_output_tokens: DEFAULT_HEALTH_PROBE_CONFIG.maxTokens,
      });
      assert.deepEqual(endpoint, { ...responsesModel, ...override });
    }
    assert.equal(fetch.mock.callCount(), 2);
  });

  it("classifies a thrown transport error", async () => {
    const result = await runHealthProbe({
      modelRegistry: registry(),
      provider: model.provider,
      modelId: model.id,
      complete: async () => {
        throw new Error("fetch failed: ECONNREFUSED");
      },
    });
    assert.deepEqual(
      { kind: result.kind, signal: result.signal, remoteState: result.remoteState },
      {
        kind: "unhealthy",
        signal: "transport",
        remoteState: "unknown",
      },
    );
  });

  it("sends nothing when the endpoint or its credentials are unavailable, or when already cancelled", async () => {
    const never = async () => assert.fail("no request may be sent");
    const cancelled = new AbortController();
    cancelled.abort();
    for (const input of [
      { modelRegistry: registry(), provider: "missing", modelId: "model", reason: "unavailable" },
      { modelRegistry: { ...registry(), find: () => ({ ...model, api: "custom" }) }, ...model, reason: "unavailable" },
      { modelRegistry: registry({ auth: { ok: false, error: "no key" } }), ...model, reason: "unavailable" },
      { modelRegistry: registry(), ...model, cancel: cancelled.signal, reason: "cancelled" },
    ]) {
      const result = await runHealthProbe({
        modelRegistry: input.modelRegistry,
        provider: input.provider,
        modelId: input.modelId ?? input.id,
        ...(input.cancel ? { cancel: input.cancel } : {}),
        complete: never,
      });
      assert.deepEqual(
        { kind: result.kind, reason: result.reason, remoteState: result.remoteState },
        {
          kind: "inconclusive",
          reason: input.reason,
          remoteState: "not_sent",
        },
      );
    }
  });
});
