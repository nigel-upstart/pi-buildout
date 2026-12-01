# @upstart/pi-skills-patch

Pi 1.6.0 is the minimum supported version. This checkout contains exact-version `/skills` patches for Pi 1.6.0 and
1.7.0. The published `0.1.0-alpha.4` includes the Pi 1.6.0 patch but not 1.7.0. For Pi 1.7.0, run
`./scripts/install-extensions.sh --skip-extensions` from this checkout until the next standalone package release.

After installing the standalone alpha globally from the authenticated CodeArtifact registry
(`npm install -g @upstart/pi-skills-patch@0.1.0-alpha.4`), run `pi-skills-patch` to locate
`@earendil-works/pi-coding-agent`, verify its exact version and baseline checksums, and apply the corresponding patch.
It refuses unknown/mixed states. It locates managed installs through the launcher's `install/current-version` file and
also supports npm bins, Homebrew wrappers, and npm-backed shims. Set `PI_PACKAGE_DIR` if it cannot locate Pi.

**This modifies the installed Pi package; it does not install extensions.**

The router/OTel bundle is separate: `pi install npm:@upstart/pi-router-otel@0.1.1-alpha.9`. Clear, effort, backlinks,
and subagents have separate à-la-carte packages. See
[release instructions](https://github.com/nigel-upstart/pi-buildout/blob/main/packages/README.md) for all install and
manual release steps.
