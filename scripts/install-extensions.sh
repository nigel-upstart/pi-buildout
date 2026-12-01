#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR=$(cd "$(dirname "$(realpath "${BASH_SOURCE[0]}")")/.." && pwd)
AGENT_DIR=${PI_AGENT_DIR:-"${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"}
EXTENSION_DIR="$AGENT_DIR/extensions"
APPLY_SKILLS_PATCH=1
EXTENSIONS=(clear effort markdown-backlinks router subagents otel)
# Remove `npm:pi-otel` from settings first: two Pi lifecycle extensions would duplicate telemetry.
# --without-otel remains available for deployments that cannot export telemetry.
WITH_OTEL=1
INSTALL_EXTENSIONS=1
# The standalone npm package exposes this script as a `pi-skills-patch` bin symlink.
# Resolve BASH_SOURCE for data paths, but use its invocation name to select patch-only mode.
if [[ "$(basename "${BASH_SOURCE[0]}")" == pi-skills-patch ]]; then
  set -- --skip-extensions "$@"
fi
PATCH_FILES=()
PATCH_STATE_FILES=()
UPGRADE_SUMS=()
UPGRADE_PATCHES=()
UPGRADE_ABSENT=()
PATCH_STAGE_DIR=
PATCH_BACKUP_DIR=
PATCH_COMMIT_IN_PROGRESS=0
PATCH_APPLIED=()
EXTENSION_STAGE_DIR=
EXTENSION_TARGET=
EXTENSION_BACKUP=
EXTENSION_COMMIT_IN_PROGRESS=0

restore_applied_files() {
  local restored
  for restored in "${PATCH_APPLIED[@]}"; do
    if [[ -f "$PATCH_BACKUP_DIR/$restored" ]]; then
      cp -p "$PATCH_BACKUP_DIR/$restored" "$PI_PACKAGE_DIR/$restored" \
        || printf 'Could not restore %s\n' "$PI_PACKAGE_DIR/$restored" >&2
    else
      rm -f "$PI_PACKAGE_DIR/$restored" \
        || printf 'Could not remove %s during rollback\n' "$PI_PACKAGE_DIR/$restored" >&2
    fi
  done
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if ((PATCH_COMMIT_IN_PROGRESS)); then
    printf 'Interrupted while applying /skills patch; restoring replaced files.\n' >&2
    restore_applied_files
  fi
  if ((EXTENSION_COMMIT_IN_PROGRESS)); then
    if [[ ! -e "$EXTENSION_TARGET" && ! -L "$EXTENSION_TARGET" && (-e "$EXTENSION_BACKUP" || -L "$EXTENSION_BACKUP") ]]; then
      printf 'Interrupted while installing an extension; restoring %s.\n' "$EXTENSION_TARGET" >&2
      mv "$EXTENSION_BACKUP" "$EXTENSION_TARGET" || true
    fi
  fi
  [[ -z "$EXTENSION_STAGE_DIR" ]] || rm -rf "$EXTENSION_STAGE_DIR" || true
  [[ -z "$EXTENSION_BACKUP" ]] || rm -rf "$EXTENSION_BACKUP" || true
  [[ -z "$PATCH_STAGE_DIR" ]] || rm -rf "$PATCH_STAGE_DIR" || true
  [[ -z "$PATCH_BACKUP_DIR" ]] || rm -rf "$PATCH_BACKUP_DIR" || true
  exit "$status"
}
trap 'exit 130' INT
trap 'exit 143' TERM HUP
trap cleanup EXIT

# An extension may declare its entrypoint through the pi manifest (`pi.extensions`), which is how
# the vendored fork keeps upstream's src/ layout. Everything else uses index.ts at the root.
extension_entrypoint() {
  local manifest="$1/package.json" declared=
  if [[ -f "$manifest" ]]; then
    declared=$(node -e '
      const manifest = require(process.argv[1]);
      const declared = manifest?.pi?.extensions;
      process.stdout.write(Array.isArray(declared) && typeof declared[0] === "string" ? declared[0] : "");
    ' "$manifest")
  fi
  if [[ -z "$declared" ]]; then
    printf 'index.ts\n'
    return 0
  fi
  # Keep the declared path inside the extension directory.
  declared=${declared#./}
  if [[ "$declared" == /* || "$declared" == *..* ]]; then
    printf 'Extension %s declares an unusable entrypoint: %s\n' "$1" "$declared" >&2
    return 1
  fi
  printf '%s\n' "$declared"
}

sha256() {
  if command -v shasum > /dev/null; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum > /dev/null; then
    sha256sum "$1" | awk '{print $1}'
  else
    printf 'A SHA-256 utility (shasum or sha256sum) is required.\n' >&2
    return 1
  fi
}

manifest_checksum() {
  awk -v file="$2" '$2 == file { print $1 }' "$1"
}

matches_checksum() {
  [[ -f "$2" && "$(sha256 "$2")" == "$1" ]]
}

track_patch_file() {
  local candidate existing
  candidate=$1
  for existing in "${PATCH_STATE_FILES[@]}"; do
    [[ "$existing" != "$candidate" ]] || return 0
  done
  PATCH_STATE_FILES+=("$candidate")
}

is_pi_package() {
  [[ -f "$1/package.json" ]] && node -e '
    try {
      const manifest = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
      process.exit(manifest.name === "@earendil-works/pi-coding-agent" ? 0 : 1);
    }
    catch { process.exit(1); }
  ' "$1/package.json"
}

is_managed_launcher() {
  local launcher=$1 managed_root=$2
  # Inspect only: never source or execute a launcher to discover its package.
  if [[ -f "$launcher" ]] && grep -Fq 'PI_MANAGED_INSTALL_ROOT=' "$launcher" \
    && grep -Fq '/install/current-version' "$launcher"; then
    return 0
  fi
  [[ -f "$managed_root/managed-install.json" ]] && node -e '
    try {
      const marker = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, ""));
      process.exit(marker.kind === "pi-managed-install" && marker.schemaVersion === 1 && marker.layout === "releases-v1" ? 0 : 1);
    }
    catch { process.exit(1); }
  ' "$managed_root/managed-install.json"
}

find_pi_package() {
  local path package_dir managed_root managed_version
  path=$(realpath "$1" 2> /dev/null) || return 1
  # Managed launchers live beside install/, rather than inside the active package.
  # Recognize them positively, even when install/ is missing; an unrelated sibling
  # install path must not hijack ordinary wrapper/shim discovery.
  managed_root="$(dirname "$path")/../install"
  if is_managed_launcher "$path" "$managed_root"; then
    if [[ -f "$managed_root/current-version" ]]; then
      managed_version=$(< "$managed_root/current-version")
      if [[ "$managed_version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
        package_dir="$managed_root/releases/$managed_version/node_modules/@earendil-works/pi-coding-agent"
        if is_pi_package "$package_dir" && node -e '
          try {
            const manifest = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
            process.exit(manifest.version === process.argv[2] ? 0 : 1);
          }
          catch { process.exit(1); }
        ' "$package_dir/package.json" "$managed_version"; then
          printf '%s\n' "$(realpath "$package_dir")"
          return 0
        fi
      fi
    fi
    printf 'Could not locate the active managed Pi package under %s. Repair the managed install or set PI_PACKAGE_DIR.\n' "$managed_root" >&2
    return 2
  fi
  # Homebrew's wrapper lives in <formula>/bin while the package is nested under
  # <formula>/libexec/lib/node_modules. Check that layout before walking parents.
  for package_dir in \
    "$(dirname "$path")/../libexec/lib/node_modules/@earendil-works/pi-coding-agent" \
    "$(dirname "$path")/../lib/node_modules/@earendil-works/pi-coding-agent"; do
    if is_pi_package "$package_dir"; then
      printf '%s\n' "$(realpath "$package_dir")"
      return 0
    fi
  done
  path=$(dirname "$path")
  while [[ "$path" != / ]]; do
    if is_pi_package "$path"; then
      printf '%s\n' "$path"
      return 0
    fi
    path=$(dirname "$path")
  done
  return 1
}

find_global_pi_package() {
  local npm_root package_dir
  command -v npm > /dev/null || return 1
  npm_root=$(npm root --global 2> /dev/null) || return 1
  package_dir="$npm_root/@earendil-works/pi-coding-agent"
  is_pi_package "$package_dir" || return 1
  printf '%s\n' "$package_dir"
}

for arg in "$@"; do
  case "$arg" in
    --skip-skill-loading-patch) APPLY_SKILLS_PATCH=0 ;;
    --with-otel) WITH_OTEL=1 ;;
    --without-otel) WITH_OTEL=0 ;;
    --skip-extensions) INSTALL_EXTENSIONS=0 ;;
    -h | --help)
      if ((!INSTALL_EXTENSIONS)); then
        printf 'Usage: pi-skills-patch [--help]\n'
        printf '  Apply only the version-checked /skills runtime patch to the installed Pi package.\n'
      else
        printf 'Usage: %s [--skip-skill-loading-patch] [--without-otel] [--skip-extensions]\n' "$(basename "$0")"
        printf '  --without-otel     omit the bundled OpenTelemetry extension.\n'
        printf '  --skip-extensions  apply only the /skills patch.\n'
        printf '  Remove npm:pi-otel from Pi settings first to avoid duplicate telemetry.\n'
      fi
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$arg" >&2
      exit 2
      ;;
  esac
done

if ((!WITH_OTEL)); then
  EXTENSIONS=(clear effort markdown-backlinks router subagents)
fi
if ((!INSTALL_EXTENSIONS && !APPLY_SKILLS_PATCH)); then
  printf 'Both the patch and extensions were skipped; nothing to install.\n' >&2
  exit 2
fi

PI_PACKAGE_DIR=${PI_PACKAGE_DIR:-}
if [[ -z "$PI_PACKAGE_DIR" ]]; then
  PI_BIN=$(command -v pi || true)
  if [[ -n "$PI_BIN" ]]; then
    discovery_status=0
    PI_PACKAGE_DIR=$(find_pi_package "$PI_BIN") || discovery_status=$?
    # A positively recognized but broken managed install must not redirect patching
    # to an unrelated global Pi. Ordinary version-manager shims retain that fallback.
    if ((discovery_status == 2)); then
      exit 1
    fi
  fi
  # Version-manager shims may not point into the package; use npm's global root.
  if [[ -z "$PI_PACKAGE_DIR" ]]; then
    PI_PACKAGE_DIR=$(find_global_pi_package || true)
  fi
fi
if [[ -z "$PI_PACKAGE_DIR" ]] || ! is_pi_package "$PI_PACKAGE_DIR"; then
  printf 'Could not locate @earendil-works/pi-coding-agent; install Pi >=1.0.1 or set PI_PACKAGE_DIR.\n' >&2
  exit 1
fi
PI_PACKAGE_DIR=$(realpath "$PI_PACKAGE_DIR")
# JavaScript template literals below must reach Node unchanged.
# shellcheck disable=SC2016
PI_VERSION=$(node -e '
  const version = require(process.argv[1]).version;
  const match = typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match || (match[4] && match[4].split(".").some(identifier => /^0\d+$/.test(identifier)))) {
    console.error(`Invalid Pi version: ${String(version)}. Pi >=1.0.1 is required.`);
    process.exit(1);
  }
  const [, major, minor, patch, prerelease] = match;
  if (BigInt(major) < 1n || (BigInt(major) === 1n && BigInt(minor) === 0n && (BigInt(patch) < 1n || (BigInt(patch) === 1n && prerelease)))) {
    console.error(`Unsupported Pi version ${version}; Pi >=1.0.1 is required. Upgrade Pi before installing.`);
    process.exit(1);
  }
  process.stdout.write(version);
' "$PI_PACKAGE_DIR/package.json")

# Every extension is built and tested against Pi 1.6.0, the minimum their package peer ranges declare.
# Keep patch-only mode usable on older releases; fail before touching any installed extensions.
if ((INSTALL_EXTENSIONS)); then
  # shellcheck disable=SC2016
  node -e '
    const version = process.argv[1];
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?/.exec(version);
    if (BigInt(match[1]) < 1n || (BigInt(match[1]) === 1n && (BigInt(match[2]) < 6n || (BigInt(match[2]) === 6n && BigInt(match[3]) === 0n && match[4])))) {
      console.error(`Unsupported Pi version ${version}; installing extensions requires Pi >=1.6.0. Upgrade Pi before installing.`);
      process.exit(1);
    }
  ' "$PI_VERSION"
fi

if ((INSTALL_EXTENSIONS)) && [[ -e "$EXTENSION_DIR/otel" || -L "$EXTENSION_DIR/otel" ]]; then
  # Never replace or remove an unrelated Pi extension occupying the managed name.
  if [[ -L "$EXTENSION_DIR/otel" || ! -f "$EXTENSION_DIR/otel/package.json" ]] \
    || ! node -e 'process.exit(require(process.argv[1]).name === "pi-buildout-otel" ? 0 : 1)' "$EXTENSION_DIR/otel/package.json"; then
    printf 'Cannot replace or remove %s: it is not the managed OTel extension.\n' "$EXTENSION_DIR/otel" >&2
    exit 1
  fi
fi

if ((INSTALL_EXTENSIONS)); then
  # Pi also loads extensions/name.ts. Only retire top-level files that match this checkout's
  # previous layout; an unrelated same-name extension must not be deleted on migration.
  for extension in "${EXTENSIONS[@]}"; do
    for suffix in .ts .test.mjs; do
      legacy_file="$EXTENSION_DIR/$extension$suffix"
      [[ -e "$legacy_file" || -L "$legacy_file" ]] || continue
      if [[ "$suffix" == .ts ]]; then
        legacy_source="$ROOT_DIR/extensions/$extension/index.ts"
      else
        legacy_source="$ROOT_DIR/extensions/$extension/index.test.mjs"
      fi
      if [[ -L "$legacy_file" || ! -f "$legacy_file" || ! -f "$legacy_source" ]] \
        || ! cmp -s "$legacy_file" "$legacy_source"; then
        printf 'Cannot retire %s: it is not a recognized managed legacy extension file.\n' "$legacy_file" >&2
        exit 1
      fi
    done
  done
  for extension in "${EXTENSIONS[@]}"; do
    entrypoint=$(extension_entrypoint "$ROOT_DIR/extensions/$extension")
    if [[ ! -f "$ROOT_DIR/extensions/$extension/$entrypoint" ]]; then
      printf 'Missing packaged extension entrypoint: %s\n' "$ROOT_DIR/extensions/$extension/$entrypoint" >&2
      exit 1
    fi
    # router and the vendored otel fork are multi-module trees without a helpers.ts seam.
    if [[ "$extension" != router && "$extension" != otel && ! -f "$ROOT_DIR/extensions/$extension/helpers.ts" ]]; then
      printf 'Missing packaged extension helper: %s\n' "$ROOT_DIR/extensions/$extension/helpers.ts" >&2
      exit 1
    fi
  done
fi

if ((APPLY_SKILLS_PATCH)); then
  PATCH_DIR="$ROOT_DIR/patches/pi-$PI_VERSION"
  PATCH_FILE="$PATCH_DIR/skills.patch"
  BASELINE_SUMS="$PATCH_DIR/baseline.sha256"
  BASELINE_ABSENT="$PATCH_DIR/baseline.absent"
  PATCHED_SUMS="$PATCH_DIR/patched.sha256"
  if [[ ! -f "$PATCH_FILE" || ! -f "$BASELINE_SUMS" || ! -f "$BASELINE_ABSENT" || ! -f "$PATCHED_SUMS" ]]; then
    printf 'No complete /skills patch exists for pi %s. Use --skip-skill-loading-patch.\n' "$PI_VERSION" >&2
    exit 1
  fi

  while read -r checksum file extra; do
    if [[ ! "$checksum" =~ ^[0-9a-f]{64}$ || -z "$file" || -n "${extra:-}" || "$file" == /* || "$file" == ".." || "$file" == ../* || "$file" == */../* || "$file" == */.. ]]; then
      printf 'Patched checksum manifest contains an invalid entry.\n' >&2
      exit 1
    fi
    PATCH_FILES+=("$file")
    track_patch_file "$file"
  done < "$PATCHED_SUMS"
  if ((${#PATCH_FILES[@]} == 0)); then
    printf 'Patched checksum manifest is empty.\n' >&2
    exit 1
  fi

  for upgrade_sums in "$PATCH_DIR"/*-patched.sha256; do
    local_upgrade_sums_name=
    [[ -f "$upgrade_sums" ]] || continue
    upgrade_patch=${upgrade_sums%-patched.sha256}-upgrade.patch
    if [[ ! -f "$upgrade_patch" ]]; then
      printf 'The /skills upgrade state %s for pi %s is incomplete.\n' "$(basename "$upgrade_sums")" "$PI_VERSION" >&2
      exit 1
    fi
    UPGRADE_SUMS+=("$upgrade_sums")
    UPGRADE_PATCHES+=("$upgrade_patch")
    # Optional, and empty when the state contains every patched file. Lists paths that must not exist in
    # that state, so a patch which adds a file can still describe the states that predate it.
    upgrade_absent=${upgrade_sums%-patched.sha256}-absent
    [[ -f "$upgrade_absent" ]] || upgrade_absent=
    UPGRADE_ABSENT+=("$upgrade_absent")
    local_upgrade_sums_name=$(basename "$upgrade_sums")
    while read -r checksum file extra; do
      if [[ ! "$checksum" =~ ^[0-9a-f]{64}$ || -z "$file" || -n "${extra:-}" || "$file" == /* || "$file" == ".." || "$file" == ../* || "$file" == */../* || "$file" == */.. ]]; then
        printf 'Upgrade checksum manifest %s contains an invalid entry.\n' "$local_upgrade_sums_name" >&2
        exit 1
      fi
      track_patch_file "$file"
    done < "$upgrade_sums"
    if [[ -n "$upgrade_absent" ]]; then
      local_upgrade_absent_name=$(basename "$upgrade_absent")
      while read -r file extra; do
        [[ -n "$file" ]] || continue
        if [[ -n "${extra:-}" || "$file" == /* || "$file" == ".." || "$file" == ../* || "$file" == */../* || "$file" == */.. ]]; then
          printf 'Upgrade absent manifest %s contains an invalid entry.\n' "$local_upgrade_absent_name" >&2
          exit 1
        fi
        track_patch_file "$file"
      done < "$upgrade_absent"
    fi
  done
  for upgrade_patch in "$PATCH_DIR"/*-upgrade.patch; do
    [[ -f "$upgrade_patch" ]] || continue
    upgrade_sums=${upgrade_patch%-upgrade.patch}-patched.sha256
    if [[ ! -f "$upgrade_sums" ]]; then
      printf 'The /skills upgrade state %s for pi %s is incomplete.\n' "$(basename "$upgrade_patch")" "$PI_VERSION" >&2
      exit 1
    fi
  done

  package_is_baseline=1
  package_is_patched=1
  for file in "${PATCH_FILES[@]}"; do
    patched_checksum=$(manifest_checksum "$PATCHED_SUMS" "$file")
    baseline_checksum=$(manifest_checksum "$BASELINE_SUMS" "$file")
    if [[ ! "$patched_checksum" =~ ^[0-9a-f]{64}$ ]]; then
      printf 'Patched checksum manifest is invalid for %s.\n' "$file" >&2
      exit 1
    fi
    if grep -Fxq "$file" "$BASELINE_ABSENT"; then
      if [[ -n "$baseline_checksum" ]]; then
        printf 'Baseline manifests conflict for %s.\n' "$file" >&2
        exit 1
      fi
      [[ ! -e "$PI_PACKAGE_DIR/$file" && ! -L "$PI_PACKAGE_DIR/$file" ]] || package_is_baseline=0
    else
      if [[ ! "$baseline_checksum" =~ ^[0-9a-f]{64}$ ]]; then
        printf 'Baseline checksum manifest is invalid for %s.\n' "$file" >&2
        exit 1
      fi
      matches_checksum "$baseline_checksum" "$PI_PACKAGE_DIR/$file" || package_is_baseline=0
    fi
    matches_checksum "$patched_checksum" "$PI_PACKAGE_DIR/$file" || package_is_patched=0
  done

  MATCHED_UPGRADE_PATCH=
  for upgrade_index in "${!UPGRADE_SUMS[@]}"; do
    upgrade_sums=${UPGRADE_SUMS[$upgrade_index]}
    upgrade_absent=${UPGRADE_ABSENT[$upgrade_index]}
    upgrade_matches=1
    for file in "${PATCH_STATE_FILES[@]}"; do
      upgrade_checksum=$(manifest_checksum "$upgrade_sums" "$file")
      if [[ -n "$upgrade_absent" ]] && grep -Fxq "$file" "$upgrade_absent"; then
        if [[ -n "$upgrade_checksum" ]]; then
          printf 'Upgrade manifests conflict for %s in %s.\n' "$file" "$(basename "$upgrade_sums")" >&2
          exit 1
        fi
        [[ ! -e "$PI_PACKAGE_DIR/$file" && ! -L "$PI_PACKAGE_DIR/$file" ]] || upgrade_matches=0
        continue
      fi
      if [[ ! "$upgrade_checksum" =~ ^[0-9a-f]{64}$ ]]; then
        printf 'Upgrade checksum manifest %s is invalid for %s.\n' "$(basename "$upgrade_sums")" "$file" >&2
        exit 1
      fi
      matches_checksum "$upgrade_checksum" "$PI_PACKAGE_DIR/$file" || upgrade_matches=0
    done
    if ((upgrade_matches)); then
      if [[ -n "$MATCHED_UPGRADE_PATCH" ]]; then
        printf 'Installed pi %s matches multiple /skills upgrade states; refusing to modify it.\n' "$PI_VERSION" >&2
        exit 1
      fi
      MATCHED_UPGRADE_PATCH=${UPGRADE_PATCHES[$upgrade_index]}
    fi
  done

  if ((package_is_patched)); then
    APPLY_SKILLS_PATCH=0
    printf '/skills patch for pi %s is already applied.\n' "$PI_VERSION"
  else
    if [[ -n "$MATCHED_UPGRADE_PATCH" ]]; then
      PATCH_TO_APPLY=$MATCHED_UPGRADE_PATCH
      printf 'Upgrading a previously applied /skills patch for pi %s.\n' "$PI_VERSION"
    elif ((!package_is_baseline)); then
      printf 'Installed pi %s does not match this patch baseline; refusing to modify it.\n' "$PI_VERSION" >&2
      exit 1
    else
      PATCH_TO_APPLY="$PATCH_FILE"
    fi

    command -v patch > /dev/null || {
      printf 'The patch utility is required.\n' >&2
      exit 1
    }
    PATCH_STAGE_DIR=$(mktemp -d "$PI_PACKAGE_DIR/.pi-skills-patch.XXXXXX")
    PATCH_BACKUP_DIR=$(mktemp -d "$PI_PACKAGE_DIR/.pi-skills-backup.XXXXXX")
    for file in "${PATCH_STATE_FILES[@]}"; do
      mkdir -p "$(dirname "$PATCH_STAGE_DIR/$file")" "$(dirname "$PATCH_BACKUP_DIR/$file")"
      if [[ -f "$PI_PACKAGE_DIR/$file" ]]; then
        cp -p "$PI_PACKAGE_DIR/$file" "$PATCH_STAGE_DIR/$file"
        cp -p "$PI_PACKAGE_DIR/$file" "$PATCH_BACKUP_DIR/$file"
      fi
    done
    patch --batch --forward --strip=1 --directory="$PATCH_STAGE_DIR" < "$PATCH_TO_APPLY" > /dev/null
    for file in "${PATCH_FILES[@]}"; do
      patched_checksum=$(manifest_checksum "$PATCHED_SUMS" "$file")
      if ! matches_checksum "$patched_checksum" "$PATCH_STAGE_DIR/$file"; then
        printf 'Staged /skills patch produced an unexpected %s.\n' "$file" >&2
        exit 1
      fi
    done
  fi
fi

if ((INSTALL_EXTENSIONS)); then
  mkdir -p "$EXTENSION_DIR"
  for extension in "${EXTENSIONS[@]}"; do
    EXTENSION_STAGE_DIR=$(mktemp -d "$EXTENSION_DIR/.${extension}.XXXXXX")
    entrypoint=$(extension_entrypoint "$ROOT_DIR/extensions/$extension")
    # A `package.json` travels with the extension so its runtime imports resolve outside this
    # repository, and a `package-lock.json` travels with it so the installed tree gets the exact
    # versions this repository tests. `LICENSE` and `NOTICE` travel with it because installing is
    # redistribution: the vendored Apache-2.0 source must keep its notices. `node_modules` is pruned
    # rather than copied: dependencies are installed into the staged tree below from that manifest, so
    # the installed tree never inherits this repository's development tree.
    while IFS= read -r -d '' source_file; do
      relative_file=${source_file#"$ROOT_DIR/extensions/$extension/"}
      mkdir -p "$EXTENSION_STAGE_DIR/$(dirname "$relative_file")"
      cp "$source_file" "$EXTENSION_STAGE_DIR/$relative_file"
      # `test` directories are pruned wholesale rather than relying on the `*.test.*`
      # name filter: test material that is not named that way (fixtures, helpers)
      # would otherwise be published into the installed extension.
    done < <(find "$ROOT_DIR/extensions/$extension" -name node_modules -prune -o -name dist -prune -o -name test -prune -o -type f ! -name '*.test.*' \( -name '*.ts' -o -name 'package.json' -o -name 'package-lock.json' -o -name 'LICENSE' -o -name 'LICENSE.*' -o -name 'NOTICE' -o -name 'NOTICE.*' \) -print0)

    # Runtime dependencies are installed before the atomic swap, so a failed or offline install leaves
    # the previously working extension tree in place instead of publishing one that cannot load.
    if [[ -f "$EXTENSION_STAGE_DIR/package.json" ]] && node -e 'const d = require(process.argv[1]).dependencies; process.exit(d && Object.keys(d).length > 0 ? 0 : 1)' "$EXTENSION_STAGE_DIR/package.json"; then
      # `npm ci` when a lockfile shipped: it installs the exact tree this repository tested and fails
      # rather than silently resolving something new.
      if [[ -f "$EXTENSION_STAGE_DIR/package-lock.json" ]]; then
        install_command=(npm ci --omit=dev --prefer-offline --no-audit --no-fund --ignore-scripts)
      else
        install_command=(npm install --omit=dev --prefer-offline --no-audit --no-fund --ignore-scripts)
      fi
      if ! (cd "$EXTENSION_STAGE_DIR" && "${install_command[@]}" > /dev/null); then
        printf 'Could not install runtime dependencies for %s; leaving the existing extension in place.\n' "$extension" >&2
        exit 1
      fi
      # Resolve every declared dependency the way pi will at load time, from the entrypoint that
      # imports them. A dependency that installs but does not resolve would otherwise surface as a
      # broken pi session rather than a failed install.
      # The single quotes are deliberate: ${directory} is a JavaScript template literal evaluated by
      # node, not a shell expansion.
      # shellcheck disable=SC2016
      if ! node -e '
      const { createRequire } = require("module");
      const [directory, entrypoint] = process.argv.slice(1);
      const resolver = createRequire(`${directory}/${entrypoint}`);
      for (const name of Object.keys(require(`${directory}/package.json`).dependencies)) resolver.resolve(name);
    ' "$EXTENSION_STAGE_DIR" "$entrypoint"; then
        printf 'Runtime dependencies for %s did not resolve; leaving the existing extension in place.\n' "$extension" >&2
        exit 1
      fi
    fi

    EXTENSION_TARGET="$EXTENSION_DIR/$extension"
    EXTENSION_BACKUP="$EXTENSION_STAGE_DIR.backup"
    EXTENSION_COMMIT_IN_PROGRESS=1
    if [[ -e "$EXTENSION_TARGET" || -L "$EXTENSION_TARGET" ]]; then
      mv "$EXTENSION_TARGET" "$EXTENSION_BACKUP"
    fi
    if ! mv "$EXTENSION_STAGE_DIR" "$EXTENSION_TARGET"; then
      printf 'Could not install %s; restoring its previous extension tree.\n' "$extension" >&2
      rm -rf "$EXTENSION_TARGET"
      if [[ -e "$EXTENSION_BACKUP" || -L "$EXTENSION_BACKUP" ]]; then
        mv "$EXTENSION_BACKUP" "$EXTENSION_TARGET"
      fi
      EXTENSION_COMMIT_IN_PROGRESS=0
      exit 1
    fi
    EXTENSION_STAGE_DIR=
    rm -rf "$EXTENSION_BACKUP"
    EXTENSION_BACKUP=
    EXTENSION_TARGET=
    EXTENSION_COMMIT_IN_PROGRESS=0
  done

  # Legacy files were checked against this checkout before installation; recheck before
  # deletion in case another process changed one while dependencies were being installed.
  for extension in "${EXTENSIONS[@]}"; do
    for suffix in .ts .test.mjs; do
      legacy_file="$EXTENSION_DIR/$extension$suffix"
      [[ -e "$legacy_file" || -L "$legacy_file" ]] || continue
      if [[ "$suffix" == .ts ]]; then
        legacy_source="$ROOT_DIR/extensions/$extension/index.ts"
      else
        legacy_source="$ROOT_DIR/extensions/$extension/index.test.mjs"
      fi
      if [[ -L "$legacy_file" || ! -f "$legacy_file" || ! -f "$legacy_source" ]] \
        || ! cmp -s "$legacy_file" "$legacy_source"; then
        printf 'Cannot retire %s: it changed during installation.\n' "$legacy_file" >&2
        exit 1
      fi
      rm -f "$legacy_file"
    done
  done
fi

if [[ -n "$PATCH_STAGE_DIR" ]]; then
  PATCH_COMMIT_IN_PROGRESS=1
  for file in "${PATCH_FILES[@]}"; do
    # Record before rename so cleanup can recover even if interrupted immediately after it.
    PATCH_APPLIED+=("$file")
    if ! mv "$PATCH_STAGE_DIR/$file" "$PI_PACKAGE_DIR/$file"; then
      printf 'Could not apply /skills patch; restoring replaced files.\n' >&2
      restore_applied_files
      PATCH_COMMIT_IN_PROGRESS=0
      exit 1
    fi
  done
  PATCH_COMMIT_IN_PROGRESS=0
  printf 'Applied /skills patch for pi %s\n' "$PI_VERSION"
fi

if ((INSTALL_EXTENSIONS && !WITH_OTEL)) && [[ -d "$EXTENSION_DIR/otel" ]]; then
  rm -rf "$EXTENSION_DIR/otel"
  printf 'Removed the previously managed OTel extension (--without-otel).\n'
fi

if ((INSTALL_EXTENSIONS)); then
  printf 'Installed pi extensions from %s\n' "$ROOT_DIR/extensions"
  printf 'Destination: %s\n' "$EXTENSION_DIR"
  printf 'Run /reload in an active pi session to load changes.\n'
fi
