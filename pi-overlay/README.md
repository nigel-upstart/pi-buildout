# Pi `/skills` TypeScript overlay

The authored form of the `/skills` runtime patch. Reviewed TypeScript here is the source of truth; the artifacts under
`patches/pi-<version>/` are generated from it. Pi 1.6.0 is the minimum supported version; the overlay targets the exact
Pi 1.6.0, 1.7.0, 1.8.0, 1.9.0, 1.9.1, 1.10.0, 1.11.0, and 1.12.0 releases.

## Layout

| Path                                   | What it is                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skill-management-core.ts`             | All original logic, including the interactive `/skills` command body. Imports nothing — Node built-ins and Pi's own helpers arrive through the injected `SkillEnvironment` seam. |
| `skill-management.ts`                  | The Pi-facing shell. The only file that names Pi modules; it binds the real implementations and keeps each export's signature identical to what Pi's call sites use.             |
| `skill-management-core.test.mjs`       | Focused unit tests over the core, using a fake environment. No real filesystem, no real git.                                                                                     |
| `versions/<version>/integration.patch` | The seam edits against upstream `packages/coding-agent` TypeScript source.                                                                                                       |
| `versions/<version>/replacements/`     | Files copied verbatim over the published package, not built from source.                                                                                                         |

## Why the core/shell split

Pi's source imports its own modules with `.ts` specifiers (`../config.ts`), enforced upstream by
`npm run check:ts-relative-imports`. Those specifiers resolve only inside a Pi source tree. Keeping every upstream
reference in one thin shell means:

- `skill-management-core.ts` type-checks and unit-tests inside this repository with no stubs and no loader tricks, under
  the repo's normal `strictTypeChecked` ESLint and `tsc --noEmit` gates;
- `skill-management.ts` is type-checked where it actually lives, by upstream's own `tsgo` against real upstream types,
  during patch generation. It is excluded from this repo's `tsconfig.json` and ESLint config because its imports cannot
  resolve here.

Hand-written `.d.ts` stubs were considered and rejected: they drift from upstream and prove less than compiling against
the real thing.

Keep the shell as thin as it can be. Because it is outside this repository's ESLint and `tsc` runs, anything that lives
there is checked only by upstream's compiler — no strict lint rules, no complexity limit. Logic put there and later
moved into the core has arrived carrying lint errors more than once. New logic belongs in `skill-management-core.ts`;
the shell should only bind and forward.

## Minimal seam policy

New logic goes in `skill-management*.ts`. Upstream files get imports and a call site, nothing more.

Measured against each clean package, edits to pre-existing upstream files:

| Pre-existing upstream file                   | 1.6.0  | 1.7.0  | 1.8.0  | 1.9.0  | 1.9.1  | 1.10.0–1.12.0 |
| -------------------------------------------- | ------ | ------ | ------ | ------ | ------ | ------------- |
| `dist/core/project-trust.js`                 | 0      | 2      | 2      | 2      | 2      | 2             |
| `dist/core/resource-loader.js`               | 16     | 22     | 22     | 22     | 22     | 22            |
| `dist/core/slash-commands.js`                | 1      | 1      | 1      | 1      | 1      | 1             |
| `dist/main.js`                               | 5      | 22     | 22     | 22     | 22     | 22            |
| `dist/modes/interactive/interactive-mode.js` | 26     | 31     | 31     | 31     | 31     | 31            |
| **Total**                                    | **48** | **78** | **78** | **78** | **78** | **78**        |

Pi 1.6.0 builds the shared `skill-management*.ts` modules as-is. Pi 1.7.0 applies a version-local diff to the copied
modules for startup trust discovery and invalid-path diagnostics without changing the 1.6.0 artifacts. Its runtime also
copies the CLI skill array for each session so mutations do not escape that session, and reuses the existing interactive
`resolvePath` import. Pi 1.8.0 reuses the 1.7.0 integration patch byte-for-byte; its seam edits match 1.7.0 line for
line. Pi 1.9.0 and 1.9.1 rebase those edits onto their shifted TUI sources and prevent reload from saving implicit trust
when a variable-based repository activation could become checkout-relative on a later launch. Pi 1.10.0 carries the
1.9.1 edits and wrappers forward unchanged, with updated hunk offsets and runtime checksums. Pi 1.11.0 rebases those
edits across interactive-mode changes and builds with TypeScript `7.1.1-rc` from the release lockfile. Pi 1.12.0 carries
the same seam edits and wrappers forward with updated offsets and runtime checksums.

The budget counts only files where upstream code is edited in place. Files the patch _adds_ are ours; `docs/skills.md`
and the two bundled entrypoints are replaced wholesale rather than surgically edited, so none of them belong in a number
meant to track how much upstream code we reach into. The generation pipeline enforces the total as
`maxUpstreamEditedLines` in `versions/<version>/upstream.json`, so the policy is a build failure rather than a review
convention.

Two consequences worth knowing:

- `DefaultResourceLoader` no longer gains any skill-specific API. The five methods the earlier patch added to it —
  `getActiveSkillPaths`, `invalidateSkillCatalogCache`, `normalizeSkillEntry`, `resolveSkillEntry`,
  `findCatalogSkillPath` — are free functions here. Interactive session scope resolves entries through this module too,
  rather than reaching into the loader.
- The catalog cache is now local to `resolveActiveSkillPaths`. It was only ever reachable from one call path (`reload()`
  → `getActiveSkillPaths()` → `resolveSkillEntry()`), so an instance field and its invalidation were never reused across
  calls. Behaviour is unchanged; the end-to-end catalog test is the check on that.

## Delivery: why a patch rather than copying files in

The installer already delivers `dist/core/skill-management.js` as a _new_ file, through a `--- /dev/null` hunk tracked
by `baseline.absent` and `patched.sha256`. A file added through the patch **is** a copied-in file — it simply travels
through a channel that already has checksum verification, atomic replacement with rollback, refusal on unknown or mixed
state, and upgrade migrations. A second copy mechanism would duplicate that machinery and lose the verification.

Registering `/skills` from a Pi **extension** was evaluated and rejected. The extension API does offer
`registerCommand()` and `ctx.reload()`, but `ExtensionContext` exposes no resource loader, no `getSkills`, and no
`additionalSkillPaths`. An extension therefore cannot implement session scope, cannot make skills opt-in at all — which
is the whole point of the `resource-loader` change — and cannot serve non-interactive `pi skills …`. Worth revisiting if
Pi ever exposes the resource loader to extensions.

## Portable path behavior and upgrades

The shared core expands `$NAME`/`${NAME}` path references at load/reload time, keeps portable `~`/variable spellings,
and persists checkout-local repository paths relative to the checkout root. Each checkout must independently be trusted
before its checkout-relative entries activate. Session inputs expand immediately; `$PWD`/`$OLDPWD` paths are frozen
rather than retained as portable spellings. Unset variables remain literal and are named in unresolved-path diagnostics.
Catalog names and project-trust policy are unchanged.

All supported Pi patches include portable path behavior and have no `pre-expansion` migrations. The retired patchsets
and their upgrade manifests remain in Git history.

## Source acquisition

Per version, `versions/<version>/upstream.json` pins the inputs. Two properties make this reproducible:

- **The exact upstream commit is published.** Each pinned revision matches [`ATTRIBUTION.md`](../ATTRIBUTION.md). Pi
  1.6.0 pins release revision `faac585884ae2c013a6b1400f3e9e77f10b34bac`; Pi 1.7.0 pins
  `fb0fe823539f6d04850f6e34748c01f01f212e1f`; Pi 1.8.0 pins `867444aa64f64a5dd69efe74a620530fa5fd37ea`; Pi 1.9.0 pins
  `1a6ac0bd5f435e21e35f1f9314ac24765664820d`; Pi 1.9.1 pins `85d8aa1104042064da11f68c1f77cbd931dbb769`; Pi 1.10.0 pins
  `23b38e60d3506a7fefc2b31db65e680f4d7a8350`; Pi 1.11.0 pins `968e93846beaa5c881d32ed95dd8b7be072e323f`; Pi 1.12.0 pins
  `145f6b3a1f9239e82e587ad60a17290227ae1b55`.
- **Upstream ships a deterministic source archive.** Each GitHub release carries `pi-<version>-source.tar.gz` (built by
  upstream's `scripts/create-source-archive.sh`) alongside a `SHA256SUMS`. GitHub's _auto-generated_ tag tarballs are
  not byte-stable and are deliberately not used.

A git submodule was rejected: it vendors the whole tree for no reproducibility gain. A long-lived fork was rejected as
unjustified unless we intend to contribute to or maintain an upstream branch. Upstream is MIT; this repository vendors
no upstream source.

## Reproducibility

For every supported version, the clean build reproduces the pre-existing runtime files tracked by its patch
byte-for-byte before the overlay is applied. No normalization is applied. If that ever stops holding, generation fails
rather than emitting a patch carrying toolchain noise.

The pipeline never rebuilds `dist/bundle/` or its content-hashed chunks. It replaces `cli-runtime.js` and `rpc-entry.js`
with the small wrappers in `replacements/`; baseline hashes come from the npm tarball. The published
`dist/bundle/cli.js` loader keeps Node's compile cache and `require()` dispatch. It is declared with
`"source": "unchanged"`: both checksum manifests pin it, so a loader that bypasses the replaced runtime is rejected. The
RPC wrapper preserves upstream's process markers and HTTP-dispatcher setup. Each supported version carries its own
copies of the identical CLI/RPC wrappers.

`workspaceBuildOrder` follows upstream's root build script. All supported versions use the same order, starting with
`packages/telemetry` and `packages/schema` before `packages/chord`.

`npm run patches:build` and `npm run patches:check` pass `--all`, so every version under `versions/` is regenerated and
checked, not only the one the development dependencies pin. Use `node scripts/build-pi-patch.mjs --version <version>`
for a single version.

Pi 1.11.0 and 1.12.0 use the pinned release archives’ generated model catalog via `packages/ai`’s `build:offline`
script.

Pi releases through 1.10.0 build with TypeScript `7.0.2`. Pi 1.11.0 and 1.12.0 use `7.1.1-rc` from its release lockfile.
The scheduled drift job catches compiler unavailability or changes in emitted JavaScript.
