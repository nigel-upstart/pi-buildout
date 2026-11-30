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

const codex = "openai-codex";
const modelId = "fixture";
const entryType = "codex-fast-service-tier";
const baseUrl = "https://codex-fast.invalid";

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
function sample(reportedServiceTier) {
  return { provider: codex, model: modelId, requestedServiceTier: "priority", reportedServiceTier };
}

test("real Pi writes one Fast sample per selection and preserves the provider-reported tier", async (t) => {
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
    baseUrl,
    apiKey: `fixture.${claims.toString("base64")}.fixture`,
    models: [model],
  });
  runtime.registerProvider("fixture-openai", {
    api: "openai-responses",
    baseUrl,
    apiKey: "fixture",
    models: [model],
  });
  const fastModel = runtime.getModel(codex, modelId);
  const otherModel = runtime.getModel("fixture-openai", modelId);
  assert.ok(fastModel && otherModel);

  /** @type {unknown[]} */
  const requestedTiers = [];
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
    const tier = ["default", "priority", "default", undefined, "priority"][requestedTiers.length - 1];
    return streamResponse(tier, requestedTiers.length === 5 ? "response.done" : "response.completed");
  };
  t.mock.method(globalThis, "fetch", mockFetch);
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
  await session.bindExtensions({});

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
  await session.setModel(otherModel);
  await session.setModel(fastModel);
  await prompt();
  assert.deepEqual(await samples(), [sample("default"), sample(null), sample("priority")]);
  assert.deepEqual(requestedTiers, ["priority", "priority", undefined, "priority", "priority"]);
});
