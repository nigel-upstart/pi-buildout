# Pi 1.9.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.9.0`. It reuses the shared
[TypeScript overlay](../../pi-overlay) and existing CLI/RPC wrappers. The
[1.9.0 integration patch](../../pi-overlay/versions/1.9.0/integration.patch) rebases the 1.8.0 edits: trusted project
`.agents/skills/` entries appear in the catalog but stay inactive until enabled. Checkout-relative entries require
trust in each checkout; reload won't save implicit trust if a variable-based entry could become checkout-relative
on the next launch.

Apply it from the checkout without installing extensions:

```bash
./scripts/install-extensions.sh --skip-extensions
pi skills list
```

To activate this checkout's skills for just one invocation, use `pi --skill ./.agents/skills`. In interactive mode,
`/skills add ./.agents/skills --session` activates them in that session.

The [manifest](../../pi-overlay/versions/1.9.0/upstream.json) pins the release source and npm tarball. The installer
accepts only a matching clean baseline or the exact already-patched state. Regenerate or verify the patch with:

```bash
node scripts/build-pi-patch.mjs --version 1.9.0
node scripts/build-pi-patch.mjs --version 1.9.0 --check
```

The patch-drift workflow exercises the published CLI and RPC entrypoints, including opt-in activation and
explicit `--skill` with `--no-skills`.
