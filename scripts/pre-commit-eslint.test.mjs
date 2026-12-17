import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { ESLint } from "eslint";

const root = resolve(import.meta.dirname, "..");
const modules = join(root, "node_modules");
const vendored = "extensions/otel/src/example.ts";
// Use another root ESLint ignore to simulate an ignored file handed to the hook.
const otherIgnored = "pi-overlay/versions/example.mjs";

function lintStagedFile(t, path) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-eslint-hook-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const config of ["lefthook.yml", "eslint.config.mjs"]) {
    copyFileSync(join(root, config), join(cwd, config));
  }
  symlinkSync(modules, join(cwd, "node_modules"), "junction");
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), "export const example = true;\n");

  // The temporary index must stay isolated even when tests run from a Git hook.
  const env = { ...process.env };
  for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).trim().split("\n")) {
    delete env[name];
  }
  const options = { cwd, env, encoding: "utf8", timeout: 30_000 };
  execFileSync("git", ["init", "--quiet"], options);
  execFileSync("git", ["add", "--force", "--", path], options);
  const result = spawnSync(
    join(modules, ".bin", "lefthook"),
    ["run", "pre-commit", "--job", "eslint", "--colors", "off", "--no-auto-install"],
    options,
  );
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

test("pre-commit ESLint skips staged OTel files that the root config ignores", async (t) => {
  assert.equal(await new ESLint({ cwd: root }).isPathIgnored(vendored), true);
  const { status, output } = lintStagedFile(t, vendored);
  assert.equal(status, 0, output);
  assert.doesNotMatch(output, /File ignored/i);
});

test("pre-commit ESLint fails on ignored-file warnings outside vendored OTel", (t) => {
  const { status, output } = lintStagedFile(t, otherIgnored);
  assert.equal(status, 1, output);
  assert.match(output, /File ignored/i);
});
