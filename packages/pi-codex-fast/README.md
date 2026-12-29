# @upstart/pi-codex-fast

Opt in for one Pi session after configuring the
[internal npm registry](https://github.com/nigel-upstart/pi-buildout/blob/main/packages/README.md):

```bash
pi --extension npm:@upstart/pi-codex-fast@0.1.0-alpha.1
```

Requires stable Pi in the range `>=1.11.0 <2.0.0`. This requests priority for OpenAI Codex Responses models. It stops
requesting priority at **December 8, 2026 at 00:00 UTC**; this package does not extend the cutoff. Start Pi without the
flag to opt out. Do not load this package alongside a checkout copy of Codex Fast.

See [Codex Fast](https://github.com/nigel-upstart/pi-buildout#codex-fast) for provider reporting and local diagnostics.
