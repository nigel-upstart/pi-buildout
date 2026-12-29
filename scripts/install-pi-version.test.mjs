import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const installer = join(root, "scripts", "install-extensions.sh");
const unpatchedVersion = "9.9.9";

async function fixture(context, version = "1.11.0", name = "@earendil-works/pi-coding-agent") {
  const directory = await mkdtemp(join(tmpdir(), "pi-version-installer-"));
  context.after(() => rm(directory, { force: true, recursive: true }));
  const agent = join(directory, "agent");
  const bin = join(agent, "bin");
  const packageRoot = join(agent, "install", "releases", version, "node_modules", "@earendil-works", "pi-coding-agent");
  await mkdir(packageRoot, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name, version }));
  await writeFile(join(agent, "package.json"), JSON.stringify({ name: "unrelated-parent", version: "0.0.0" }));
  await writeFile(join(agent, "install", "current-version"), `${version}\n`);
  await writeFile(join(bin, "pi"), "#!/bin/sh\n# PI_MANAGED_INSTALL_ROOT=\n# /install/current-version\nexit 99\n", {
    mode: 0o755,
  });
  // Prevent npm's global root from accidentally supplying a real Pi to a negative test.
  await writeFile(join(bin, "npm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return { directory, agent, bin, packageRoot };
}

function run(layout, args = ["--skip-extensions"], overrides = {}) {
  return spawnSync("bash", [installer, ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PI_AGENT_DIR: layout.agent,
      PI_PACKAGE_DIR: "",
      PATH: `${layout.bin}:${process.env.PATH}`,
      ...overrides,
    },
  });
}

test("installer enforces the extension range before changing installed extensions", async (context) => {
  for (const version of ["0.87.1", "1.9.0", "1.10.0", "1.11.0-rc.1", "1.12.0-rc.1", "2.0.0"]) {
    const layout = await fixture(context, version);
    const installed = join(layout.agent, "extensions", "router", "index.ts");
    await mkdir(dirname(installed), { recursive: true });
    await writeFile(installed, "old router\n");
    for (const args of [[], ["--skip-skill-loading-patch"]]) {
      const result = run(layout, args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Unsupported Pi version .*extensions require stable Pi >=1\.11\.0 <2\.0\.0/u);
      assert.equal(await readFile(installed, "utf8"), "old router\n");
    }
  }
});

test("installer rejects malformed versions and an explicit unrelated package", async (context) => {
  const layout = await fixture(context);
  for (const version of ["not-a-version", "1.11", "1.11.0-..", "1.11.0+..", "1.11.0-01", "1.11.0-rc.01", null]) {
    await writeFile(
      join(layout.packageRoot, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version }),
    );
    for (const args of [[], ["--skip-skill-loading-patch"], ["--skip-extensions"]]) {
      const result = run(layout, args, { PI_PACKAGE_DIR: layout.packageRoot });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Invalid Pi version/u);
    }
  }
  await writeFile(
    join(layout.packageRoot, "package.json"),
    JSON.stringify({ name: "another-package", version: "1.11.0" }),
  );
  assert.match(
    run(layout, [], { PI_PACKAGE_DIR: layout.packageRoot }).stderr,
    /Could not locate @earendil-works\/pi-coding-agent/u,
  );
});

test("extension-only installs accept both matrix releases and builds at the floor", async (context) => {
  for (const version of ["1.11.0", "1.12.0", "1.11.0+build.1"]) {
    const layout = await fixture(context, version);
    const result = run(layout, ["--skip-skill-loading-patch", "--without-otel"], {
      PATH: process.env.PATH,
      PI_PACKAGE_DIR: layout.packageRoot,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Installed pi extensions/u);
  }
});

test("patch-only installs select exact retained versions independently of the extension floor", async (context) => {
  for (const version of ["1.9.0", "1.9.1", "1.10.0", "1.11.0", "1.12.0"]) {
    const layout = await fixture(context, version);
    const result = run(layout);
    // This synthetic package stops at baseline verification after selecting the retained patch.
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`Installed pi ${version} does not match this patch baseline`), result.stderr);
  }
  for (const version of ["1.6.0", "1.7.0", "1.8.0", "1.11.0+build.1"]) {
    const layout = await fixture(context, version);
    const result = run(layout);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`No complete /skills patch exists for pi ${version}.`), result.stderr);
  }
});

test("installer finds and patches managed Pi through a launcher symlink without PI_PACKAGE_DIR", async (context) => {
  const source = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  // The dev dependency is the version the patch was built for; the test must follow the pin, not hard-code it.
  const { version } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const layout = await fixture(context, version);
  const patchDir = join(root, "patches", `pi-${version}`);
  const baseline = await readFile(join(patchDir, "baseline.sha256"), "utf8");
  await copyFile(join(source, "package.json"), join(layout.packageRoot, "package.json"));
  for (const line of baseline.trim().split("\n")) {
    const [, file] = line.split(/\s+/u);
    await mkdir(dirname(join(layout.packageRoot, file)), { recursive: true });
    await copyFile(join(source, file), join(layout.packageRoot, file));
  }
  const linkedBin = join(layout.directory, "linked-bin");
  await mkdir(linkedBin);
  await symlink(join(layout.bin, "pi"), join(linkedBin, "pi"));
  const result = run(layout, ["--skip-extensions"], { PATH: `${linkedBin}:${layout.bin}:${process.env.PATH}` });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`Applied /skills patch for pi ${version}\n`), result.stdout);
  assert.match(run(layout).stdout, /already applied/u);
  // Exercise normal extension installation through the managed launcher too, using real npm.
  const completeInstall = run(layout, [], { PATH: `${linkedBin}:${process.env.PATH}` });
  assert.equal(completeInstall.status, 0, completeInstall.stderr);
  assert.match(completeInstall.stdout, /Installed pi extensions/u);
  assert.equal(
    await readFile(join(layout.agent, "extensions", "clear", "index.ts"), "utf8"),
    await readFile(join(root, "extensions", "clear", "index.ts"), "utf8"),
  );
});

test("installer refuses a broken managed install instead of patching a different global Pi", async (context) => {
  const layout = await fixture(context);
  await writeFile(join(layout.agent, "install", "current-version"), "../../escape\n");
  await writeFile(join(layout.bin, "npm"), `#!/bin/sh\nprintf '%s\\n' '${join(root, "node_modules")}'\n`, {
    mode: 0o755,
  });
  const result = run(layout);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Could not locate the active managed Pi package/u);
});

test("installer finds a direct package bin and falls back from a shim to npm's global root", async (context) => {
  const layout = await fixture(context, unpatchedVersion);
  await rm(join(layout.bin, "pi"));
  await mkdir(join(layout.packageRoot, "dist"));
  await writeFile(join(layout.packageRoot, "dist", "cli.js"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await symlink(join(layout.packageRoot, "dist", "cli.js"), join(layout.bin, "pi"));
  assert.match(run(layout).stderr, /No complete \/skills patch exists/u);
  await rm(join(layout.bin, "pi"));
  await writeFile(join(layout.bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await rm(join(layout.agent, "install", "current-version"));
  await writeFile(
    join(layout.bin, "npm"),
    `#!/bin/sh\nprintf '%s\\n' '${join(layout.agent, "install", "releases", unpatchedVersion, "node_modules")}'\n`,
    { mode: 0o755 },
  );
  assert.match(run(layout).stderr, /No complete \/skills patch exists/u);
});

test("installer finds a Homebrew wrapper's nested Pi package", async (context) => {
  const layout = await fixture(context, unpatchedVersion);
  const formula = join(layout.directory, "formula");
  const bin = join(formula, "bin");
  await mkdir(bin, { recursive: true });
  await cp(layout.packageRoot, join(formula, "libexec", "lib", "node_modules", "@earendil-works", "pi-coding-agent"), {
    recursive: true,
  });
  await writeFile(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.match(
    run(layout, ["--skip-extensions"], { PATH: `${bin}:${layout.bin}:${process.env.PATH}` }).stderr,
    /No complete \/skills patch exists/u,
  );
});
