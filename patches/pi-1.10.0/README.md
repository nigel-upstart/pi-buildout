# Pi 1.10.0 `/skills` patch

This patch makes skill activation opt-in for the exact npm release `@earendil-works/pi-coding-agent@1.10.0`.
It carries forward the [Pi 1.9.1 patch](../pi-1.9.1/README.md) with the same activation and checkout-trust behavior.

From this checkout, apply only the patch with `./scripts/install-extensions.sh --skip-extensions`. For activation
examples, see the [Pi 1.9.0 patch guide](../pi-1.9.0/README.md).

The [manifest](../../pi-overlay/versions/1.10.0/upstream.json) pins the source archive and npm tarball. Regenerate or
verify the patch with:

```bash
node scripts/build-pi-patch.mjs --version 1.10.0
node scripts/build-pi-patch.mjs --version 1.10.0 --check
```
