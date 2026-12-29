# @upstart/pi-skills-patch

Pi 1.6.0 is the minimum supported version. Version `0.1.0-alpha.7` includes exact-version `/skills` patches for Pi
1.6.0, 1.7.0, 1.8.0, 1.9.0, and 1.9.1. Apply the
[Pi 1.10.0](https://github.com/nigel-upstart/pi-buildout/blob/main/patches/pi-1.10.0/README.md),
[Pi 1.11.0](https://github.com/nigel-upstart/pi-buildout/blob/main/patches/pi-1.11.0/README.md), and
[Pi 1.12.0](https://github.com/nigel-upstart/pi-buildout/blob/main/patches/pi-1.12.0/README.md) patches from a source
checkout.

After installing the standalone alpha globally from the authenticated CodeArtifact registry
(`npm install -g @upstart/pi-skills-patch@0.1.0-alpha.7`), run `pi-skills-patch` to locate
`@earendil-works/pi-coding-agent`, verify its exact version and baseline checksums, and apply the corresponding patch.
It refuses unknown/mixed states. It locates managed installs through the launcher's `install/current-version` file and
also supports npm bins, Homebrew wrappers, and npm-backed shims. Set `PI_PACKAGE_DIR` if it cannot locate Pi.

**This modifies the installed Pi package; it does not install extensions.**

The router/OTel bundle is separate: `pi install npm:@upstart/pi-router-otel@0.1.1-alpha.12`. Clear, effort, backlinks,
and subagents have separate à-la-carte packages. See
[release instructions](https://github.com/nigel-upstart/pi-buildout/blob/main/packages/README.md) for all install and
manual release steps.
