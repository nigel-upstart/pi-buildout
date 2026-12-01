# Pi 1.7.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.7.0`. It reuses the shared
[TypeScript overlay](../../pi-overlay) and the 1.6.0 CLI/RPC wrappers. The
[1.7.0 integration patch](../../pi-overlay/versions/1.7.0/integration.patch) uses Pi's existing interactive `resolvePath`
import instead of modifying it, reducing the runtime seam to 46 lines.

Apply the patch from the checkout without installing extensions:

```bash
./scripts/install-extensions.sh --skip-extensions
pi skills list
```

The [manifest](../../pi-overlay/versions/1.7.0/upstream.json) pins the release source and npm tarball. The installer
accepts only a clean matching baseline (or the exact already-patched state); do not apply this to other Pi versions.
Regenerate or verify the patch with:

```bash
node scripts/build-pi-patch.mjs --version 1.7.0
node scripts/build-pi-patch.mjs --version 1.7.0 --check
```

The patch-drift workflow tests the published package with the real CLI and RPC entrypoints, including catalog-only
skills staying inactive and explicit `--skill` still working with `--no-skills`.
