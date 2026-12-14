# pi-buildout

Local pi customizations and supporting notes used to make pi the desired coding-agent harness.

| Component                              | Purpose                                                                                     | Documentation                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `extensions/clear`                     | `/clear`: replace the current session and disclose project instructions, skills, and tools  | [`extensions/clear/README.md`](extensions/clear/README.md)                           |
| `extensions/markdown-backlinks`        | Track `@file.ext` pointers found in Markdown and suggest reading them                       | [`extensions/markdown-backlinks/README.md`](extensions/markdown-backlinks/README.md) |
| `extensions/effort`                    | `/effort`: select and persist thinking effort                                               | [`extensions/effort/README.md`](extensions/effort/README.md)                         |
| `extensions/codex-fast`                | Opt in to priority for OpenAI Codex requests, including router selections                   | [Codex Fast](#codex-fast)                                                            |
| `extensions/router`                    | Shadow-first, task-leased model and prompt-profile routing                                  | [`extensions/router/README.md`](extensions/router/README.md)                         |
| `extensions/subagents`                 | Natural-language creation and control of isolated, recursively nestable Pi subagents        | [`extensions/subagents/README.md`](extensions/subagents/README.md)                   |
| `extensions/otel`                      | Vendored OpenTelemetry fork: GenAI spans, metrics, and logs over OTLP (opt-out)             | [`extensions/otel/README.md`](extensions/otel/README.md)                             |
| `.agents/skills/installed-pi-patching` | Notes for patching the installed pi skill-loading behavior                                  | [skill README](.agents/skills/installed-pi-patching/README.md)                       |
| `patches/pi-<version>`                 | Versioned runtime snapshots for the opt-in `/skills` behavior, one per supported pi version | [`patches/pi-1.9.1/README.md`](patches/pi-1.9.1/README.md)                           |
| `pi-overlay`                           | Authored TypeScript the generated `/skills` patches come from                               | [`pi-overlay/README.md`](pi-overlay/README.md)                                       |

## Installation

Use Pi **1.6.0 or newer** and Node.js 22.19 or newer. From this checkout, install into the default Pi extension
directory:

```bash
./scripts/install-extensions.sh
```

Use `PI_AGENT_DIR` to select another pi agent directory:

```bash
PI_AGENT_DIR=/tmp/pi-agent ./scripts/install-extensions.sh
```

For a custom pi installation whose package path cannot be derived from `pi`, point `PI_PACKAGE_DIR` to the directory
containing pi's `package.json`:

```bash
PI_PACKAGE_DIR=/opt/pi/lib/node_modules/@earendil-works/pi-coding-agent ./scripts/install-extensions.sh
```

The installer verifies the installed pi package against the versioned `/skills` patch baseline, derives the complete set
of runtime files from that patch's checksum manifest, stages and verifies the patch, then replaces those files. For
bundled pi releases, the versioned patch delegates the published entrypoints to the patched unbundled runtime. The
installer can also migrate recognized earlier patch states and rejects unknown or mixed states. It does not modify pi
settings. Use `--skip-skill-loading-patch` to install only the extensions. For exact Pi **1.0.0**, the
[standalone backport](patches/pi-1.0.0/README.md) applies via `./scripts/install-extensions.sh --skip-extensions`; the
extensions still require Pi 1.6.0 or newer.

The vendored OpenTelemetry extension now installs by default. It exports traces, metrics, and logs to the staging
collector and captures full content unless overridden in Pi settings or the environment. **Review the data-capture
policy before installing.** To omit it from the local installer, use `--without-otel`; for an installed extension set
`PI_OTEL_DISABLED=1` or `otel.enabled=false`. See [`specs/otel-ownership-decision.md`](specs/otel-ownership-decision.md)
and [`specs/otel-production-readiness.md`](specs/otel-production-readiness.md).

### Codex Fast

To opt in, launch Pi from this checkout with:

```bash
pi --extension ./extensions/codex-fast/index.ts
```

For a one-session launch from CodeArtifact, see the [internal package instructions](packages/README.md). Both methods
load alongside your usual extensions. For an `openai-codex` Responses model selected directly or by the router, it sets
`service_tier: "priority"` in the request and `x-codex-routing-hint: model=<id>;tier=priority` in the headers. No
`models.json` change or environment variable is needed. The hint goes on SSE requests and new WebSocket handshakes; an
already-open socket keeps its original handshake headers, so restart Pi to test the change.

The regular installer leaves Fast off. The extension checks for its **December 8, 2026 at 00:00 UTC** cutoff on load and
on the next relevant event in an open session. After the cutoff it adds no routing hints, body overrides, UI notices, or
JSONL samples and stops its transport trace. It does not interrupt in-flight requests or close open WebSockets: a reused
socket may still carry its original handshake hint until Pi replaces it. To stop earlier, exit the Fast-enabled session
and launch Pi without the flag.

Fast adds one `codex-fast-service-tier` custom entry to Pi's session JSONL after the first turn that requests priority
for each Codex model selection. Subsequent turns with the same selection do not add entries. Switching away and back,
opening a new session, or reloading the extension starts a new sample. Other providers are untouched.

The entry contains `provider`, `model`, `requestedServiceTier`, and `reportedServiceTier`. The reported value comes from
the terminal response on SSE or WebSocket and can differ from `"priority"`; `null` means the provider did not report a
tier for that turn. On [ChatGPT-authenticated Codex][codex-tier-reporting], `"default"` does not reliably indicate
whether Fast was used. Fast writes no raw payloads, headers, or stream events and does not require an OpenTelemetry
exporter. To inspect a saved session:

```bash
jq -c 'select(.type == "custom" and .customType == "codex-fast-service-tier") | .data' /path/to/session.jsonl
```

For a temporary client-side transport check, restart with `PI_CODEX_FAST_TRACE=1` before the same launch command. The
first sampled turn per model selection adds `transport` to the JSONL entry and shows the result in the TUI. A match
confirms the hint was passed to HTTP `fetch` or to a new WebSocket constructor for the ChatGPT Codex endpoint. It does
not confirm server receipt or Fast routing. `not-observed` can mean Pi reused an open socket. Only the exact expected
routing hint is logged; other header values, credentials, and bodies are not logged.

[codex-tier-reporting]: https://github.com/openai/codex/issues/14204#issuecomment-4033184620

### Internal npm prereleases

Seven independently versioned alpha packages live in [`packages/`](packages/README.md): router and OTel ship together
with their dependencies; clear, Codex Fast, effort, backlinks, and subagents ship separately; and the `/skills` package
applies only the version-checked runtime patch. **Installing an extension package does not patch Pi.** The OTel
Apache-2.0 license travels with its package. See the [manual release instructions](packages/README.md) for credentials,
review checkpoints, and the exact publish commands. Nothing is published by the repository's quality workflow.

### Where the `/skills` patch comes from

The patch is **generated, not hand-authored**. Reviewed TypeScript in [`pi-overlay`](pi-overlay) is the source of truth,
and `patches/pi-<version>/` contains the generated artifacts for each supported version:

```bash
npm run patches:build                                   # regenerate every version's patch and checksum manifests
npm run patches:check                                   # fail if any version's committed artifacts are stale
node scripts/build-pi-patch.mjs --version 1.0.0 --check # check the 1.0.0 backport
node scripts/build-pi-patch.mjs --version 1.6.0 --check # check the 1.6.0 patch
node scripts/build-pi-patch.mjs --version 1.7.0 --check # check the 1.7.0 patch
node scripts/build-pi-patch.mjs --version 1.8.0 --check # check the 1.8.0 patch
node scripts/build-pi-patch.mjs --version 1.9.0 --check # check the 1.9.0 patch
node scripts/build-pi-patch.mjs --version 1.9.1 --check # check the 1.9.1 patch
```

The pipeline fetches the pinned upstream release source archive and npm tarball, verifies both against checksums
committed in `pi-overlay/versions/<version>/upstream.json`, and proves the unmodified pinned source rebuilds the
published runtime byte-for-byte before it will emit anything. It also holds edits to pre-existing upstream files to a
declared budget, so logic that creeps into pi's own files fails the build. Regeneration is network-bound and builds pi's
workspace packages, so it runs in its own scheduled CI job rather than on every pull request.

## Development and quality checks

Use Node.js 22.19 or newer. The root test suite and the vendored OTel extension pin Pi `1.6.0` for development. The
router's cost tests pin the root development model registry. The Pi contract canary tests the 1.6.0 floor and the latest
released Pi in isolation, within the router/OTel and subagents host peer range (`>=1.6.0 <2.0.0`).

Extension installation requires Pi 1.6.0 or newer. Patch-only mode also supports the exact Pi 1.0.0 release. The
installer discovers managed installs through the launcher's `install/current-version` file, as well as npm bins,
Homebrew wrappers, and npm-backed shims. Managed launchers are recognized by both literal `PI_MANAGED_INSTALL_ROOT=` and
`/install/current-version` signatures, or a `managed-install.json` marker declaring `kind: pi-managed-install`, numeric
`schemaVersion: 1`, and `layout: releases-v1`. Launchers are inspected, never executed. A recognized but broken managed
install fails without falling back to an unrelated global Pi; its active package version must match the pointer.
Unrelated sibling `install` directories do not override ordinary wrapper discovery.

Only Pi `1.0.0`, `1.6.0`, `1.7.0`, `1.8.0`, `1.9.0`, and `1.9.1` have checksum-verified `/skills` patches. For other
compatible versions at or above the 1.6.0 minimum, use `--skip-skill-loading-patch` to install only the extensions. The
patch-drift workflow tests every patched version against clean runtime packages. Locally, tests that need a real Pi
package use the pinned 1.6.0 dependency or a clean exact-version package supplied via `PI_SKILLS_TEST_PACKAGES` (a
path-delimited list of package directories with `node_modules`). Tests skip if no matching clean package is available.

Install [ShellCheck](https://www.shellcheck.net/) and the pinned npm dependencies, which also installs the repository's
Git hooks:

```bash
brew install shellcheck # macOS; use the equivalent package on other platforms
npm install
```

Run the complete local quality gate with:

```bash
npm run check
```

The gate checks Prettier formatting (120-column width and LF line endings), strict type-aware ESLint rules, Markdown
style, shell scripts, TypeScript types, tests, unused code and dependencies with Knip, and committed secrets. Run
`npm run audit` separately to check the dependency tree for known high-severity vulnerabilities.

The pre-commit hook auto-fixes and re-stages supported staged files with Prettier, ESLint, and Markdownlint. The
pre-push hook is deliberately conservative: it runs the complete read-only `npm run check` gate and rejects the push
instead of modifying files. Files in `patches/` are upstream runtime snapshots, so authored-code formatting and lint
checks intentionally leave them unchanged.

## Verification

Run all extension helper tests:

```bash
status=0
for test in extensions/*/*.test.mjs; do node --test "$test" || status=$?; done
exit "$status"
```

Extensions are TypeScript modules loaded directly by pi's extension loader. Use `/reload` after reinstalling them in a
running pi session.
