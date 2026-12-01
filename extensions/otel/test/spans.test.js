// Modified from upstream pi-otel 0.3.0: the legacy/genai span-naming
// comparison tests are replaced by tests that pin the single GenAI span model
// and the exact `pi.*` attributes it carries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SpanKind } from "@opentelemetry/api";
import { SpanTracker } from "../dist/spans.js";

// Minimal recording tracer — SpanTracker only needs startSpan + the handful of
// Span methods below, so no SDK / exporter is pulled in.
function recordingTracer() {
  const spans = [];
  return {
    spans,
    startSpan(name, opts) {
      const rec = {
        name,
        kind: opts?.kind,
        attributes: { ...(opts?.attributes ?? {}) },
      };
      spans.push(rec);
      return {
        setAttribute(k, v) {
          rec.attributes[k] = v;
        },
        setStatus() {},
        addEvent() {},
        end() {},
        spanContext: () => ({
          traceId: "0".repeat(32),
          spanId: "0".repeat(16),
        }),
      };
    },
  };
}

function run(provider = "openai", extraOpts = {}) {
  const tracer = recordingTracer();
  const tracker = new SpanTracker({
    tracer,
    captureContent: "metadata_only",
    cwd: "/tmp/wd",
    sessionId: () => "sess-1",
    ...extraOpts,
  });
  tracker.startInteraction("hello");
  tracker.startTurn(0);
  tracker.startLlmRequest("claude-sonnet-4", provider);
  tracker.startTool("call-1", "bash", { cmd: "ls" });
  tracker.endTool("call-1", { isError: false });
  tracker.endLlmRequest();
  tracker.endTurn();
  tracker.endInteraction();
  return tracer.spans;
}

const OP = "gen_ai.operation.name";
const PROVIDER = "gen_ai.provider.name";

test("spans carry GenAI names, operation.name and the spec SpanKind", () => {
  const [interaction, turn, llm, tool] = run();
  assert.equal(interaction.name, "invoke_agent pi");
  assert.equal(interaction.attributes[OP], "invoke_agent");
  assert.equal(interaction.attributes["gen_ai.agent.name"], "pi");
  assert.equal(interaction.kind, SpanKind.INTERNAL);

  // pi.turn has no spec equivalent — unchanged vendor span.
  assert.equal(turn.name, "pi.turn");
  assert.equal(turn.kind, undefined);
  assert.equal(turn.attributes[OP], undefined);

  assert.equal(llm.name, "chat claude-sonnet-4");
  assert.equal(llm.attributes[OP], "chat");
  assert.equal(llm.kind, SpanKind.CLIENT);
  assert.equal(llm.attributes[PROVIDER], "openai");

  assert.equal(tool.name, "execute_tool bash");
  assert.equal(tool.attributes[OP], "execute_tool");
  assert.equal(tool.kind, SpanKind.INTERNAL);
  // Provider metadata is chat-only — never on agent/turn/tool spans.
  assert.equal(interaction.attributes[PROVIDER], undefined);
  assert.equal(turn.attributes[PROVIDER], undefined);
  assert.equal(tool.attributes[PROVIDER], undefined);
});

test("the removed pi.interaction / pi.llm_request / pi.tool.* span names are never emitted", () => {
  // A caller still passing the removed option must not resurrect them.
  for (const extraOpts of [{}, { spanNaming: "legacy" }]) {
    const names = run("openai", extraOpts).map((s) => s.name);
    assert.deepEqual(names, [
      "invoke_agent pi",
      "pi.turn",
      "chat claude-sonnet-4",
      "execute_tool bash",
    ]);
  }
});

test("chat span falls back to bare operation name when the model is unknown", () => {
  const tracer = recordingTracer();
  const tracker = new SpanTracker({
    tracer,
    captureContent: "metadata_only",
    cwd: "/tmp/wd",
    sessionId: () => undefined,
  });
  tracker.startInteraction("hi");
  tracker.startLlmRequest(undefined);
  assert.equal(tracer.spans[1].name, "chat");
  assert.equal(tracer.spans[1].attributes[OP], "chat");
  assert.equal(tracer.spans[1].kind, SpanKind.CLIENT);
});

test("pi.* attributes are unchanged by the span-naming removal", () => {
  // Expected values were captured from the pre-removal tracker, where `legacy`
  // and `genai` modes emitted identical pi.* attributes. Removing the mode
  // changes span names and kinds only; every pi.* key and value stays.
  const tracer = recordingTracer();
  const tracker = new SpanTracker({
    tracer,
    captureContent: "full",
    cwd: "/tmp/wd",
    sessionId: () => "sess-1",
  });
  tracker.startInteraction("hello");
  tracker.startTurn(0);
  tracker.noteUserMessage("hello");
  tracker.startLlmRequest("claude-sonnet-4", "anthropic");
  tracker.noteAssistantMessage({
    provider: "anthropic",
    model: "claude-sonnet-4",
    content: "ok",
  });
  tracker.startTool("call-1", "bash", { cmd: "ls" });
  tracker.endTool("call-1", { isError: false, result: "out" });
  tracker.endLlmRequest();
  tracker.endTurn();
  tracker.endInteraction();

  const piAttrs = (s) =>
    Object.fromEntries(
      Object.entries(s.attributes)
        .filter(([k]) => k.startsWith("pi."))
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  assert.deepEqual(tracer.spans.map(piAttrs), [
    {
      "pi.cwd": "/tmp/wd",
      "pi.session.id": "sess-1",
      "pi.tool_count": 1,
      "pi.turn_count": 1,
      "pi.user_prompt": "hello",
      "pi.user_prompt_length": 5,
    },
    { "pi.cwd": "/tmp/wd", "pi.session.id": "sess-1", "pi.turn_index": 0 },
    { "pi.cwd": "/tmp/wd", "pi.session.id": "sess-1" },
    {
      "pi.cwd": "/tmp/wd",
      "pi.session.id": "sess-1",
      "pi.tool.call_id": "call-1",
      "pi.tool.input": '{"cmd":"ls"}',
      "pi.tool.is_error": false,
      "pi.tool.name": "bash",
      "pi.tool.output": "out",
    },
  ]);
});

// --- gen_ai.provider.name (chat spans only) -------------------------------

function newTracker(captureContent = "metadata_only") {
  const tracer = recordingTracer();
  const tracker = new SpanTracker({
    tracer,
    captureContent,
    cwd: "/tmp/wd",
    sessionId: () => "sess-1",
  });
  return { tracer, tracker };
}

test("provider normalization: aliases, canonical/custom passthrough, trimming, prototype-safe keys", () => {
  const cases = [
    ["amazon-bedrock", "aws.bedrock"],
    ["azure-openai-responses", "azure.ai.openai"],
    ["google", "gcp.gemini"],
    ["google-vertex", "gcp.vertex_ai"],
    ["kimi-coding", "moonshot_ai"],
    ["moonshotai", "moonshot_ai"],
    ["moonshotai-cn", "moonshot_ai"],
    ["mistral", "mistral_ai"],
    ["xai", "x_ai"],
    ["openai-codex", "openai"],
    ["openai", "openai"],
    ["some-custom-provider", "some-custom-provider"],
    ["openrouter", "openrouter"],
    ["  mistral  ", "mistral_ai"],
    ["__proto__", "__proto__"],
    ["constructor", "constructor"],
    ["toString", "toString"],
    [undefined, undefined],
    [null, undefined],
    [42, undefined],
    ["", undefined],
    ["   ", undefined],
  ];

  for (const [input, expected] of cases) {
    const { tracer, tracker } = newTracker();
    tracker.startInteraction("hi");
    tracker.startLlmRequest("m", input);
    assert.equal(
      tracer.spans[1].attributes[PROVIDER],
      expected,
      `normalize(${JSON.stringify(input)})`,
    );
    assert.equal(
      Object.hasOwn(tracer.spans[1].attributes, PROVIDER),
      expected !== undefined,
    );
    assert.equal(tracer.spans[1].attributes["gen_ai.system"], "pi");
  }
});

test("provider set at span creation from the request-start value", () => {
  const { tracer, tracker } = newTracker();
  tracker.startInteraction("hi");
  tracker.startLlmRequest("claude-sonnet-4", "anthropic");
  assert.equal(tracer.spans[1].attributes[PROVIDER], "anthropic");
});

test("response provider corrects/fills the request-start value before the metadata_only early return", () => {
  const { tracer, tracker } = newTracker("metadata_only");
  tracker.startInteraction("hi");
  tracker.startLlmRequest("m", "openai");
  tracker.noteAssistantMessage({ provider: "anthropic", content: "hi" });
  assert.equal(
    tracer.spans[1].attributes[PROVIDER],
    "anthropic",
    "response provider must correct the request-start guess even under metadata_only",
  );
});

test("response provider fills an absent request-start value", () => {
  const { tracer, tracker } = newTracker();
  tracker.startInteraction("hi");
  tracker.startLlmRequest("m"); // no provider known at request start
  assert.equal(tracer.spans[1].attributes[PROVIDER], undefined);
  tracker.noteAssistantMessage({ provider: "mistral", content: "hi" });
  assert.equal(tracer.spans[1].attributes[PROVIDER], "mistral_ai");
});

test("absent/non-string/blank response provider preserves the known request-start value", () => {
  for (const badResponseProvider of [undefined, null, 42, {}, [], "", "   "]) {
    const { tracer, tracker } = newTracker();
    tracker.startInteraction("hi");
    tracker.startLlmRequest("m", "openai");
    tracker.noteAssistantMessage({
      provider: badResponseProvider,
      content: "hi",
    });
    assert.equal(
      tracer.spans[1].attributes[PROVIDER],
      "openai",
      `bad response provider ${JSON.stringify(badResponseProvider)} must not clobber request-start value`,
    );
  }
});

test("neither request-start nor response provider known: attribute is omitted entirely", () => {
  const { tracer, tracker } = newTracker();
  tracker.startInteraction("hi");
  tracker.startLlmRequest("m"); // no provider
  tracker.noteAssistantMessage({ content: "hi" }); // no provider
  assert.equal("gen_ai.provider.name" in tracer.spans[1].attributes, false);
});

test("provider is set without any naming option, and a removed legacy option cannot suppress it", () => {
  for (const removedOption of [false, true]) {
    const tracer = recordingTracer();
    const opts = {
      tracer,
      captureContent: "metadata_only",
      cwd: "/tmp/wd",
      sessionId: () => "sess-1",
    };
    if (removedOption) opts.spanNaming = "legacy";
    const tracker = new SpanTracker(opts);
    tracker.startInteraction("hi");
    tracker.startLlmRequest("m", "openai");
    assert.equal(tracer.spans[1].attributes[PROVIDER], "openai");
    tracker.noteAssistantMessage({ provider: "anthropic", content: "hi" });
    assert.equal(tracer.spans[1].attributes[PROVIDER], "anthropic");
  }
});

test("provider metadata never appears on interaction, turn, or tool spans", () => {
  const { tracer, tracker } = newTracker();
  tracker.startInteraction("hi");
  tracker.startTurn(0);
  tracker.startLlmRequest("m", "openai");
  tracker.startTool("call-1", "bash", { cmd: "ls" });
  tracker.endTool("call-1", { isError: false });
  tracker.noteAssistantMessage({ provider: "anthropic", content: "hi" });
  tracker.endLlmRequest();
  tracker.endTurn();
  tracker.endInteraction();
  const [interaction, turn, llm, tool] = tracer.spans;
  assert.equal(llm.attributes[PROVIDER], "anthropic");
  for (const s of [interaction, turn, tool]) {
    assert.equal(
      s.attributes[PROVIDER],
      undefined,
      `${s.name} must not carry provider`,
    );
  }
});

test("provider never caches across successive LLM requests: switch and unknown-after-known", () => {
  const { tracer, tracker } = newTracker();
  tracker.startInteraction("hi");

  tracker.startLlmRequest("m1", "openai");
  tracker.noteAssistantMessage({ content: "r1" }); // no response provider
  tracker.endLlmRequest();

  tracker.startLlmRequest("m2", "anthropic");
  tracker.noteAssistantMessage({ content: "r2" });
  tracker.endLlmRequest();

  tracker.startLlmRequest("m3"); // unknown request provider after two known ones
  tracker.noteAssistantMessage({ content: "r3" });
  tracker.endLlmRequest();

  const llmSpans = tracer.spans.filter((s) => s.attributes[OP] === "chat");
  assert.equal(llmSpans.length, 3);
  assert.equal(llmSpans[0].attributes[PROVIDER], "openai");
  assert.equal(llmSpans[1].attributes[PROVIDER], "anthropic");
  assert.equal(
    "gen_ai.provider.name" in llmSpans[2].attributes,
    false,
    "third request must not inherit the previous request's provider",
  );
});

test("an LLM request that errors before any response preserves the request-start provider", () => {
  const { tracer, tracker } = newTracker();
  tracker.startInteraction("hi");
  tracker.startLlmRequest("m", "openai");
  // No noteAssistantMessage() call — request failed before a response arrived.
  tracker.endLlmRequest(new Error("boom"));
  assert.equal(tracer.spans[1].attributes[PROVIDER], "openai");
});

test("provider metadata is present across capture modes (metadata_only, no_tool_content, full)", () => {
  for (const captureContent of ["metadata_only", "no_tool_content", "full"]) {
    const { tracer, tracker } = newTracker(captureContent);
    tracker.startInteraction("hi");
    tracker.startLlmRequest("m", "openai");
    tracker.noteAssistantMessage({ provider: "anthropic", content: "hi" });
    assert.equal(
      tracer.spans[1].attributes[PROVIDER],
      "anthropic",
      `captureContent=${captureContent}`,
    );
  }
});
