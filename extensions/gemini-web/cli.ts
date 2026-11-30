import { spawn } from "node:child_process";
import { configuredProfile, ensureProfile, GEMINI_APP, GeminiWebError, saveCatalog } from "./profile.ts";
import type { Profile } from "./profile.ts";
import { browserExecutable, discoverModes } from "./web.ts";

async function interactiveLogin(profile: Profile): Promise<void> {
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new GeminiWebError(
      "Login needs a display. Use your approved remote desktop or forwarded display on this Linux host (see README).",
    );
  }
  await ensureProfile(profile);
  console.info("Sign in to Gemini with your work account, complete Okta/MFA, then quit this browser completely.");
  // Launch a normal browser for login: no automation, no DevTools listener, and no credential handling in Node.
  const browser = spawn(
    browserExecutable(),
    [
      `--user-data-dir=${profile.browserData}`,
      "--no-first-run",
      "--disable-background-mode",
      "--new-window",
      GEMINI_APP,
    ],
    { stdio: "ignore" },
  );
  const code = await new Promise<number | null>((resolve, reject) => {
    browser.once("exit", resolve);
    browser.once("error", () => {
      reject(new GeminiWebError("Could not start the browser. Install Chromium or set PI_GEMINI_WEB_BROWSER."));
    });
  });
  if (code !== 0)
    throw new GeminiWebError("The sign-in browser exited unsuccessfully. Check display access and the profile lock.");
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (process.argv.length !== 3 || (cmd !== "login" && cmd !== "models")) {
    throw new GeminiWebError("Usage: node cli.ts login | models");
  }
  const profile = configuredProfile();
  if (cmd === "login") await interactiveLogin(profile);
  const modes = await discoverModes(profile);
  await saveCatalog(profile, modes);
  for (const { id, label } of modes) console.info(`gemini-web/${id}\t${label}`);
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof GeminiWebError ? error.message : "Could not access Gemini Web setup or its private profile.",
  );
  process.exitCode = 1;
}
