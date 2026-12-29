import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installedPiPackages, isSupportedPi, lockstepPackages, SUPPORTED_RANGE } from "./pi-contract-canary.mjs";

test("the canary treats exactly >=1.11.0 <2.0.0 releases as supported", () => {
  assert.equal(SUPPORTED_RANGE, ">=1.11.0 <2.0.0");
  for (const version of ["1.11.0", "1.11.1", "1.12.0", "1.11.0+build.1", "1.99.12"])
    assert.equal(isSupportedPi(version), true, version);
  // A future 2.x latest is an unsupported-upgrade investigation, never a silent support expansion.
  for (const version of [
    "1.10.0",
    "1.9.1",
    "1.2.0",
    "1.1.9",
    "1.0.3",
    "0.87.1",
    "2.0.0",
    "2.1.0",
    "1.11.0-rc.1",
    "1.12.0-rc.1",
    "1.011.0",
    "1.11.0+..",
    "1.11",
    "latest",
    "",
  ])
    assert.equal(isSupportedPi(version), false, version);
});

test("the extension matrix tests exactly the stable release pair and development pins the floor", async () => {
  const workflow = await readFile(new URL("../.github/workflows/pi-contract-canary.yml", import.meta.url), "utf8");
  const entry = /^\s+pi: (\[.*\])$/mu.exec(workflow);
  assert.ok(entry, "the canary needs an explicit Pi version matrix");
  const matrix = JSON.parse(entry[1]);
  assert.deepEqual(matrix, ["1.11.0", "1.12.0"]);
  assert.ok(matrix.every(isSupportedPi));
  assert.equal(SUPPORTED_RANGE, `>=${matrix[0]} <2.0.0`);

  for (const path of ["../package.json", "../extensions/otel/package.json"]) {
    const manifest = JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
    const piPins = Object.entries(manifest.devDependencies).filter(([name]) => name.startsWith("@earendil-works/pi-"));
    assert.ok(piPins.length > 0, path);
    for (const [name, version] of piPins) assert.equal(version, matrix[0], `${path}: ${name}`);
  }
});

test("lockstep packages follow every transitive Pi dependency at the same version", () => {
  const registry = {
    "@earendil-works/pi-coding-agent@1.11.0": {
      version: "1.11.0",
      dependencies: { "@earendil-works/pi-ai": "^1.11.0", "@earendil-works/pi-tui": "^1.11.0", typebox: "1.3.27" },
    },
    "@earendil-works/pi-ai@1.11.0": { version: "1.11.0", dependencies: { "@earendil-works/pi-telemetry": "^1.11.0" } },
    "@earendil-works/pi-tui@1.11.0": { version: "1.11.0" },
    "@earendil-works/pi-telemetry@1.11.0": { version: "1.11.0", dependencies: { "@earendil-works/pi-ai": "^1.11.0" } },
  };
  assert.deepEqual(
    lockstepPackages("1.11.0", (spec) => registry[spec]),
    [
      "@earendil-works/pi-ai",
      "@earendil-works/pi-coding-agent",
      "@earendil-works/pi-telemetry",
      "@earendil-works/pi-tui",
    ],
  );
  delete registry["@earendil-works/pi-telemetry@1.11.0"];
  assert.throws(
    () => lockstepPackages("1.11.0", (spec) => registry[spec]),
    /pi-telemetry@1\.11\.0 is not published; the Pi 1\.11\.0 release is not coherent/,
  );
});

test("installed Pi packages include nested copies, so a caret-resolved peer cannot hide", async (t) => {
  const prefix = await mkdtemp(join(tmpdir(), "pi-contract-fixture-"));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  const manifest = async (path, name, version) => {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "package.json"), JSON.stringify({ name, version }));
  };
  const modules = join(prefix, "node_modules");
  await manifest(join(modules, "@earendil-works", "pi-coding-agent"), "@earendil-works/pi-coding-agent", "1.11.0");
  await manifest(
    join(modules, "@earendil-works", "pi-coding-agent", "node_modules", "@earendil-works", "pi-ai"),
    "@earendil-works/pi-ai",
    "1.11.1",
  );
  await manifest(join(modules, "typebox"), "typebox", "1.3.27");
  assert.deepEqual(
    installedPiPackages(prefix).map(({ name, version }) => `${name}@${version}`),
    ["@earendil-works/pi-coding-agent@1.11.0", "@earendil-works/pi-ai@1.11.1"],
  );
});
