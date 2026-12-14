# Pi 1.0.0 `/skills` patch

This backport makes skill activation opt-in for the exact npm release `@earendil-works/pi-coding-agent@1.0.0`.
It carries the [Pi 1.9.1 patch's skill activation and trust behavior](../pi-1.9.1/README.md). The extensions in this
repository still require Pi 1.6.0 or newer.

From this checkout, apply only the patch:

```bash
./scripts/install-extensions.sh --skip-extensions
pi skills list
```

Set `PI_PACKAGE_DIR` to the Pi 1.0.0 package directory if the installer cannot find it. The installer verifies the
exact package baseline and refuses unknown or mixed states. For activation examples, see the
[Pi 1.9.0 patch guide](../pi-1.9.0/README.md).

The [manifest](../../pi-overlay/versions/1.0.0/upstream.json) pins the source archive and npm tarball. Regenerate or
verify the patch with:

```bash
node scripts/build-pi-patch.mjs --version 1.0.0
node scripts/build-pi-patch.mjs --version 1.0.0 --check
```
