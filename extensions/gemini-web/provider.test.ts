import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { buildPrompt, createProvider } from "./index.ts";
import { ensureProfile, loadCatalog, saveCatalog } from "./profile.ts";
import type { Profile } from "./profile.ts";

const request = normalizeContext({
  systemPrompt: "Keep it short",
  messages: [{ role: "user", content: "Hello 世界", timestamp: 1 }],
});

async function catalog(t: TestContext): Promise<Profile> {
  const home = await mkdtemp(join(tmpdir(), "pi-gemini-web-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profile = { home, browserData: join(home, "browser-profile"), catalog: join(home, "models.json") };
  await ensureProfile(profile);
  await saveCatalog(profile, [{ id: "pro", label: "Pro" }]);
  return profile;
}

function optIn(t: TestContext, value: string): void {
  const previous = process.env.PI_GEMINI_WEB_ALLOW_SAVED_CHATS;
  process.env.PI_GEMINI_WEB_ALLOW_SAVED_CHATS = value;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_GEMINI_WEB_ALLOW_SAVED_CHATS;
    else process.env.PI_GEMINI_WEB_ALLOW_SAVED_CHATS = previous;
  });
}

await test("catalog is owner-only and ignores unsafe permissions or duplicate ids", async (t) => {
  const profile = await catalog(t);
  assert.equal((await stat(profile.browserData)).mode & 0o777, 0o700);
  assert.equal((await stat(profile.catalog)).mode & 0o777, 0o600);
  assert.deepEqual(loadCatalog(profile), [{ id: "pro", label: "Pro" }]);
  await chmod(profile.catalog, 0o644);
  assert.deepEqual(loadCatalog(profile), []);
  await saveCatalog(profile, [
    { id: "pro", label: "Pro" },
    { id: "pro", label: "Different" },
  ]);
  assert.deepEqual(loadCatalog(profile), []);
});

await test("replays current instructions and Unicode user text; rejects images", () => {
  assert.match(buildPrompt(request), /Keep it short.*Hello 世界/u);
  assert.throws(
    () =>
      buildPrompt(
        normalizeContext({
          messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "x" }], timestamp: 1 }],
        }),
      ),
    /cannot send images/u,
  );
});

await test("selected mode and replaced payload reach the browser and a final reply becomes Pi events", async (t) => {
  optIn(t, "1");
  const profile = await catalog(t);
  const provider = createProvider({
    profile,
    send: (value, id, prompt, submitted) => {
      assert.equal(value, profile);
      assert.equal(id, "pro");
      assert.equal(prompt, "rewritten");
      submitted();
      return Promise.resolve("Hello 世界");
    },
  });
  const model = provider.getModels()[0];
  assert.ok(model);
  const stream = provider.streamSimple(model, request, { onPayload: () => "rewritten" });
  const kinds = [];
  for await (const event of stream) kinds.push(event.type);
  assert.deepEqual(kinds, ["start", "text_start", "text_delta", "text_end", "done"]);
  const result = await stream.result();
  assert.deepEqual(result.content, [{ type: "text", text: "Hello 世界" }]);
  assert.equal(result.usage.totalTokens, 0);
});

await test("saved-chat opt-in is checked before any browser action", async (t) => {
  optIn(t, "0");
  const profile = await catalog(t);
  const send = t.mock.fn(() => Promise.resolve("unexpected"));
  const provider = createProvider({ profile, send });
  const model = provider.getModels()[0];
  assert.ok(model);
  const failed = await provider.streamSimple(model, request).result();
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage ?? "", /ALLOW_SAVED_CHATS/u);
  assert.equal(send.mock.callCount(), 0);
});

await test("an in-flight cancellation terminates once without returning stale text", async (t) => {
  optIn(t, "1");
  const profile = await catalog(t);
  const controller = new AbortController();
  const provider = createProvider({
    profile,
    send: (_profile, _id, _prompt, submitted) => {
      submitted();
      controller.abort();
      return Promise.resolve("must not be returned");
    },
  });
  const model = provider.getModels()[0];
  assert.ok(model);
  const stream = provider.streamSimple(model, request, { signal: controller.signal });
  const kinds = [];
  for await (const event of stream) kinds.push(event.type);
  assert.deepEqual(kinds, ["start", "error"]);
  const result = await stream.result();
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(result.content, []);
});
