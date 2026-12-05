import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { classifyTaskPrimary, classifyTaskSecondary } from "./classifier.ts";
import { ClassifierEndpointError } from "./core/classifier-failure.ts";
import { conservativeFeatures, validateTaskFeatures } from "./core/features.ts";
import { transportFromCandidates } from "./pi-classifier.ts";
import { providerWeightFor } from "./core/provider-weights.ts";
import {
  aggregateAttemptTokenCounts,
  aggregateRouteSamples,
  annotateClassifierSpan,
  annotateRouterSpan,
  attemptOutcomesFromTelemetry,
  completeClassifierInvocation,
  endpointTelemetryFields,
  JsonlTelemetryStore,
  percentile,
  runClassifierInvocation,
  sanitizeClassifierAttempt,
  sanitizeClassifierFeatures,
  withRouterSpan,
} from "./telemetry.ts";

const execute = promisify(execFile);

/** One representative request-level classifier summary shared by the span enrichment probes. */
function classifierInvocationSummary() {
  return {
    purpose: "continuity",
    outcome: "success",
    resolution: "retained_continuity",
    wallLatencyMs: 12,
    timedOut: false,
    cancelled: false,
    failedClosed: false,
    attemptCount: 1,
    completedAttemptCount: 1,
    validAttemptCount: 1,
    stages: [{ stage: "primary", attemptCount: 1, completedAttemptCount: 1, validAttemptCount: 1 }],
    attempts: [{ stage: "primary", try: 1, outcome: "valid", provider: "openai", modelId: "gpt-6-luna" }],
  };
}
const temporaryDirectories = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function event(id) {
  return {
    version: 1,
    eventId: id,
    timestamp: "2026-07-17T00:00:00.000Z",
    kind: "boundary",
    sessionId: "session",
    data: { reason: "test" },
  };
}

describe("JsonlTelemetryStore", () => {
  it("round-trips legacy reconciliation telemetry alongside bounded swap boundaries", async () => {
    const directory = await mkdtemp(join(tmpdir(), "router-swap-telemetry-"));
    temporaryDirectories.push(directory);
    const store = new JsonlTelemetryStore(join(directory, "events.jsonl"));
    const legacy = {
      ...event("legacy-secondary"),
      kind: "secondary_reconciliation",
      data: { accepted: true, handoff: "clean_stop_resume", graceChosenMs: 400, safetyRelevant: true },
    };
    await store.append(legacy);
    for (const swapBoundary of ["idle", "next_run", "dropped", "rejected"]) {
      await store.append({ ...event(swapBoundary), kind: "secondary_reconciliation", data: { swapBoundary } });
    }
    const records = await store.read();
    assert.deepEqual(records[0], legacy);
    assert.deepEqual(
      records.slice(1).map(({ data }) => data.swapBoundary),
      ["idle", "next_run", "dropped", "rejected"],
    );
  });

  it("still reads historical discovery telemetry fields", async () => {
    const directory = await mkdtemp(join(tmpdir(), "router-legacy-telemetry-"));
    temporaryDirectories.push(directory);
    const store = new JsonlTelemetryStore(join(directory, "events.jsonl"));
    const legacy = {
      ...event("legacy"),
      kind: "outcome",
      data: {
        discoveryCallId: "old-call",
        discoveryScopeFingerprint: "a".repeat(64),
        discoverySucceeded: true,
      },
    };
    await store.append(legacy);
    assert.deepEqual(await store.read(), [legacy]);
  });
  it("rejects persisted cache counts that are not finite and nonnegative", () => {
    // These reach aggregation through the store, so a persisted NaN would poison the token totals.
    const outcome = {
      provider: "openai-codex",
      modelId: "gpt-6-sol",
      archetype: "median_repository_implementation",
      accepted: true,
      modelAndToolCost: 0.42,
      wallTimeMs: 1_200,
      humanIntervention: false,
      retried: false,
    };
    const event = (data) => ({
      version: 1,
      eventId: "persisted",
      timestamp: "2026-08-12T00:00:00.000Z",
      kind: "outcome",
      sessionId: "session",
      data,
    });

    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      assert.deepEqual(
        attemptOutcomesFromTelemetry([event({ ...outcome, cacheReadTokens: invalid })]),
        [],
        `cacheReadTokens ${String(invalid)} must be rejected`,
      );
      assert.deepEqual(
        attemptOutcomesFromTelemetry([event({ ...outcome, cacheWriteTokens: invalid })]),
        [],
        `cacheWriteTokens ${String(invalid)} must be rejected`,
      );
    }
    assert.equal(attemptOutcomesFromTelemetry([event({ ...outcome, cacheReadTokens: 0 })]).length, 1);
  });

  it("parses a checked-in pre-PR7 record without optional endpoint fields", async () => {
    const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "telemetry-v1-pre-pr7.jsonl");
    const events = await new JsonlTelemetryStore(fixture).read();

    assert.equal(events.length, 1);
    assert.equal(events[0].eventId, "pre-pr7-outcome");
    assert.equal(events[0].endpointEffectiveCost, undefined);
    assert.equal(events[0].appliedProviderWeight, undefined);
    assert.equal(events[0].providerWeightBasis, undefined);
    assert.equal(events[0].cacheWriteClassification, undefined);

    const outcomes = attemptOutcomesFromTelemetry(events);
    assert.deepEqual(outcomes, [
      {
        provider: "openai-codex",
        modelId: "gpt-5.6-sol",
        archetype: "median_repository_implementation",
        accepted: true,
        modelAndToolCost: 0.42,
        wallTimeMs: 1_200,
        humanIntervention: false,
        retried: false,
      },
    ]);
    assert.deepEqual(aggregateRouteSamples(outcomes), [
      {
        provider: "openai-codex",
        modelId: "gpt-5.6-sol",
        archetype: "median_repository_implementation",
        comparableSamples: 1,
        acceptedRate: 1,
        p50ModelAndToolCost: 0.42,
        p75ModelAndToolCost: 0.42,
        p90ModelAndToolCost: 0.42,
        p50WallTimeMs: 1_200,
        p75WallTimeMs: 1_200,
        p90WallTimeMs: 1_200,
        probabilityHumanIntervention: 0,
        probabilityRetry: 0,
      },
    ]);
  });

  it("appends inspectable events and tolerates a torn final line", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-router-telemetry-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "events.jsonl");
    const store = new JsonlTelemetryStore(path);
    await store.append(event("one"));
    await store.append(event("two"));
    await appendFile(path, "{torn", "utf8");
    assert.deepEqual(
      (await store.read()).map((item) => item.eventId),
      ["one", "two"],
    );
    assert.match(await readFile(path, "utf8"), /"eventId":"one"/);
  });

  it("bounds queued callers while preserving one ordered append attempt per event", async () => {
    const gates = new Map([
      ["one", deferred()],
      ["two", deferred()],
    ]);
    const attempts = [];
    const store = new JsonlTelemetryStore("/unused/events.jsonl", {
      appendTimeoutMs: 10,
      persist: async (item) => {
        attempts.push(item.eventId);
        await gates.get(item.eventId).promise;
      },
    });

    const firstTimeout = assert.rejects(store.append(event("one")), { name: "TelemetryAppendTimeoutError" });
    const secondTimeout = assert.rejects(store.append(event("two")), { name: "TelemetryAppendTimeoutError" });
    await Promise.all([firstTimeout, secondTimeout]);
    assert.deepEqual(attempts, ["one"], "a queued event must not overtake the stalled append");

    gates.get("one").resolve();
    await new Promise(setImmediate);
    assert.deepEqual(attempts, ["one", "two"]);
    gates.get("two").resolve();
    await new Promise(setImmediate);
    assert.deepEqual(attempts, ["one", "two"], "late settlement must not retry either event");
  });

  it("clears a caller deadline when persistence settles before it", async () => {
    const timers = new Map();
    const deadline = {
      set(callback) {
        const handle = {};
        timers.set(handle, callback);
        return handle;
      },
      clear(handle) {
        timers.delete(handle);
      },
    };
    const store = new JsonlTelemetryStore("/unused/events.jsonl", {
      appendTimeoutMs: 60_000,
      persist: async () => {},
      deadline,
    });

    await store.append(event("immediate"));
    assert.equal(timers.size, 0, "a successful append must not retain its deadline timer");
  });
});

describe("classifier invocation telemetry", () => {
  it("summarizes one successful invocation and its sanitized stage attempts", async () => {
    const run = await runClassifierInvocation({
      purpose: "fresh_task",
      timeoutMs: 1_000,
      invoke: async (_signal, observe) => {
        observe({ stage: "primary", try: 1, state: "started" });
        observe({
          stage: "primary",
          try: 1,
          state: "completed",
          outcome: "valid",
          provider: "openai-codex",
          modelId: "gpt-6-luna",
          latencyMs: 7,
        });
        return 42;
      },
    });

    assert.equal(run.status, "completed");
    const summary = completeClassifierInvocation(run.summary, "classified", false);
    assert.equal(summary.purpose, "fresh_task");
    assert.equal(summary.outcome, "success");
    assert.equal(summary.resolution, "classified");
    assert.equal(summary.timedOut, false);
    assert.equal(summary.cancelled, false);
    assert.equal(summary.attemptCount, 1);
    assert.equal(summary.completedAttemptCount, 1);
    assert.equal(summary.validAttemptCount, 1);
    assert.deepEqual(summary.stages, [
      { stage: "primary", attemptCount: 1, completedAttemptCount: 1, validAttemptCount: 1 },
    ]);
    assert.deepEqual(summary.attempts, [
      {
        stage: "primary",
        try: 1,
        outcome: "valid",
        provider: "openai-codex",
        modelId: "gpt-6-luna",
        latencyMs: 7,
      },
    ]);
    assert.ok(summary.wallLatencyMs >= 0);
  });

  it("allows each stage its own timeout budget when stageTimeoutMs is configured", async () => {
    // The stage budget is deliberately larger than either individual stage but smaller than their
    // combined duration. A single clock started once (no reset at secondary start) therefore
    // expires mid-secondary, so this invocation can only complete if each stage really does get its
    // own fresh deadline.
    const stageSleepMs = 200;
    const stageTimeoutMs = 350;
    const run = await runClassifierInvocation({
      purpose: "fresh_task",
      // Unused once stageTimeoutMs is configured; kept far below the stage budget so a regression
      // that falls back to the single-clock timeout fails loudly instead of passing by accident.
      timeoutMs: 150,
      stageTimeoutMs,
      invoke: async (signal, observe) => {
        // Stage 1 sleeps well inside its own stage budget.
        observe({ stage: "primary", try: 1, state: "started" });
        await new Promise((resolve) => setTimeout(resolve, stageSleepMs));
        signal.throwIfAborted();
        observe({
          stage: "primary",
          try: 1,
          state: "completed",
          outcome: "valid",
          provider: "openai-codex",
          modelId: "gpt-6-luna",
          latencyMs: stageSleepMs,
        });

        // Stage 2 sleeps inside its own fresh budget, even though the combined elapsed time already
        // exceeds both the single-clock timeoutMs and one stage budget.
        observe({ stage: "secondary", try: 1, state: "started" });
        await new Promise((resolve) => setTimeout(resolve, stageSleepMs));
        signal.throwIfAborted();
        observe({
          stage: "secondary",
          try: 1,
          state: "completed",
          outcome: "valid",
          provider: "anthropic",
          modelId: "claude-sonnet-5",
          latencyMs: stageSleepMs,
        });
        return "reconciled";
      },
    });

    assert.equal(run.status, "completed");
    assert.equal(run.value, "reconciled");
    assert.equal(run.summary.attemptCount, 2);
    assert.equal(run.summary.timedOut, false);
    assert.ok(
      run.summary.wallLatencyMs > stageTimeoutMs,
      `expected the invocation to outlive one stage budget (${String(run.summary.wallLatencyMs)}ms)`,
    );
  });

  it("times out the primary stage when it exceeds its own stageTimeoutMs", async () => {
    let secondaryStarted = false;
    const run = await runClassifierInvocation({
      purpose: "fresh_task",
      timeoutMs: 10_000,
      stageTimeoutMs: 100,
      invoke: async (signal, observe) => {
        observe({ stage: "primary", try: 1, state: "started" });
        // The primary stage would run far past its own stage budget.
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(resolve, 5_000);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timeout);
              observe({ stage: "primary", try: 1, state: "completed", outcome: "cancelled" });
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        });
        secondaryStarted = true;
        observe({ stage: "secondary", try: 1, state: "started" });
        return "unreachable";
      },
    });

    assert.equal(run.status, "failed");
    assert.equal(run.summary.timedOut, true);
    assert.equal(run.summary.errorCategory, "deadline");
    assert.equal(run.summary.deadlineStage, "primary");
    assert.equal(run.summary.stageBudgetMs, 100);
    assert.equal(secondaryStarted, false, "primary deadline must end the invocation before escalation");
    assert.ok(run.summary.wallLatencyMs < 2_000);
  });

  it("times out the secondary stage when it exceeds its own stageTimeoutMs", async () => {
    const run = await runClassifierInvocation({
      purpose: "fresh_task",
      timeoutMs: 10_000,
      stageTimeoutMs: 100,
      invoke: async (signal, observe) => {
        observe({ stage: "primary", try: 1, state: "started" });
        await new Promise((resolve) => setTimeout(resolve, 10));
        signal.throwIfAborted();
        observe({
          stage: "primary",
          try: 1,
          state: "completed",
          outcome: "valid",
          provider: "openai-codex",
          modelId: "gpt-6-luna",
          latencyMs: 10,
        });

        observe({ stage: "secondary", try: 1, state: "started" });
        // Secondary would run far past its own stage budget.
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(resolve, 5_000);
          signal.addEventListener("abort", () => {
            clearTimeout(timeout);
            observe({ stage: "secondary", try: 1, state: "completed", outcome: "cancelled" });
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
        return "unreachable";
      },
    });

    assert.equal(run.status, "failed");
    assert.equal(run.summary.timedOut, true);
    assert.equal(run.summary.errorCategory, "deadline");
    // The budget that actually expired belonged to the secondary stage, and the summary says so
    // rather than leaving consumers to infer it from the attempt left `incomplete`.
    assert.equal(run.summary.deadlineStage, "secondary");
    assert.equal(run.summary.stageBudgetMs, 100);
  });

  it("snapshots the rate-limited and active endpoints at a router deadline", { timeout: 2_000 }, async () => {
    const sentinel = "PRIVATE-CLASSIFIER-DIAGNOSTIC";
    const provider = deferred();
    const attempted = [];
    let operation;
    let providerSignal;
    const primary = transportFromCandidates(
      [
        { model: { provider: "openai-codex", id: "gpt-6-luna" }, vendor: "openai" },
        { model: { provider: "openai", id: "gpt-6-luna" }, vendor: "openai" },
        { model: { provider: "amazon-bedrock", id: "openai.gpt-6-luna" }, vendor: "openai" },
      ],
      async ({ model }, { signal }) => {
        attempted.push(model.provider);
        if (model.provider === "openai-codex") throw new Error(`429: ${sentinel}`);
        providerSignal = signal;
        return provider.promise;
      },
    );
    const run = await runClassifierInvocation({
      purpose: "fresh_task",
      timeoutMs: 1_000,
      stageTimeoutMs: 20,
      invoke: (signal, onAttempt) => {
        operation = classifyTaskPrimary({ prompt: sentinel, synopsis: { note: sentinel }, primary, signal, onAttempt });
        return operation;
      },
    });

    // The provider has yet to settle. Its late rejection must neither retry nor alter the snapshot.
    assert.equal(providerSignal?.aborted, true);
    const snapshot = JSON.stringify(run.summary);
    const lateFailure = new Error(sentinel);
    provider.reject(lateFailure);
    await assert.rejects(operation, (error) => error === lateFailure);
    assert.deepEqual(attempted, ["openai-codex", "openai"]);
    assert.equal(JSON.stringify(run.summary), snapshot);

    assert.equal(run.status, "failed");
    assert.equal(run.summary.outcome, "timeout");
    assert.equal(run.summary.errorCategory, "deadline");
    assert.equal(run.summary.deadlineStage, "primary");
    assert.equal(run.summary.stageBudgetMs, 20);
    assert.equal(run.summary.completedAttemptCount, 0);
    assert.equal(run.summary.attempts[0].outcome, "incomplete");
    assert.deepEqual(
      run.summary.attempts[0].candidates?.map(
        ({ provider, modelId, outcome, category, httpStatusClass, latencyMs }) => {
          assert.ok(Number.isInteger(latencyMs) && latencyMs >= 0);
          return [provider, modelId, outcome, category, httpStatusClass];
        },
      ),
      [
        ["openai-codex", "gpt-6-luna", "failure", "rate_limited", "4xx"],
        ["openai", "gpt-6-luna", "failure", "aborted", undefined],
      ],
    );
    assert.ok(!snapshot.includes(sentinel));
  });

  it("retains the active endpoint within the deadline diagnostics cap", { timeout: 2_000 }, async () => {
    const candidates = Array.from({ length: 11 }, (_, index) => ({
      model: { provider: `provider-${index}`, id: "gpt-6-luna" },
      vendor: "openai",
    }));
    const primary = transportFromCandidates(candidates, async ({ model }) => {
      if (model.provider === "provider-10") return new Promise(() => {});
      throw new Error("429: fixture rate limit");
    });
    const run = await runClassifierInvocation({
      purpose: "fresh_task",
      timeoutMs: 20,
      invoke: (signal, onAttempt) =>
        classifyTaskPrimary({ prompt: "fixture", synopsis: {}, primary, signal, onAttempt }),
    });

    assert.equal(run.summary.errorCategory, "deadline");
    const diagnostics = run.summary.attempts[0].candidates;
    assert.deepEqual(
      diagnostics?.map(({ provider }) => provider),
      [...candidates.slice(0, 7).map(({ model }) => model.provider), "provider-10"],
    );
    assert.equal(diagnostics.at(-1).category, "aborted");
  });

  it("attributes no stage or budget when the router deadline never elapsed", async () => {
    const succeeded = await runClassifierInvocation({
      purpose: "fresh_task",
      timeoutMs: 1_000,
      invoke: async (_signal, observe) => {
        observe({ stage: "primary", try: 1, state: "started" });
        observe({ stage: "primary", try: 1, state: "completed", outcome: "valid" });
        return "classified";
      },
    });
    assert.equal(succeeded.status, "completed");
    assert.equal(succeeded.summary.deadlineStage, undefined);
    assert.equal(succeeded.summary.stageBudgetMs, undefined);

    // A provider-thrown TimeoutError is the transport's deadline, not the router's budget, so it
    // must not claim a stage budget it never enforced.
    const transportTimeout = await runClassifierInvocation({
      purpose: "fresh_task",
      timeoutMs: 1_000,
      invoke: async (_signal, observe) => {
        observe({ stage: "primary", try: 1, state: "started" });
        const error = new Error("provider timed out");
        error.name = "TimeoutError";
        throw error;
      },
    });
    assert.equal(transportTimeout.summary.errorCategory, "transport_timeout");
    assert.equal(transportTimeout.summary.timedOut, true);
    assert.equal(transportTimeout.summary.deadlineStage, undefined);
    assert.equal(transportTimeout.summary.stageBudgetMs, undefined);
  });

  it("reports the enforced budget when the deadline fires before any stage starts", async () => {
    const run = await runClassifierInvocation({
      purpose: "continuity",
      timeoutMs: 20,
      invoke: async (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        }),
    });

    assert.equal(run.summary.errorCategory, "deadline");
    assert.equal(run.summary.stageBudgetMs, 20);
    assert.equal(run.summary.deadlineStage, undefined, "no stage had started, so none is attributed");
  });

  it("returns promptly at the deadline with an explicit timeout and cancellation", async () => {
    const run = await runClassifierInvocation({
      purpose: "continuity",
      timeoutMs: 5,
      invoke: (signal, observe) =>
        new Promise((_resolve, reject) => {
          observe({ stage: "primary", try: 1, state: "started" });
          signal.addEventListener(
            "abort",
            () => {
              observe({ stage: "primary", try: 1, state: "completed", outcome: "cancelled" });
              const error = new Error("secret prompt and credential");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        }),
    });

    assert.equal(run.status, "failed");
    assert.equal(run.summary.outcome, "timeout");
    assert.equal(run.summary.resolution, "none");
    assert.equal(run.summary.timedOut, true);
    assert.equal(run.summary.cancelled, true);
    assert.equal(run.summary.errorCategory, "deadline");
    assert.equal(run.summary.attempts[0].outcome, "cancelled");
    assert.doesNotMatch(JSON.stringify(run.summary), /secret|credential|prompt/i);
  });

  it("categorizes transport timeout, cancellation, and unexpected errors without retaining errors", async () => {
    const cases = [
      { name: "TimeoutError", outcome: "timeout", timedOut: true, cancelled: false, category: "transport_timeout" },
      { name: "AbortError", outcome: "error", timedOut: false, cancelled: true, category: "cancelled" },
      { name: "Error", outcome: "error", timedOut: false, cancelled: false, category: "unexpected" },
    ];
    for (const expected of cases) {
      const run = await runClassifierInvocation({
        purpose: "fresh_task",
        timeoutMs: 1_000,
        invoke: async () => {
          const error = new Error("api-key=super-secret prompt=private");
          error.name = expected.name;
          throw error;
        },
      });
      assert.equal(run.status, "failed");
      assert.equal(run.summary.outcome, expected.outcome);
      assert.equal(run.summary.timedOut, expected.timedOut);
      assert.equal(run.summary.cancelled, expected.cancelled);
      assert.equal(run.summary.errorCategory, expected.category);
      assert.doesNotMatch(JSON.stringify(run.summary), /super-secret|api-key|private/);
    }
  });

  it("removes free-form errors, evidence, and malformed identifiers from durable payloads", () => {
    const attempt = sanitizeClassifierAttempt({
      stage: "primary",
      try: 1,
      valid: false,
      provider: "provider secret@example.com",
      modelId: "model\ncredential=secret",
      vendor: "openai",
      latencyMs: 9,
      errors: ["credential=secret", "prompt text"],
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.01 },
    });
    assert.equal(attempt.provider, undefined);
    assert.equal(attempt.modelId, undefined);
    assert.equal(attempt.errorCount, 2);
    assert.deepEqual(attempt.errors, [], "legacy readers retain the errors array without sensitive contents");

    const sanitizedFeatures = sanitizeClassifierFeatures(
      conservativeFeatures("verbatim private prompt with credential=secret"),
    );
    assert.deepEqual(sanitizedFeatures.evidence, ["[redacted]"]);
    assert.equal("evidenceCount" in sanitizedFeatures, false);
    assert.equal(validateTaskFeatures(sanitizedFeatures).success, true, "legacy classifierOutput remains TaskFeatures");
    assert.doesNotMatch(JSON.stringify({ attempt, sanitizedFeatures }), /private prompt|credential=secret|prompt text/);
  });

  it("records bounded per-endpoint failure categories without any provider error text", async () => {
    const sentinel = "SENTINEL-7f3a credential=sk-live-secret prompt: rewrite the billing module";
    const primaryFeatures = { ...conservativeFeatures("fixture"), confidence: 0.5, risk: "high" };
    const primary = {
      features: primaryFeatures,
      archetype: { archetype: "implement" },
      escalated: true,
      failedClosed: false,
      attempts: [],
      primaryVendor: "anthropic",
      primaryFeatures,
    };
    const secondary = transportFromCandidates(
      [
        { model: { provider: "amazon-bedrock", id: "openai.gpt-5.6-terra" }, vendor: "openai" },
        { model: { provider: "openai-codex", id: "gpt-5.6-terra" }, vendor: "openai" },
      ],
      async (candidate) => {
        if (candidate.model.provider === "amazon-bedrock") {
          throw new ClassifierEndpointError(sentinel, { category: "unsupported_api" });
        }
        throw new Error(`400: ${sentinel} The model is not supported when using Codex with a ChatGPT account.`);
      },
    );
    const run = await runClassifierInvocation({
      purpose: "secondary_reconciliation",
      timeoutMs: 5_000,
      invoke: (signal, onAttempt) =>
        classifyTaskSecondary({
          prompt: sentinel,
          synopsis: { note: sentinel },
          primary,
          secondary,
          signal,
          onAttempt,
        }),
    });
    assert.equal(run.status, "completed");
    const invocationAttempts = run.summary.attempts.filter((attempt) => attempt.stage === "secondary");
    assert.equal(invocationAttempts.length, 2);
    for (const attempt of invocationAttempts) {
      assert.equal(attempt.outcome, "error");
      assert.equal(attempt.errorCategory, "model_unsupported");
      assert.equal(attempt.httpStatusClass, "4xx");
      assert.deepEqual(
        attempt.candidates.map(({ provider, modelId, category, httpStatusClass }) => ({
          provider,
          modelId,
          category,
          httpStatusClass,
        })),
        [
          {
            provider: "amazon-bedrock",
            modelId: "openai.gpt-5.6-terra",
            category: "unsupported_api",
            httpStatusClass: undefined,
          },
          { provider: "openai-codex", modelId: "gpt-5.6-terra", category: "model_unsupported", httpStatusClass: "4xx" },
        ],
      );
    }

    const secondaryClassifierAttempts = run.value.attempts
      .filter((attempt) => attempt.stage === "secondary")
      .map(sanitizeClassifierAttempt);
    assert.deepEqual(
      secondaryClassifierAttempts.map((attempt) => [attempt.errorCategory, attempt.candidates.length]),
      [
        ["model_unsupported", 2],
        ["model_unsupported", 2],
      ],
    );
    assert.ok(run.value.attempts.some((attempt) => attempt.errors.join(" ").includes("SENTINEL")));

    const attributes = [];
    const events = [];
    annotateClassifierSpan(
      {
        setAttribute: (name, value) => attributes.push([name, value]),
        addEvent: (name, values) => events.push([name, values]),
      },
      run.summary,
    );
    const attemptEvent = events.find(([name, values]) => name === "router.classifier.attempt" && values.try === 1);
    assert.equal(attemptEvent?.[1].error_category, "model_unsupported");
    assert.equal(attemptEvent?.[1].http_status_class, "4xx");
    assert.equal(attemptEvent?.[1].candidate_count, 2);
    assert.equal(
      attemptEvent?.[1].candidates,
      "amazon-bedrock/openai.gpt-5.6-terra:unsupported_api,openai-codex/gpt-5.6-terra:model_unsupported:4xx",
    );

    const persisted = JSON.stringify({ summary: run.summary, secondaryClassifierAttempts, attributes, events });
    assert.doesNotMatch(persisted, /SENTINEL|sk-live|credential|billing|ChatGPT account/);
  });

  it("drops unknown categories, malformed identifiers, and excess candidates at the boundary", () => {
    const attempt = sanitizeClassifierAttempt({
      stage: "secondary",
      try: 1,
      valid: false,
      errors: ["raw"],
      errorCategory: "credential=secret",
      httpStatusClass: "429 Too Many Requests",
      candidates: [
        { provider: "bad provider\nsecret", modelId: "m", outcome: "failure", category: "auth" },
        { provider: "p", modelId: "m", outcome: "failure", category: "free text", httpStatusClass: "nope" },
        ...Array.from({ length: 20 }, (_, index) => ({
          provider: "p",
          modelId: `m${String(index)}`,
          outcome: "failure",
          category: "server_error",
          httpStatusClass: "5xx",
        })),
      ],
    });
    assert.equal(attempt.errorCategory, "unknown");
    assert.equal(attempt.httpStatusClass, undefined);
    assert.ok(attempt.candidates.length <= 8);
    assert.deepEqual(attempt.candidates[0], { provider: "p", modelId: "m", outcome: "failure", category: "unknown" });
    assert.doesNotMatch(JSON.stringify(attempt), /secret|free text|nope|Too Many/);
  });

  it("enriches an optional span with bounded attributes and events only", () => {
    const attributes = [];
    const events = [];
    const span = {
      setAttribute: (name, value) => attributes.push([name, value]),
      addEvent: (name, values) => events.push([name, values]),
    };
    const summary = classifierInvocationSummary();
    annotateClassifierSpan(span, summary);
    assert.deepEqual(
      attributes.find(([name]) => name === "router.classifier.outcome"),
      ["router.classifier.outcome", "success"],
    );
    assert.deepEqual(
      attributes.find(([name]) => name === "router.classifier.latency_ms"),
      ["router.classifier.latency_ms", 12],
    );
    assert.equal(events.filter(([name]) => name === "router.classifier.attempt").length, 1);
    assert.equal(events.filter(([name]) => name === "router.classifier.completed").length, 1);
    // A successful invocation enforced no deadline, so neither field is exported.
    assert.equal(
      attributes.find(([name]) => name === "router.classifier.deadline_stage"),
      undefined,
    );
    assert.equal(
      attributes.find(([name]) => name === "router.classifier.stage_budget_ms"),
      undefined,
    );
    assert.doesNotMatch(JSON.stringify({ attributes, events }), /prompt|synopsis|credential|error\.message/i);

    const deadlineAttributes = [];
    const deadlineEvents = [];
    annotateClassifierSpan(
      {
        setAttribute: (name, value) => deadlineAttributes.push([name, value]),
        addEvent: (name, values) => deadlineEvents.push([name, values]),
      },
      {
        ...summary,
        outcome: "timeout",
        timedOut: true,
        errorCategory: "deadline",
        deadlineStage: "secondary",
        stageBudgetMs: 15_000,
      },
    );
    assert.deepEqual(
      deadlineAttributes.find(([name]) => name === "router.classifier.deadline_stage"),
      ["router.classifier.deadline_stage", "secondary"],
    );
    assert.deepEqual(
      deadlineAttributes.find(([name]) => name === "router.classifier.stage_budget_ms"),
      ["router.classifier.stage_budget_ms", 15_000],
    );
    const completed = deadlineEvents.find(([name]) => name === "router.classifier.completed");
    assert.equal(completed?.[1]["router.classifier.deadline_stage"], "secondary");
    assert.equal(completed?.[1]["router.classifier.stage_budget_ms"], 15_000);
  });

  it("keeps annotations best-effort when an optional span implementation throws", () => {
    assert.doesNotThrow(() =>
      annotateClassifierSpan(
        {
          setAttribute: () => {
            throw new Error("broken exporter");
          },
          addEvent: () => {
            throw new Error("broken exporter");
          },
        },
        {
          purpose: "fresh_task",
          outcome: "error",
          resolution: "none",
          wallLatencyMs: 1,
          timedOut: false,
          cancelled: false,
          attemptCount: 0,
          completedAttemptCount: 0,
          validAttemptCount: 0,
          stages: [],
          attempts: [],
          errorCategory: "unexpected",
        },
      ),
    );
  });
});

describe("endpoint telemetry fields", () => {
  it("records the weighted effective cost and cache-rate classification", () => {
    assert.deepEqual(
      endpointTelemetryFields(
        {
          provider: "amazon-bedrock",
          costPerMillion: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
        },
        providerWeightFor("amazon-bedrock"),
      ),
      {
        endpointEffectiveCost: 23.7502375,
        appliedProviderWeight: 1.00001,
        providerWeightBasis: "preference",
        cacheWriteClassification: "priced_write",
      },
    );
  });

  it("keeps flat-rate endpoint costs absent without dropping cache classification", () => {
    assert.deepEqual(
      endpointTelemetryFields(
        {
          provider: "github-copilot",
          costPerMillion: { input: 0, output: 0, cacheRead: 1, cacheWrite: 0 },
        },
        providerWeightFor("github-copilot"),
      ),
      { cacheWriteClassification: "no_write_line_item" },
    );
  });
});

describe("attempt token outcomes", () => {
  it("records observed cache-read and cache-write counts independently", () => {
    assert.deepEqual(
      aggregateAttemptTokenCounts([
        { input: 100, output: 20, cacheRead: 80, cacheWrite: 10 },
        { input: 50, output: 5, cacheRead: 40, cacheWrite: 0 },
      ]),
      {
        inputTokens: 150,
        outputTokens: 25,
        cacheReadTokens: 120,
        cacheWriteTokens: 10,
      },
    );
  });

  it("tolerates a missing legacy cache-write count", () => {
    assert.equal(aggregateAttemptTokenCounts([{ input: 1, output: 1, cacheRead: 1 }]).cacheWriteTokens, 0);
  });
});

describe("telemetry aggregates", () => {
  it("computes nearest-rank percentiles and comparable route samples", () => {
    assert.equal(percentile([1, 2, 3, 100], 0.75), 3);
    const outcomes = Array.from({ length: 30 }, (_, index) => ({
      provider: "openai-codex",
      modelId: "gpt-5.6-terra",
      archetype: "median_repository_implementation",
      contextBucket: "multi_file_repository",
      risk: "medium",
      interactivity: "developer_loop",
      languageBucket: "typescript",
      accepted: index < 28,
      modelAndToolCost: index + 1,
      wallTimeMs: (index + 1) * 100,
      humanIntervention: index === 29,
      retried: index >= 28,
    }));
    outcomes.push({ ...outcomes[0], contextBucket: "long_repository" });
    const samples = aggregateRouteSamples(outcomes);
    assert.equal(samples.length, 2);
    const sample = samples.find((candidate) => candidate.contextBucket === "multi_file_repository");
    assert.equal(sample.comparableSamples, 30);
    assert.equal(sample.p50ModelAndToolCost, 15);
    assert.equal(sample.p75ModelAndToolCost, 23);
    assert.equal(sample.p90ModelAndToolCost, 27);
    assert.equal(sample.p50WallTimeMs, 1_500);
    assert.equal(sample.p75WallTimeMs, 2_300);
    assert.equal(sample.p90WallTimeMs, 2_700);
    assert.equal(sample.acceptedRate, 28 / 30);
  });
});

describe("withRouterSpan", () => {
  it("uses optional Symbol registries and parents a span without a static dependency", async () => {
    const runtimeSymbol = Symbol.for("pi.telemetry-otel.runtimeRegistry.v1");
    const activeSymbol = Symbol.for("pi.telemetry-otel.activeSpanContextRegistry.v1");
    const apiSymbol = Symbol.for("opentelemetry.js.api.1");
    const calls = [];
    const span = {
      setAttribute: () => span,
      addEvent: () => span,
      recordException: () => {},
      setStatus: () => span,
      end: () => calls.push("end"),
    };
    globalThis[runtimeSymbol] = new Map([
      [
        "session",
        {
          tracer: {
            startSpan: (name, options, context) => {
              calls.push({ name, options, context });
              return span;
            },
          },
        },
      ],
    ]);
    globalThis[activeSymbol] = new Map([["session", { traceId: "a".repeat(32), spanId: "b".repeat(16) }]]);
    globalThis[apiSymbol] = {
      context: {
        active: () => ({ setValue: (key, value) => ({ key, value }) }),
      },
    };
    try {
      const result = await withRouterSpan("session", "router.route", { mode: "shadow" }, async (activeSpan) => {
        assert.equal(activeSpan, span);
        return 42;
      });
      assert.equal(result, 42);
      assert.equal(calls[0].name, "router.route");
      assert.ok(calls[0].context);
      assert.equal(calls.at(-1), "end");
    } finally {
      delete globalThis[runtimeSymbol];
      delete globalThis[activeSymbol];
      delete globalThis[apiSymbol];
    }
  });

  it("fault-isolates hostile span acquisition, attributes, events, and lifecycle methods", async () => {
    const runtimeSymbol = Symbol.for("pi.telemetry-otel.runtimeRegistry.v1");
    const calls = [];
    try {
      globalThis[runtimeSymbol] = new Map([
        [
          "start-throws",
          {
            tracer: {
              startSpan: () => {
                calls.push("startSpan");
                throw new Error("hostile startSpan");
              },
            },
          },
        ],
      ]);
      assert.equal(
        await withRouterSpan("start-throws", "router.route", {}, (span) => {
          assert.equal(span, undefined);
          return "routed after startSpan failure";
        }),
        "routed after startSpan failure",
      );

      const hostileSpan = {
        setAttribute: () => {
          calls.push("setAttribute");
          throw new Error("hostile setAttribute");
        },
        addEvent: () => {
          calls.push("addEvent");
          throw new Error("hostile addEvent");
        },
        recordException: () => {
          calls.push("recordException");
          throw new Error("hostile recordException");
        },
        setStatus: () => {
          calls.push("setStatus");
          throw new Error("hostile setStatus");
        },
        end: () => {
          calls.push("end");
          throw new Error("hostile end");
        },
      };
      globalThis[runtimeSymbol] = new Map([["methods-throw", { tracer: { startSpan: () => hostileSpan } }]]);
      assert.equal(
        await withRouterSpan("methods-throw", "router.route", {}, (span) => {
          annotateRouterSpan(span, { "router.decision": "ordinary" });
          annotateClassifierSpan(span, {
            purpose: "fresh_task",
            outcome: "success",
            resolution: "classified",
            wallLatencyMs: 1,
            timedOut: false,
            cancelled: false,
            attemptCount: 1,
            completedAttemptCount: 1,
            validAttemptCount: 1,
            stages: [{ stage: "primary", attemptCount: 1, completedAttemptCount: 1, validAttemptCount: 1 }],
            attempts: [{ stage: "primary", try: 1, outcome: "valid" }],
          });
          return "routed after annotation failure";
        }),
        "routed after annotation failure",
      );

      const routerError = new Error("real router failure");
      await assert.rejects(
        withRouterSpan("methods-throw", "router.route", {}, () => {
          throw routerError;
        }),
        (error) => error === routerError,
      );
      for (const method of ["startSpan", "setAttribute", "addEvent", "recordException", "setStatus", "end"]) {
        assert.ok(calls.includes(method), `${method} was not exercised`);
      }
    } finally {
      delete globalThis[runtimeSymbol];
    }
  });

  it("no-ops cleanly when the companion telemetry extension is absent", async () => {
    assert.equal(await withRouterSpan("missing", "router.route", {}, (span) => span ?? "no span"), "no span");
  });

  it("survives a tracer whose methods reject asynchronously under strict unhandled-rejection semantics", async () => {
    // A rejected telemetry thenable that nobody consumes terminates the process under Node's default
    // policy, and it settles after the routed operation has already returned. Only a real child
    // process with --unhandled-rejections=strict can prove the process stays healthy, so the probe
    // runs there rather than behind an in-process listener that would itself defuse the policy.
    const telemetryModule = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "telemetry.ts")).href;
    const probe = [
      `const telemetry = await import(${JSON.stringify(telemetryModule)});`,
      `const reject = () => Promise.reject(new Error("hostile async telemetry"));`,
      `const asyncSpan = { setAttribute: reject, addEvent: reject, recordException: reject, setStatus: reject, end: reject };`,
      `globalThis[Symbol.for("pi.telemetry-otel.runtimeRegistry.v1")] = new Map([`,
      `  ["async-span", { tracer: { startSpan: () => asyncSpan } }],`,
      `  ["async-start", { tracer: { startSpan: reject } }],`,
      `]);`,
      `const summary = ${JSON.stringify(classifierInvocationSummary())};`,
      `const routed = await telemetry.withRouterSpan("async-span", "router.route", { "router.mode": "active" }, (span) => {`,
      `  telemetry.annotateRouterSpan(span, { "router.decision": "ordinary" });`,
      `  telemetry.annotateClassifierSpan(span, summary);`,
      `  return "routed";`,
      `});`,
      `const startRejected = await telemetry.withRouterSpan("async-start", "router.route", {}, (span) =>`,
      `  span === undefined ? "no span" : "unusable span leaked",`,
      `);`,
      `let propagated = "swallowed";`,
      `try {`,
      `  await telemetry.withRouterSpan("async-span", "router.route", {}, () => {`,
      `    throw new Error("real router failure");`,
      `  });`,
      `} catch (error) {`,
      `  propagated = error.message;`,
      `}`,
      `await new Promise((resolve) => setTimeout(resolve, 50));`,
      `console.log(JSON.stringify({ routed, startRejected, propagated }));`,
    ].join("\n");
    const { stdout } = await execute(process.execPath, [
      "--unhandled-rejections=strict",
      "--input-type=module",
      "-e",
      probe,
    ]);
    assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)), {
      routed: "routed",
      startRejected: "no span",
      propagated: "real router failure",
    });
  });
});
