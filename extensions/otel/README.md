# `extensions/otel`

A vendored, `pi-buildout`-owned fork of [`pi-otel`](https://github.com/NikiforovAll/pi-otel), imported at revision
`bf00f530d3667375a5317a0f425d0918e6cfac7e` (release `0.3.0`, Apache-2.0).

## Status

The fork is implemented, tested, CI-gated, and installed by default in the extension bundle and checkout installer.
It is opt-out: `PI_OTEL_DISABLED=1` or `otel.enabled=false` disables export; `--without-otel` omits it from the checkout
installer. **Its default profile exports full prompt/tool content to the staging collector**, so review it before
installation. Provider scoping lets a foreign OTel SDK own the global providers without disabling Pi telemetry.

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
signals on. Environment variables and Pi `otel` settings still override these defaults.

All three signals on is the intended default: `otel.signals.{traces,metrics,logs}` each resolve `true` unless set to
`false`, and `PI_OTEL_METRICS` / `PI_OTEL_LOGS` override the latter two. Any subset works on its own; a metrics-only or
logs-only configuration exports that signal and records no spans. Full capture can include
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

### Why the default stays at 60 KiB

The default was checked against the `corp-otel-gateway` collector that the bundled endpoint points at
([#48](https://github.com/nigel-upstart/pi-buildout/issues/48)). Raising it would not get more content into Datadog,
and it would make it more likely that the gateway rejects a whole export batch. The limits below come from the gateway
configuration at `teamupstart/corp-otel-gateway@68c6419` (merged `main`, image `opentelemetry-collector-contrib:0.158.0`).
The running pods were not inspected. The two measured rows come from that same image run locally.

| Stage | Limit | Source |
| --- | --- | --- |
| Datadog APM span tags | String values over **25,000 bytes** are cut to 25,000 bytes plus `...` | Measured, plus `MaxMetaValLen` in `datadog-agent/pkg/trace` v0.80.2, pinned by `datadogexporter` v0.158.0 |
| Gateway OTLP/HTTP receiver | **20 MiB** per request body, counted after decompression. A larger request is rejected whole with HTTP 400 | Measured, plus `confighttp` v0.158.0 default (the gateway sets no `max_request_body_size`) |
| Gateway OTLP/gRPC receiver (staging only) | **4 MiB** per message | grpc-go default (the gateway sets no `max_recv_msg_size_mib`) |
| Gateway `filter/limits` | Drops spans with more than 128 attributes, by count, not size | `collector-config.yaml` |
| Gateway `batch/traces` | Batches of 1,024 spans (at most 10,000), flushed every 10 s, merged across clients. This runs after the receiver, so the 20 MiB limit still applies to each client export | `collector-config.yaml` |
| Gateway `memory_limiter` | Refuses data above 55% of the container memory limit (about 563 MiB of 1 GiB), and forces GC at 80%. Staging and prod are both 1 GiB at `68c6419`; #48 gave 2 GiB for prod, which is out of date | `collector-config.yaml`, staging-1 and prod Helm values |
| S3 raw archive (`awss3/traces`) | Keeps the full value. Each batch holds up to 10,000 spans from all clients for 1 minute, in a 32 MiB byte-sized queue | `collector-config.yaml` |

What this means for the cap:

- **Datadog shows at most 25,000 bytes of any content attribute.** The 60 KiB default already sends more than Datadog
  keeps, so raising it only adds bytes that Datadog drops. The S3 raw archive is the only sink that keeps the rest.
- **Larger caps make it easier to fill the receiver limit.** A tool span carries the cap four times: the input as
  `pi.tool.input` and `gen_ai.tool.call.arguments`, and the result as `pi.tool.output` and `gen_ai.tool.call.result`.
  A chat span carries it twice, and `gen_ai.input.messages` reaches the cap in any long session because it holds the
  whole conversation. By default the SDK's `BatchSpanProcessor` sends up to 512 spans per request and flushes every 5
  seconds. The exporter also does not compress unless `OTEL_EXPORTER_OTLP_COMPRESSION` is set.
  The table shows the most tool spans that reach the cap which fit in one request under the 20 MiB limit. It counts
  attribute values only, so the real number is lower once OTLP encoding and the other spans in the batch are added.

  | Cap | Tool spans that reach the cap, per request (at most) |
  | --- | --- |
  | 60 KiB (default) | 85 |
  | 256 KiB | 19 |
  | 1 MiB | 4 |

  Compression does not help, because the limit applies after decompression. The SDK does not retry a 400, so every span
  in a rejected request is lost. Over gRPC the limit is 4 MiB, so the 60 KiB default allows at most 17.
- **The cap applies only to span content attributes.** This setting does not clamp log record bodies, including bodies
  that other extensions send through `pi-otel:log`. So Datadog's log-size limits do not bear on choosing it.

A deployment that exports to a different collector, or one that needs full values in the S3 archive, can still raise
`otel.maxAttributeBytes`. The content of every span exported in one 5-second batch, plus encoding overhead, needs to
stay under that receiver's request limit. That content is up to 4 × cap per tool span and 2 × cap per chat span.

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

## Startup, `/otel`, and unreachable endpoints

Export is on from `session_start` whenever the extension resolves enabled; no command is needed. Upstream gated SDK
wiring on a one-shot 300 ms TCP probe, so a collector that was briefly unreachable at startup cost the whole session's
telemetry until someone ran `/otel start` or `/otel connect`. This fork wires unconditionally:

- Startup does not wait on the network. A collector that comes up later is picked up by the exporters' own retry
  schedule, with no command.
- While the endpoint is down, nothing is written to the terminal. Spans, metrics, and log records wait in the SDK's
  bounded batch queues as usual; a batch whose export fails after the exporter's retries is dropped, not retained for
  replay, and a full queue drops new records. Records still queued when the collector returns, such as a recent
  `pi.session.start`, are delivered normally.
- The diag bridge drops OTel's own diagnostics while an export is in flight or the latest one failed, so no backlog of
  export errors is delivered when the collector returns.
- Shutdown gives the final flush up to two seconds, then closes the exporter connections and cancels pending retries
  so a hung collector cannot stall `/clear` or keep the process alive.

`/otel` only changes that state. `/otel stop` stops a local dashboard if one is running and disables export for the
rest of the pi process, including across `/clear`, `/reload`, and `/resume`. `/otel start` resumes it at the local
dashboard when one comes up and at the resolved endpoint otherwise. `/otel connect` repoints and resumes.
`otel.enabled: false` and `PI_OTEL_DISABLED=1` remain complete opt-outs that no command can override.

## Provider ownership and export health

Trace, metric, and log providers are extension-scoped. The fork never registers them as global providers, so a different
SDK can coexist in the same process and remains untouched when Pi shuts down. Pi's span parentage is explicit, and shell
propagation serializes the active Pi span context directly; automatic instrumentation owned by some other SDK continues
to use that SDK's globals.

`/otel status` reports five distinct facts: resolved enablement, the live export state (`active`, `stopped`, or
inactive), configured signals, endpoint TCP reachability, and the last accepted or failed OTLP export for each signal.
“Accepted” means the configured OTLP endpoint returned success; it does not claim that a downstream backend indexed the
payload. The check is observational and never gates launch.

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
  protocol. Announcing unconditionally rewired the SDK away from its endpoint to one that never started.
- The SDK is wired at `session_start` without upstream's reachability gate. Export-failure diagnostics are kept out of
  the log pipeline, shutdown is bounded, `/otel stop` / `/otel start` disable and resume export at runtime, and
  `/otel status` reports the live export state.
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
