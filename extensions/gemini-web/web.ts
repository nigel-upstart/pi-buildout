import { isAbsolute } from "node:path";
import { chromium } from "playwright";
import type { Locator, Page } from "playwright";
import { APP_ORIGIN, ensureProfile, GEMINI_APP, GeminiWebError, SETUP_HINT, validMode } from "./profile.ts";
import type { Mode, Profile } from "./profile.ts";

const UI_TIMEOUT = 15_000;
const REPLY_TIMEOUT = 150_000;
const PICKER = '[data-test-id="bard-mode-menu-button"], button[aria-label="Change model"]';
const MODE_PREFIX = "bard-mode-option-";
const MODE_ROWS = `button[data-test-id^="${MODE_PREFIX}"]:visible`;
const COMPOSER = 'rich-textarea [contenteditable="true"]:visible, .ql-editor[contenteditable="true"]:visible';
const SEND = 'button[aria-label="Send message"]:visible, button[aria-label="Send"]:visible, button.send-button:visible';
const STOP = 'button[aria-label="Stop response"], button[aria-label="Stop generating"], button.stop-button';
const ANSWER = "model-response";
const ANSWER_TEXT = ".markdown-main-panel, .model-response-text";
const COPY =
  'button[aria-label="Copy"], button[aria-label="Copy response"], button[mattooltip="Copy"], button[data-test-id="copy-button"]';
const ACCOUNT = '[aria-label^="Google Account:"]:visible, [aria-label^="Google Account,"]:visible';

export function browserExecutable(): string {
  const override = process.env.PI_GEMINI_WEB_BROWSER;
  if (override !== undefined && !isAbsolute(override))
    throw new GeminiWebError("PI_GEMINI_WEB_BROWSER must be an absolute browser executable path.");
  return override ?? chromium.executablePath();
}

function assertGemini(page: Page): void {
  const url = new URL(page.url());
  if (url.origin !== APP_ORIGIN || !/^\/(?:u\/\d+\/)?app(?:\/|$)/u.test(url.pathname)) {
    throw new GeminiWebError(`Gemini Web redirected away from the app. Sign in again if prompted. ${SETUP_HINT}`);
  }
}

export async function openApp(page: Page): Promise<void> {
  await page.goto(GEMINI_APP, { waitUntil: "domcontentloaded" });
  assertGemini(page);
  try {
    await page.locator(ACCOUNT).first().waitFor({ state: "visible" });
  } catch {
    throw new GeminiWebError(
      `Gemini Web could not verify a signed-in account. Check SSO, account access, and English UI. ${SETUP_HINT}`,
    );
  }
}

async function withBrowser<T>(profile: Profile, run: (page: Page) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  await ensureProfile(profile);
  signal?.throwIfAborted();
  const context = await chromium
    .launchPersistentContext(profile.browserData, {
      executablePath: browserExecutable(),
      chromiumSandbox: true,
      headless: process.env.PI_GEMINI_WEB_HEADED !== "1",
      locale: "en-US",
      timeout: UI_TIMEOUT,
      acceptDownloads: false,
    })
    .catch(() => {
      throw new GeminiWebError(
        "Could not launch the Gemini browser. Install Chromium (including Linux dependencies) and close other processes using this profile.",
      );
    });
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= context.close().catch(() => undefined));
  const abort = () => {
    void close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultTimeout(UI_TIMEOUT);
    await openApp(page);
    const result = await run(page);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof GeminiWebError) throw error;
    // Playwright errors can include the prompt or the SSO URL. Never forward them to Pi or the terminal.
    throw new GeminiWebError(
      "Gemini Web UI did not respond as expected. Check for a login prompt, modal, quota limit, or a changed UI.",
    );
  } finally {
    signal?.removeEventListener("abort", abort);
    await close();
  }
}

async function readModeRow(row: Locator): Promise<Mode | undefined> {
  if (!(await row.isEnabled())) return undefined;
  const id = (await row.getAttribute("data-test-id"))?.slice(MODE_PREFIX.length);
  // The button has a title followed by a secondary capability description.
  const label = (await row.innerText())
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  const mode = { id, label };
  return validMode(mode) ? mode : undefined;
}

export async function readModes(page: Page): Promise<Mode[]> {
  assertGemini(page);
  try {
    await page.locator(`:is(${PICKER}):visible`).first().click();
    await page.locator(MODE_ROWS).first().waitFor({ state: "visible" });
  } catch {
    throw new GeminiWebError(
      "Could not find the Gemini model picker. Verify the account has model selection and uses the English Gemini UI.",
    );
  }
  const rows = await Promise.all((await page.locator(MODE_ROWS).all()).map(readModeRow));
  const modes = rows.filter((row) => row !== undefined);
  if (
    modes.length === 0 ||
    new Set(modes.map(({ id }) => id)).size !== modes.length ||
    new Set(modes.map(({ label }) => label)).size !== modes.length
  ) {
    throw new GeminiWebError("Gemini Web model picker has no unambiguous, selectable modes.");
  }
  return modes;
}

export async function discoverModes(profile: Profile): Promise<Mode[]> {
  return withBrowser(profile, readModes);
}

async function selectMode(page: Page, id: string): Promise<void> {
  const mode = (await readModes(page)).find((candidate) => candidate.id === id);
  if (!mode)
    throw new GeminiWebError("That Gemini Web mode is no longer selectable. Run `node cli.ts models` and reload Pi.");
  await page.locator(`button[data-test-id="${MODE_PREFIX}${mode.id}"]:visible`).click();
  try {
    await page.waitForFunction(
      ({ selector, label }) => {
        const trigger = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(
          (element) => element.getClientRects().length > 0,
        );
        return trigger?.innerText.split("\n").some((line) => line.trim() === label);
      },
      { selector: PICKER, label: mode.label },
      { timeout: UI_TIMEOUT },
    );
  } catch {
    throw new GeminiWebError("Gemini did not confirm the requested mode in its picker. No prompt was submitted.");
  }
}

export async function submitPrompt(page: Page, mode: string, prompt: string, onSubmitted: () => void): Promise<string> {
  await selectMode(page, mode);
  assertGemini(page);
  // We replay the Pi transcript into a fresh chat, never into one of the user's existing threads.
  if (!/^\/(?:u\/\d+\/)?app\/?$/u.test(new URL(page.url()).pathname) || (await page.locator(ANSWER).count())) {
    throw new GeminiWebError("Gemini Web did not open a fresh chat. No prompt was submitted.");
  }
  await page.locator(ACCOUNT).first().waitFor({ state: "visible" });
  await page.locator(COMPOSER).first().fill(prompt);
  assertGemini(page);
  await page.locator(SEND).first().click();
  onSubmitted();
  try {
    await page.waitForFunction(
      ({ answer, copy, stop }) => {
        const buttons = Array.from(document.querySelectorAll<HTMLElement>(stop));
        const actions = Array.from(document.querySelectorAll<HTMLElement>(`${answer} :is(${copy})`));
        return (
          !buttons.some((element) => element.getClientRects().length) &&
          actions.some(
            (element) => element.getClientRects().length && !element.matches(":disabled, [aria-disabled=true]"),
          )
        );
      },
      { answer: ANSWER, copy: COPY, stop: STOP },
      { timeout: REPLY_TIMEOUT },
    );
  } catch {
    throw new GeminiWebError(
      "Gemini Web did not expose a completed reply. Check the site for an interruption or quota limit before retrying.",
    );
  }
  assertGemini(page);
  const text = (await page.locator(ANSWER).last().locator(ANSWER_TEXT).last().innerText()).trim();
  if (!text) throw new GeminiWebError("Gemini Web returned no readable text.");
  return text;
}

export async function generate(
  profile: Profile,
  mode: string,
  prompt: string,
  onSubmitted: () => void,
  signal?: AbortSignal,
): Promise<string> {
  return withBrowser(profile, (page) => submitPrompt(page, mode, prompt, onSubmitted), signal);
}
