# Pi 1.9.1 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.9.1`. It rebases the
[Pi 1.9.0 integration](../../pi-overlay/versions/1.9.0/integration.patch) without changing its behavior, and pins the
exact 1.9.1 npm baseline. See the [Pi 1.9.0 patch guide](../pi-1.9.0/README.md) for installation and activation examples.

The [manifest](../../pi-overlay/versions/1.9.1/upstream.json) pins the 1.9.1 source archive and npm tarball. Regenerate
or verify the patch with:

```bash
node scripts/build-pi-patch.mjs --version 1.9.1
node scripts/build-pi-patch.mjs --version 1.9.1 --check
```
