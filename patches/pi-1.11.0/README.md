# Pi 1.11.0 `/skills` patch

This patch makes skill activation opt-in for `@earendil-works/pi-coding-agent@1.11.0`. It carries forward the
[Pi 1.10.0 patch](../pi-1.10.0/README.md) with the same activation and project-trust behavior.

From this checkout, apply the patch with `./scripts/install-extensions.sh --skip-extensions`. For activation examples,
see the [Pi 1.9.0 patch guide](../pi-1.9.0/README.md).

The [manifest](../../pi-overlay/versions/1.11.0/upstream.json) pins the upstream source and npm artifacts.

```bash
node scripts/build-pi-patch.mjs --version 1.11.0
node scripts/build-pi-patch.mjs --version 1.11.0 --check
```
