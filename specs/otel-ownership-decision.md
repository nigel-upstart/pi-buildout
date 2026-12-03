# Owning pi's OpenTelemetry export: decision record

Status: **adopted — vendored fork, default-on managed installation with opt-out**. Tracks
[issue zew1me/pi-buildout#45](https://github.com/zew1me/pi-buildout/issues/45).

## Problem

Pi's OpenTelemetry export came from [`pi-otel`](https://github.com/NikiforovAll/pi-otel), pinned at `0.3.0` in
`upstart-dotfiles`. It was selected because it is the only Pi telemetry extension that implements the OTel GenAI span
model directly. That selection still holds, but it left three defects we could not fix from the outside:

1. A module-private `MAX_ATTR_BYTES = 60 * 1024` truncated every captured string, silently clipping exactly the content
   full-fidelity capture exists to collect. The SDK's `spanLimits` do not cover attributes the extension builds itself,
   so `OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` could not reach it either.
2. A stale dependency train (`sdk-node@^0.57.0`, the 1.30.x line) reporting 23 findings, with no coherent override path.
3. Token-usage keys drifted from the GenAI semantic-conventions registry.

Upstream also had no CI running its tests, which made accepting a dependency migration there risky.

## Options considered

| Option                                          | Verdict                                                                                                                                                                                                           |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Upstream contribution**                    | Best leverage, but each fix is gated on one maintainer's response time, and the dependency migration is the largest and least reviewable of them. Still worth doing, as follow-up, from a working implementation. |
| **2. Vendored fork, pinned**                    | **Chosen.** Unblocks all three defects immediately, keeps the GenAI span model that made `pi-otel` the right choice, and gives us tests and CI on the artifact we actually run. Costs a maintenance surface.      |
| **3. Reimplement as a `pi-buildout` extension** | Rejected. We would rewrite the GenAI span tree — the package's entire value — for no gain over forking it.                                                                                                        |
| **4. Switch to `@amaster.ai/pi-telemetry`**     | Rejected. No `gen_ai.*` instrumentation in the published build and a Langfuse-oriented span model: a downgrade in convention fidelity to solve a dependency problem that the migration already solved.            |

Licensing: upstream is Apache-2.0, which permits the fork. `ATTRIBUTION.md` records the source, revision, and license;
`extensions/otel/LICENSE` retains the upstream notice; and every modified file carries a change notice, as §4(b)
requires.

Maintenance: the fork tracks upstream `0.3.0` and preserves upstream's `src/`, `test/` layout precisely so future
upstream revisions stay diffable. The root formatter, linter, knip, and typechecker exclude the directory for the same
reason.

## What the fork changes

| Defect                 | Resolution                                                                                                       | Evidence                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Hard-coded 60 KiB cap  | `otel.maxAttributeBytes` / `PI_OTEL_MAX_ATTRIBUTE_BYTES`, 1 byte to 64 MiB, still defaulting to 60 KiB           | 200 KB tool result exported intact through the real SDK to an in-process OTLP receiver; still truncated at the default |
| 23 dependency findings | Whole train migrated to OTel 2.x / 0.2xx                                                                         | `npm audit --omit=dev` reports 0 findings; CI fails on high or critical                                                |
| Semconv drift          | Registry spellings for `cache_read`, `cache_creation`, `reasoning`; pre-1.44 spellings dropped, not dual-written | Constants asserted equal to the registry package's own exports                                                         |
| No CI                  | `otel-extension` job runs typecheck, the full test suite, and the audit gate                                     | `.github/workflows/check.yml`                                                                                          |

Two deviations are intentional and documented in `extensions/otel/README.md`: the cache-write key is our own
`gen_ai.usage.cache_write.input_tokens`, shaped like its registry siblings, because the registry has no cache-write
attribute; and `gen_ai.system` is retained because the registry still defines it — the concern that it had been removed
does not hold.

## Why activation can be opted out

The extension uses provider-scoped trace, metric, and log pipelines, so a different SDK can own the global providers
without disabling Pi telemetry. The managed installer now includes the fork by default; use `--without-otel` to omit it,
or `PI_OTEL_DISABLED=1` / `otel.enabled=false` to disable export. Because the default profile captures full prompt and
tool content to the staging collector, review the destination and capture policy before installing.

## Adoption state

Managed adoption is complete: `upstart-dotfiles` removed the published package from settings, installs this repository
with OTel enabled by default, and supplies `user.email` in the `pi()` wrapper. This repository's real-SDK tests prove
all three signals reach an in-process OTLP receiver, including a tool result above 60 KiB under a raised cap.

Production launch-path checks, convention mappings, exporter-delivery status, backend verification commands, and the
remaining Datadog/APM ownership boundary are maintained in
[`otel-production-readiness.md`](otel-production-readiness.md).

## Rollback

Rollback is to a pinned revision of the fork, not to the published package.

- Pinned revision: `pi-buildout` commit `10fbfb1fafa06b0954436af683cefa6436b33949` on `main`, the base of the cutover
  that removed `--with-otel`. `extensions/otel` is byte-identical there to its last change,
  `86fae7447c5aaae93a087b9466770529d1ce4566`.
- Procedure: check that revision out in a separate worktree and run its `scripts/install-extensions.sh`. The installer
  replaces only the directories it manages, and it also installs the other bundled extensions at that revision.
- To stop telemetry entirely instead, reinstall with `--without-otel` or set `PI_OTEL_DISABLED=1` /
  `otel.enabled=false`.

Re-adding `npm:pi-otel@0.3.0` is no longer a clean escape. The fork has dropped the pre-1.44 token spellings and renamed
the cache-write key, so the published package emits a different attribute set on every LLM span:

| Fork key (emitted)                         | `npm:pi-otel@0.3.0` key                    |
| ------------------------------------------ | ------------------------------------------ |
| `gen_ai.usage.cache_read.input_tokens`     | `gen_ai.usage.cache_read_input_tokens`     |
| `gen_ai.usage.cache_creation.input_tokens` | `gen_ai.usage.cache_creation_input_tokens` |
| `gen_ai.usage.cache_write.input_tokens`    | `gen_ai.usage.cache_write_input_tokens`    |
| `gen_ai.usage.reasoning.output_tokens`     | `gen_ai.usage.reasoning_tokens`            |

Queries and dashboards built on the fork's keys would read nothing after such a revert. The published package also
restores the 60 KiB truncation and global-provider ownership, and drops exporter delivery health, session-labelled
metrics, and the cost metric. Remaining mentions of `npm:pi-otel` in this repository are attribution or historical
record; nothing here installs it.

## Follow-up

Offer the configurable cap, the semconv keys, and a CI workflow upstream as separate pull requests, now that each is
implemented and tested here. The dependency migration is the most valuable to upstream and the easiest to review against
a passing test suite.
