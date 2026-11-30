import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { GEMINI_APP } from "./profile.ts";
import { openApp, readModes, submitPrompt } from "./web.ts";

const FIXTURE = `<!doctype html>
<button aria-label="Google Account: Fixture account">Account</button>
<button id="picker" data-test-id="bard-mode-menu-button">Fast</button>
<div id="modes" hidden>
  <button data-test-id="bard-mode-option-fast">Fast</button>
  <button data-test-id="bard-mode-option-pro">Pro<br>Complex tasks</button>
  <button data-test-id="bard-mode-option-unavailable" disabled>Unavailable</button>
</div>
<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
<button id="send" aria-label="Send message">Send</button>
<script>
  const get = (id) => document.getElementById(id);
  get('picker').onclick = () => { get('modes').hidden = false; };
  for (const row of get('modes').querySelectorAll('button')) {
    row.onclick = () => { get('picker').textContent = row.innerText.split('\\n')[0]; get('modes').hidden = true; };
  }
  get('send').onclick = () => {
    const mode = get('picker').textContent;
    const prompt = document.querySelector('.ql-editor').innerText;
    const answer = document.createElement('model-response');
    answer.innerHTML = '<div class="markdown-main-panel">Partial</div><button aria-label="Stop response">Stop</button>';
    document.body.append(answer);
    setTimeout(() => {
      answer.querySelector('div').textContent = mode + ': ' + prompt;
      answer.querySelector('button').remove();
      const copy = document.createElement('button');
      copy.setAttribute('aria-label', 'Copy');
      copy.textContent = 'Copy';
      answer.append(copy);
    }, 200);
  };
</script>`;

await test(
  "Chromium verifies the account, selects the requested mode, and waits for completed text",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-gemini-web-browser-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const browser = await chromium.launchPersistentContext(directory, {
      executablePath: chromium.executablePath(),
      headless: true,
      chromiumSandbox: true,
    });
    try {
      const page = browser.pages()[0] ?? (await browser.newPage());
      await page.route("**/*", (route) =>
        route.request().url() === GEMINI_APP
          ? route.fulfill({ contentType: "text/html", body: FIXTURE })
          : route.abort(),
      );
      await openApp(page);
      assert.deepEqual(await readModes(page), [
        { id: "fast", label: "Fast" },
        { id: "pro", label: "Pro" },
      ]);
      await page.reload();
      let submitted = 0;
      await assert.rejects(
        submitPrompt(page, "unavailable", "Not sent", () => {
          submitted++;
        }),
        /no longer selectable/u,
      );
      assert.equal(submitted, 0);
      await page.reload();
      const text = await submitPrompt(page, "pro", "Hello 世界", () => {
        submitted++;
      });
      assert.equal(text, "Pro: Hello 世界");
      assert.equal(submitted, 1);
    } finally {
      await browser.close();
    }
  },
);

await test("a guest page with a composer is not treated as authenticated", { timeout: 30_000 }, async () => {
  const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(250);
    await page.route(GEMINI_APP, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: FIXTURE.replace(/<button aria-label="Google Account:[^<]+<\/button>/u, ""),
      }),
    );
    await assert.rejects(openApp(page), /could not verify a signed-in account/u);
  } finally {
    await browser.close();
  }
});
