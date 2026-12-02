# @upstart/pi-router-otel

Alpha Pi package for the router and its vendored OTel companion. `pi install npm:@upstart/pi-router-otel@0.1.1-alpha.11`
loads both extensions with their runtime dependencies. The independent clear, effort, backlinks, and subagents
extensions are separate à-la-carte packages. It does **not** apply the separate `/skills` runtime patch.

OTel is **on by default** and exports traces, metrics, and logs to `https://corp-otel-staging-1.upstart.com` using
`http/protobuf`, GenAI span names, `pi-coding-agent` as the service, and **full prompt/tool content capture**. Review
this before installation. Set `PI_OTEL_DISABLED=1` (or `otel.enabled=false` in Pi settings) to disable export, or
override individual OTel settings. If `npm:pi-otel` is installed separately, remove it first to avoid duplicate
instrumentation.

**Unreleased behavior change:** the next release after `0.1.1-alpha.9` removes the OTel `spanNaming: "legacy"` mode
([#45](https://github.com/nigel-upstart/pi-buildout/issues/45)). Spans always use the GenAI names, and the
`otel.spanNaming` setting and `PI_OTEL_SPAN_NAMING` variable are ignored. Installs that set `legacy` stop emitting
`pi.interaction`, `pi.llm_request`, and `pi.tool.*` span names. `pi.*` attributes are unchanged. See the
[span-name migration note](https://github.com/nigel-upstart/pi-buildout/blob/main/extensions/otel/README.md#span-names).

The fork retains its Apache-2.0 license in `dist/extensions/otel/LICENSE`; attribution is in `dist/ATTRIBUTION.md`. For
release steps and independent patch-package installation see
[release instructions](https://github.com/nigel-upstart/pi-buildout/blob/main/packages/README.md).
