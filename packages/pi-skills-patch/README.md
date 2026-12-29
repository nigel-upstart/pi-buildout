# @upstart/pi-skills-patch

Packages built from this checkout include exact-version patches for the five newest stable Pi releases. The current set
is 1.9.0, 1.9.1, 1.10.0, 1.11.0, and 1.12.0. The patch set advances with each adopted stable release.

Run `pi-skills-patch` from a package built with this patch set to locate `@earendil-works/pi-coding-agent`, verify its
exact version and baseline checksums, and apply the corresponding patch. From a source checkout, run
`./scripts/install-extensions.sh --skip-extensions`. Published alpha packages carry the patch set from their build. It
refuses unknown/mixed states. It locates managed installs through the launcher's `install/current-version` file and also
supports npm bins, Homebrew wrappers, and npm-backed shims. Set `PI_PACKAGE_DIR` if it cannot locate Pi.

**This modifies the installed Pi package; it does not install extensions.**

The router/OTel bundle is separate: `pi install npm:@upstart/pi-router-otel@0.1.1-alpha.12`. Clear, effort, backlinks,
and subagents have separate à-la-carte packages. See
[release instructions](https://github.com/nigel-upstart/pi-buildout/blob/main/packages/README.md) for all install and
manual release steps.
