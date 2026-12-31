#!/bin/sh
# Boot the DSH web host on the harness's own bundled Node rather than Electron-as-node.
#
# WHY (measured 2026-11-29 on dsh 0.2.2-rc.5, still true on 0.3.0-rc.2):
#   Paseo's provider runs ONE `dsh web` host for every session it serves. The
#   vendor `dsh` CLI runs Electron as node, whose V8 pointer-compression cage
#   caps the JS heap at 4192 MB: --max-old-space-size is clamped, and NODE_OPTIONS
#   is refused ("Node.js environment variables are disabled because this process
#   is invoked by other apps"). The host reached that ceiling and aborted
#   (node::OOMErrorHandler -> abort), failing all 9 attached sessions at once.
#   Plain Node, which the harness already ships, honours the flag (12480 MB at
#   --max-old-space-size=12288).
#
#   Plain Node cannot read app.asar, so the archive is extracted once per app
#   version into $DSH_WEB_RUNTIME_ROOT and the host runs from that tree. The
#   harness reads the archive's version and size to decide whether to re-extract.
#
#   Where the app bundle is not installed, fall back to `dsh` on PATH: it has no
#   heap ceiling, but a provider that answers beats one that cannot start.
#
# Standing instruction: if the host's RSS passes ~9 GB, split into one
# host per project rather than raise the ceiling again — a bigger single process
# only moves the blast radius, it does not shrink it.
#
# Rollback: set the provider's `command` back to ["dsh"].
set -eu

# Paseo probes this launcher with `--version` under a MINIMAL environment: no
# HOME. With `set -u` the NODE lookup below then died with "HOME: unbound
# variable" and exit 1, which Paseo reported as "dsh did not answer --version"
# and treated as the provider being unavailable. Derive HOME from the password
# database instead.
if [ -z "${HOME:-}" ]; then
  HOME="$(eval echo "~$(id -un)")"
  export HOME
fi

# Runtime selection, used by both --version and boot:
#   1. explicit DSH_APP_BUNDLE override
#   2. valid provider-managed runtime named by
#      <PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/current
#   3. installed /Applications/DeepSeek Harness.app
#   4. dsh on PATH (handled below when no app bundle has app.asar)
# An absent/invalid managed pointer falls through with a warning.
PASEO_HOME="${PASEO_HOME:-$HOME/.paseo}"
export PASEO_HOME
PLUGIN_DATA_DIR="${DSH_WEB_PLUGIN_DATA_DIR:-$PASEO_HOME/plugin-data/dsh-web-provider}"
RUNTIMES_DIR="$PLUGIN_DATA_DIR/runtimes"
if [ -n "${DSH_APP_BUNDLE:-}" ]; then
  APP="$DSH_APP_BUNDLE"
elif [ -f "$RUNTIMES_DIR/current" ]; then
  managed_version="$(tr -d ' \t\r\n' < "$RUNTIMES_DIR/current" 2>/dev/null || true)"
  managed_bundle="$RUNTIMES_DIR/$managed_version/DeepSeek Harness.app"
  if [ -n "$managed_version" ] \
    && printf '%s' "$managed_version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$' \
    && [ -f "$managed_bundle/Contents/Info.plist" ] \
    && [ -f "$managed_bundle/Contents/Resources/app.asar" ]; then
    APP="$managed_bundle"
  else
    echo "dsh-web-host: ignoring invalid managed runtime pointer in $RUNTIMES_DIR/current; falling back to the Desktop app" >&2
    APP="/Applications/DeepSeek Harness.app"
  fi
else
  APP="/Applications/DeepSeek Harness.app"
fi
ASAR="$APP/Contents/Resources/app.asar"

# Answer a version query before touching anything else: it is the probe Paseo
# uses to decide whether this provider is available at all. A probe that cannot
# reach a real DSH install must fail — printing "unknown" with exit 0 made the
# provider look available on hosts where every session then failed to boot
# (audit finding 17).
case "${1:-}" in
  --version|-V)
    if [ -f "$APP/Contents/Info.plist" ]; then
      version="$(defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || true)"
      if [ -n "$version" ]; then
        printf '%s\n' "$version"
        exit 0
      fi
    fi
    if command -v "${DSH_BIN:-dsh}" >/dev/null 2>&1; then
      exec "${DSH_BIN:-dsh}" --version
    fi
    echo "dsh-web-host: no DSH app bundle at $APP and ${DSH_BIN:-dsh} is not on PATH" >&2
    exit 1
    ;;
esac

# No app bundle on this host: the vendor CLI is the only launcher there is.
if [ ! -f "$ASAR" ]; then
  if command -v "${DSH_BIN:-dsh}" >/dev/null 2>&1; then
    exec "${DSH_BIN:-dsh}" "$@"
  fi
  echo "dsh-web-host: no app.asar at $ASAR and dsh is not on PATH" >&2
  exit 1
fi

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)"
EXTRACTOR="$SCRIPT_DIR/dsh-web-host-extract.mjs"
CLI_REL="dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"
RUNTIME_ROOT="${DSH_WEB_RUNTIME_ROOT:-$HOME/.dsh/dsh-runtimes/dsh-web-host}"
HEAP_MB="${DSH_WEB_HEAP_MB:-10240}"

# The harness's pinned Node — the same major version the app itself runs.
NODE="${DSH_NODE:-$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node}"
if [ ! -x "$NODE" ]; then
  NODE="$(command -v node || true)"
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo "dsh-web-host: no node interpreter found (looked for the harness runtime and PATH)" >&2
  exit 1
fi
if [ ! -f "$EXTRACTOR" ]; then
  echo "dsh-web-host: extractor missing beside this script: $EXTRACTOR" >&2
  exit 1
fi

version="$(defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo unknown)"
root="$RUNTIME_ROOT/$version"
cli="$root/app/$CLI_REL"

# Identity of the archive this tree was derived from. mtime alone is not a usable
# signal: the 0.3.0-rc.2 installer left app.asar dated 10 hours in the FUTURE, so
# `-nt` was true against every stamp and the tree was re-extracted on every run.
# size+version only changes when the archive does.
asar_size="$(stat -f '%z' "$ASAR" 2>/dev/null || stat -c '%s' "$ASAR")"
stamp_want="$version $asar_size"
stamp_have="$(cat "$root/.stamp" 2>/dev/null || true)"

# Extract when the tree is missing, or when the installed archive is newer than
# the tree we derived from it (an app update that reuses the version string).
if [ ! -f "$cli" ] || [ "$stamp_have" != "$stamp_want" ]; then
  echo "dsh-web-host: extracting $ASAR -> $root/app (version $version)" >&2
  tmp="$root/app.new.$$"
  rm -rf "$tmp"
  mkdir -p "$tmp"
  if ! "$NODE" "$EXTRACTOR" "$ASAR" "$tmp" >&2; then
    echo "dsh-web-host: extraction failed; refusing to boot a half-written runtime" >&2
    exit 1
  fi
  # Native bindings are packed `unpacked: true`: their bytes are NOT in the
  # archive payload, they live beside it in app.asar.unpacked and Electron
  # overlays the two trees. Without this overlay the host dies with "No usable
  # native binding found for node-addon-require-builtin-darwin-arm64"
  # (measured 2026-11-29).
  if [ -d "$ASAR.unpacked" ]; then
    cp -R "$ASAR.unpacked/." "$tmp/" || {
      echo "dsh-web-host: overlay of $ASAR.unpacked failed" >&2
      exit 1
    }
  fi
  # Prove the native binding landed before declaring the runtime usable.
  if ! find "$tmp/dsh/node_modules/node-addon-require-builtin-darwin-arm64/prebuilt" -name '*.node' -print -quit 2>/dev/null | grep -q .; then
    echo "dsh-web-host: extracted runtime has no native .node binding; refusing to boot" >&2
    exit 1
  fi
  if [ ! -f "$tmp/$CLI_REL" ]; then
    echo "dsh-web-host: extracted tree has no $CLI_REL" >&2
    exit 1
  fi
  # Swap rather than delete first: the previous tree may be the one a live host is
  # executing from. Move it aside, put the new tree in place, then drop the old.
  old="$root/app.old.$$"
  if [ -e "$root/app" ]; then mv "$root/app" "$old"; fi
  mv "$tmp" "$root/app"
  rm -rf "$old"
  printf '%s\n' "$stamp_want" > "$root/.stamp"
fi

# The app ships its own runtime tree BESIDE app.asar (bin, cli, primary-runtime,
# versions.json) and the extractor only unpacks the asar, so the derived tree has
# no runtime/. Every `dsh plugin ...` command resolves
# <root>/app/runtime/primary-runtime/dependencies/pnpm and died with
# "Cannot find module ...pnpm.mjs" until this link existed. Link it for the
# extracted trees AND for one already on disk from an earlier version.
if [ ! -e "$root/app/runtime" ]; then
  ln -sfn "$APP/Contents/Resources/runtime" "$root/app/runtime"
fi

exec "$NODE" --max-old-space-size="$HEAP_MB" "$cli" "$@"
