# `extensions/otel`

A vendored, `pi-buildout`-owned fork of [`pi-otel`](https://github.com/NikiforovAll/pi-otel), imported at revision
`bf00f530d3667375a5317a0f425d0918e6cfac7e` (release `0.3.0`, Apache-2.0).

## Status

The fork is implemented, tested, CI-gated, and installed by default in the extension bundle and checkout installer.
It is opt-out: `PI_OTEL_DISABLED=1` or `otel.enabled=false` disables export; `--without-otel` omits it from the checkout
installer. **Its default profile exports full prompt/tool content to the staging collector**, so review it before
installation. Remove the separately published `npm:pi-otel` package first: provider scoping lets another OTel SDK
coexist, but two Pi lifecycle instrumentations would duplicate Pi telemetry.

The ownership decision and rollback are in
[`specs/otel-ownership-decision.md`](../../specs/otel-ownership-decision.md). Convention mappings, supported launch
paths, operational checks, indexing policy, and production-readiness dispositions are in
[`specs/otel-production-readiness.md`](../../specs/otel-production-readiness.md).

## Why it is vendored rather than reimplemented

`pi-otel` is the only Pi telemetry extension that implements the OTel GenAI span model directly (`invoke_agent pi` /
`chat {model}` / `execute_tool {tool}` with `gen_ai.operation.name`, spec `SpanKind`, normalized `gen_ai.provider.name`,
token usage, and cost). Reimplementing that span tree would discard the artifact's main value, so the fork keeps upstream
behavior and evolves it under our own tests.

## Layout and toolchain

The upstream `src/` and `test/` layout is preserved deliberately so future upstream revisions stay diffable. The fork
carries its own `package.json`, `tsconfig.json`, and dependency lockfile, and the root project's Prettier, ESLint, knip,
and `tsc` runs exclude this directory. Reformatting the vendored source to match root style would destroy that
diffability for no functional gain.

```bash
cd extensions/otel
npm ci
npm run typecheck
npm test          # builds, then runs the node:test suite
npm audit --omit=dev
```

CI runs the same commands in the `otel-extension` job of `.github/workflows/check.yml`, and fails the build on any high
or critical dependency finding.

## Dependencies

The tree runs the OpenTelemetry 2.x / 0.2xx train (`resources` / `sdk-trace-base` / `sdk-metrics` at `2.11`, signal
exporters and `sdk-logs` at `0.222`, `semantic-conventions@1.43`). Upstream `0.3.0` pinned the 0.57.x / 1.30.x line,
which reported
23 findings (19 moderate, 4 high) with no coherent override path: leaf overrides left `sdk-node` and `core` flagged,
overriding `sdk-node` failed with `EOVERRIDE` because it is a direct dependency, and a partial bump produced a mixed
1.x/2.x type tree. Migrating the whole train instead reports **0 findings**.

The migration needed three source changes, each marked in the affected file: `new Resource(...)` became
`resourceFromAttributes(...)`, the per-signal exporter helper now infers the three protocol classes independently
(they declare separate private members and are not mutually assignable), and `BatchLogRecordProcessor` takes an options
object.

## Semantic conventions

Three token-usage keys had drifted from the GenAI registry and now use the registry spelling:

| Emitted key | Pre-1.44 spelling, no longer emitted |
| --- | --- |
| `gen_ai.usage.cache_read.input_tokens` | `gen_ai.usage.cache_read_input_tokens` |
| `gen_ai.usage.cache_creation.input_tokens` | `gen_ai.usage.cache_creation_input_tokens` |
| `gen_ai.usage.reasoning.output_tokens` | `gen_ai.usage.reasoning_tokens` |

The old spellings are **not** written alongside the new ones. Nothing this repository owns queries them, and emitting
both would double the usage attribute count on every LLM span for no consumer. Anything that did query the old names
must be repointed at the registry keys above.

Two notes:

- `gen_ai.usage.cache_write.input_tokens` has no registry attribute as of 1.43.0 — the registry defines only
  `cache_read` and `cache_creation`. The name is ours, and follows the registry's shape for its siblings so the usage
  attributes are internally consistent. A test scans every registry export and fails if a real cache-write attribute
  ever appears, so it gets adopted rather than silently diverging.
- `gen_ai.system` is retained: it is still exported by `@opentelemetry/semantic-conventions@1.43.0`, so the concern that
  it had been removed does not hold. A test asserts this rather than trusting the reading.

The constants are asserted equal to the registry package's own exports, so a registry upgrade that renames a key fails a
test instead of drifting silently.

## Span names

Migration note, 2026-12-01 ([#45](https://github.com/nigel-upstart/pi-buildout/issues/45)): the upstream
`spanNaming: "legacy"` mode is removed, and the fork emits only the GenAI span names. The `otel.spanNaming` setting and
the `PI_OTEL_SPAN_NAMING` environment variable no longer exist. A leftover value in settings or the environment is
ignored and cannot restore the old names.

| Removed span name | Emitted span name | `gen_ai.operation.name` | `SpanKind` |
| --- | --- | --- | --- |
| `pi.interaction` | `invoke_agent pi` | `invoke_agent` | `INTERNAL` |
| `pi.llm_request` | `chat {model}` (`chat` when the model is unknown) | `chat` | `CLIENT` |
| `pi.tool.{tool}` | `execute_tool {tool}` | `execute_tool` | `INTERNAL` |

- `pi.turn` has no GenAI equivalent and keeps its name, with no `SpanKind` set.
- Every `pi.*` **attribute** is unchanged (`pi.session.id`, `pi.cwd`, `pi.tool.name`, `pi.tool.input`, and the rest), as
  are the `pi.*` log event names such as `pi.llm_request.error`. A test pins the exact `pi.*` attributes on each span.
- Spans also always carry `gen_ai.agent.name=pi` on the agent span and the normalized `gen_ai.provider.name` on chat
  spans. Under `legacy` these were omitted.
- The managed profile already resolved to GenAI naming, so this changes the wire output only for installs that set
  `spanNaming: "legacy"` explicitly. Any saved query, dashboard, or monitor that filtered on the removed names must be
  repointed at the emitted names, or at `gen_ai.operation.name`, which is stable across models and tools.

## Configuration

The bundle uses the current owner profile as defaults: enabled, `https://corp-otel-staging-1.upstart.com`,
`http/protobuf`, service `pi-coding-agent`, `captureContent=full`, sample ratio 1, and all three
signals on. Environment variables and Pi `otel` settings still override these defaults. Full capture can include
sensitive prompts and tool output; disable export or reduce capture before using the package where that is not
appropriate. This fork also adds one setting:

| Setting | Env var | Default | Range |
| --- | --- | --- | --- |
| `otel.maxAttributeBytes` | `PI_OTEL_MAX_ATTRIBUTE_BYTES` | `61440` (60 KiB) | `1` – `67108864` (64 MiB) |

```jsonc
{
  "otel": {
    "captureContent": "full",
    "maxAttributeBytes": 1048576
  }
}
```

The cap applies to every content attribute this extension builds — `pi.user_prompt`, `gen_ai.input.messages`,
`gen_ai.output.messages`, `gen_ai.tool.call.arguments` / `pi.tool.input`, and `gen_ai.tool.call.result` /
`pi.tool.output`. It is applied where those values are produced, which is the only place a cap can be *raised*:
`OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT` configures the SDK's own `spanLimits`, and that limit can only truncate a value
further (it defaults to unlimited and is character-based, not byte-based). Setting it can therefore never lift this
extension's clamp — hence a dedicated setting.

The default preserves upstream behavior exactly: without this setting, capture is still clipped at 60 KiB. Raising it is
what allows full-fidelity capture to actually leave the machine. A value outside the supported range falls back to the
default rather than disabling capture or exporting an unbounded attribute.

## Metrics and identity

Every request metric carries the same model/operation labels as before plus `pi.session.id`, `session.id`, and
`gen_ai.conversation.id` when Pi has a durable session file. The managed `pi()` wrapper supplies `user.email` as an OTel
resource attribute; direct binary launches can supply the same key through `OTEL_RESOURCE_ATTRIBUTES`.

`gen_ai.client.cost.usd` is a custom counter because the GenAI semantic conventions do not define monetary cost. It
records only a positive `usage.cost.total` reported by the provider. Missing cost is omitted, never guessed or emitted
as zero.

The extension generates a random per-process `service.instance.id`. It remains on traces and logs, where identifying a
process is useful, but is deliberately absent from the metric resource. Datadog promotes recognized resource attributes
into metric tags, so a random per-process value on metrics would create unbounded series with no analytical value. A
`service.instance.id` an operator sets explicitly through `OTEL_RESOURCE_ATTRIBUTES` is treated as intentional and does
reach the metric resource; on traces and logs the generated value takes precedence.

## Provider ownership and export health

Trace, metric, and log providers are extension-scoped. The fork never registers them as global providers, so a different
SDK can coexist in the same process and remains untouched when Pi shuts down. Pi's span parentage is explicit, and shell
propagation serializes the active Pi span context directly; automatic instrumentation owned by some other SDK continues
to use that SDK's globals.

`/otel status` reports four distinct facts: resolved enablement, configured signals, endpoint TCP reachability, and the
last accepted or failed OTLP export for each signal. “Accepted” means the configured OTLP endpoint returned success; it
does not claim that a downstream backend indexed the payload. The check is observational and never gates launch.

## Owned changes so far

- `otel.maxAttributeBytes` replaces upstream's module-private `MAX_ATTR_BYTES` constant, which truncated all captured
  content at 60 KiB with no way to configure it.
- Truncation is now exact and character-safe: it fills the byte budget instead of discarding up to 64 characters per
  step, and it backs off UTF-8 continuation bytes so a multi-byte character is never split.
- The OpenTelemetry dependency train moved to 2.x / 0.2xx, clearing all 23 inherited advisories.
- Cache and reasoning token keys use the current registry spelling, and the pre-1.44 spellings are dropped rather than
  dual-written.
- An export-contract test runs the real SDK against an in-process OTLP/HTTP receiver and asserts a 200 KB tool result
  arrives intact, which is the only check covering serialization rather than attribute assembly alone.
- `/otel status` probes the configured endpoint's own host instead of loopback, so a remote collector is no longer
  reported `UNREACHABLE`, and the `(unknown)` placeholder is no longer probed as a hostname.
- `/otel start` announces `pi-otel:dashboard-ready` only when a dashboard actually came up, and includes its `grpc`
  protocol. Announcing unconditionally rewired the SDK to an endpoint that never started, producing the dead-endpoint
  retry loop that deferred initialization exists to avoid.
- Dependencies that the source imports but upstream only received transitively through `@opentelemetry/sdk-node`
  (`api-logs`, `sdk-logs`, `sdk-metrics`, and the `exporter-logs-*` / `exporter-metrics-*` packages) are now declared
  directly, so the tree installs and typechecks on its own.
- Provider-scoped trace, metric, and log pipelines coexist with foreign global OTel providers. The runtime owns only the
  context manager it successfully registers and never disables another SDK's globals on shutdown.
- Session identity is exported on request/tool metrics, provider-reported cost is emitted as the custom
  `gen_ai.client.cost.usd` counter, and the generated `service.instance.id` is kept off metric resources.
- Exporter callbacks record per-signal attempts, accepted deliveries, failures, timestamps, and the last error for
  `/otel status` and the `pi-otel:status` event.
- Upstream's docs-site, Biome, and release tooling were not adopted; only the extension source and its tests are
  vendored.

Behavior is otherwise compatible with upstream `0.3.0`: every upstream test passes unmodified, alongside the suites
added here. Exact counts are deliberately not quoted, since they go stale on every change; run `npm test` for the
current total.

## Known upstream defects not fixed here

Found in review, inherited from upstream, and unreachable in this repository's configuration. They are recorded so they
are not mistaken for accepted behavior, and are the natural content of an upstream pull request:

- `stopCmd` signals the PID in its metadata file after checking only that the PID is alive. The metadata is explicitly
  allowed to outlive the dashboard, so a reused PID could belong to an unrelated process.
- `startCmd` opens the dashboard log with `openSync` and never closes the parent's descriptor, leaking one per
  `/otel start` attempt.
- `isRunning` treats any listener on the OTLP gRPC port as the dashboard, so an unrelated service on that port is
  reported as a running dashboard.

The first three are reachable only through the local Aspire launcher, which this repository does not use: its collector
is remote.
