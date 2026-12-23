# Design

> **Superseded in part:** the visibility-only contract described here was implemented first. `dsh-0-4-alpha-1-compatibility` then superseded the no-update decision: `installation.update` is now present and wires to the provider-owned runtime manager, and `checkForUpdates` also accepts a valid provider-managed runtime bundle. The decisions below remain the record of the prerequisite's visibility scope; final update behavior is specified in `provider-runtime-upgrade`.

## Context

See `proposal.md` for motivation. The relevant mechanics:

- Paseo's plugin SDK exposes `ProviderRegistration.installation` from `@getpaseo/plugin/server/provider`: `installUrl`, `updateUrl`, `inspect`, `checkForUpdates`, and `update`. Paseo calls these from its daemon; the plugin owns no UI.
- The plugin currently pins `@getpaseo/plugin` at `^0.16.0`, which has no `ProviderInstallation` type. `0.17.0` is the first SDK release that declares it, and Paseo 0.17 is the first daemon that reads and renders it. The running Paseo daemon on the Studio is 0.22.3.
- `createDshWebProvider()` in `server/provider.ts` registers the provider with `id: "dsh-web"` and `command: [launcherCommand()]`. `launcherCommand()` returns the stable launcher stub for managed installs, the checkout's `scripts/dsh-web-host.sh` for plain directory installs, or `dsh` when neither is resolvable.
- `scripts/dsh-web-host.sh` answers `--version` from `$DSH_APP_BUNDLE/Contents/Info.plist` (default `/Applications/DeepSeek Harness.app`) when that plist exists, otherwise from `dsh --version` on PATH. For boot it extracts the app bundle's `app.asar` into `~/.dsh/dsh-runtimes/dsh-web-host/<version>/app` and re-extracts when the app's version and asar size change. A running host stays on its old runtime until Paseo's existing idle-runtime cleanup or a restart closes it.
- DSH Desktop's own updater is the only updater: `electron-updater` against `https://download.deepseek.com/dsh-desk/feeds/<target>/<feed>`. The `@deepseek-ai/dsh` CLI (rc.4 and rc.5) has no update or upgrade subcommand, and the Desktop updater has no CLI flag, deep link, or external IPC for check/download/install. Its update requires a user-confirmed restart in the Desktop app.
- DSH publishes feeds for `mac-arm64`, `mac-x64`, `win-x64`, and `win-arm64`. Feed names are `<channel>-mac.yml` for macOS targets and `<channel>.yml` for Windows targets; channels are `stable`, `develop`, and `nightly`. The feed is public (a plain GET returns YAML with a top-level `version:` line). DSH Desktop keeps its channel in `desktop/settings.json` under the Electron user-data directory (`~/Library/Application Support/@deepseek-ai/dsh-desktop/desktop/settings.json` on macOS, `%APPDATA%/@deepseek-ai/dsh-desktop/desktop/settings.json` on Windows, `$XDG_CONFIG_HOME/@deepseek-ai/dsh-desktop/desktop/settings.json` or `~/.config/...` on Linux). `updates.channel` is optional; missing defaults to `stable`. `nightly` requires `version: "1"` and `updates.channelUnlocked: true`; locked or legacy `nightly` resolves to `stable`.

## Goals / Non-Goals

**Goals:**

- Add Paseo's Installation section for `dsh-web`: installed version, update availability from DSH's own channel feed, and official install/update links.
- Keep every answer truthful for the launch the provider actually uses: never compare a PATH-installed `dsh` against the Desktop feed; never claim "up to date" when the feed or settings could not be read.
- Leave host launch, runtime extraction, sessions, and DSH files untouched.

**Non-Goals:**

- No `installation.update` callback, downloader, extractor, app-bundle replacement, or host restart. DSH Desktop remains the only installer.
- No support for updating a PATH/npm-installed `dsh`; those launches get an `unknown` update check with a reason.
- No use of DSH's internal Desktop updater APIs or UI automation.
- No new DSH wire routes and no change to `provider-seams.json`, `scripts/dsh-web-host.sh`, or host lifecycle.

## Decisions

### 1. Visibility-only contract, wired in the existing provider registration

`createDshWebProvider()` will add `installation: createDshInstallation()` beside `command`. The installation object exposes `installUrl`, `updateUrl`, `inspect`, and `checkForUpdates`, and omits `update`. Paseo therefore shows **Update instructions** for an installed provider instead of an Update button.

Alternative rejected: a provider-owned runtime installer that downloads the ~377 MB Desktop release zip and extracts a second runtime. It would duplicate the vendor updater, race DSH Desktop's own auto-update, bypass the vendor's signing/installation path, and need rollback and platform handling that belongs to DSH. If DSH later ships a headless update command or deep link, `update` can be added then.

### 2. Put the contract and pure checks in `server/internal/installation.ts`

The module exports `createDshInstallation(overrides?)` returning a `ProviderInstallation`. Overrides cover the platform, architecture, launcher identity, app-bundle existence, DSH settings path, `--version` runner, feed fetcher, and clock so tests exercise every branch without a real Desktop install or network. `server/provider.ts` imports only `createDshInstallation()`.

Keeping the helpers out of `provider.ts` avoids adding more branches to an already large module and lets tests target pure version/feed/channel logic directly.

### 3. Version inspection runs the configured launch's `--version`

- `inspect({ launch, signal })`: if `launch` is missing or `launch.resolved` is false, return `{status: "not_installed"}` without running anything.
- Otherwise run `execCommand(launch.command, [...launch.args, "--version"], { env: launch.env, signal, timeout: 10_000 })`, keeping under Paseo's 20-second inspection deadline. The launcher's `--version` branch reads the plist and does not extract a runtime.
- Return `{status: "installed", version}` where `version` is the trimmed first non-empty stdout line. If the probe exits non-zero, times out, or yields no non-empty line, throw an error naming the probe failure; a resolved but broken executable is not `not_installed`.

### 4. Update check reads the vendor feed for Desktop launches only

`checkForUpdates({ launch, installedVersion, signal })`:

1. If `installedVersion` is absent or not valid SemVer, return `{status: "unknown", message}` without running `--version`. Paseo supplies the version from `inspect`; the check must not re-read it.
2. Gate on the Desktop launch:
   - `launch` must be resolved and its command must identify the provider's own launcher (`launcherCommand()` resolved through `realpath`/path normalization, never the bare `dsh` fallback or an operator-overridden command);
   - the app bundle at `launch.env.DSH_APP_BUNDLE` (or `/Applications/DeepSeek Harness.app` when unset/empty) must contain `Contents/Resources/app.asar`.
   If either fails, return `{status: "unknown", message}` explaining that the vendor feed covers DSH Desktop app-bundle launches only. This is the same boundary the launcher script uses to choose the Desktop runtime.
3. Resolve the channel from DSH Desktop settings as described in Context. Missing file or absent `updates.channel` means `stable`; malformed JSON, a non-object document, or an unknown channel returns `unknown` with a message. `nightly` is honored only when the document has `version: "1"` and `updates.channelUnlocked === true`; otherwise it resolves to `stable`.
4. Map the host platform/architecture to the feed target (`darwin/arm64 → mac-arm64`, `darwin/x64 → mac-x64`, `win32/x64 → win-x64`, `win32/arm64 → win-arm64`) and feed name (`<channel>-mac.yml` on macOS, `<channel>.yml` on Windows). Unsupported platforms return `unknown`. Fetch the URL with the caller's `signal` plus a 10-second internal timeout; no credentials or client/device headers are sent.
5. Parse the top-level `version` line of the YAML and validate it as SemVer. A network error, timeout, non-2xx status, missing line, or invalid version returns `unknown` with a diagnostic message; never `current` or `available`.
6. Compare feed version to `installedVersion` with SemVer precedence. Return `{status: "available", versions: [feedVersion]}` only when the feed version is strictly newer; equal or older returns `{status: "current"}`.

Alternative rejected: importing `compareVersions` from `tools/surface/lib/baseline.mjs`. The `tools/` directory is not in the plugin package `files` list, and the surface helper falls back to locale-aware string comparison for invalid input. `installation.ts` needs strict parsing (invalid input yields `unknown`) and lives in the shipped server bundle; the SemVer precedence rules are reimplemented with focused tests.

### 5. Official links

`installUrl` and `updateUrl` both point to `https://deepseek.com/harness`, the official DeepSeek Harness page that offers the macOS and Windows Desktop downloads and links the documentation. A single official destination avoids inventing an update-instructions page DSH does not publish; the README explains that DSH Desktop's own updater applies the update and that reinstall from the official page is the manual fallback.

### 6. Compatibility declaration

Raise the `@getpaseo/plugin` dev dependency from `^0.16.0` to `^0.22.4` and refresh `package-lock.json` so typechecking sees `ProviderInstallation`. Raise `paseo-plugin.json`'s `requirements.paseo` from `>=0.13.0` to `>=0.17.0` because Paseo 0.17 is the first daemon that reads `installation`; the plugin uses only APIs already available in that release (`execCommand` is already used by `status`).

Alternative rejected: leaving the SDK at `^0.16.0` and locally restating the types. That loses compile-time contract checking against the real SDK and would drift if Paseo changes the installation types.

## Risks / Trade-offs

- **No one-click Update** → This change only reports status and links to the official page; DSH Desktop's updater still does the install. Documented explicitly in the README and in Paseo's "Update instructions" flow. Revisit if DSH adds a headless updater.
- **Coupling to DSH's feed format and settings file** → Parse only the public `version` line, treat any unexpected shape as `unknown` rather than guessing, and pin the behavior with fixtures for all channels and malformed inputs. If DSH changes the feed path or settings location, users see "Couldn't check for updates", not a false answer.
- **Launcher identity mismatch** (symlinked checkout, operator overrides `agents.providers.dsh-web.command`) → Compare resolved launcher paths and the app bundle's `app.asar` existence; any mismatch returns `unknown` until verified, never an incorrect "available".
- **Version-probe timeout** → Keep the probe at 10 seconds under Paseo's 20-second deadline; the launcher's `--version` path avoids runtime extraction. A non-answering binary fails inspection visibly rather than claiming `not_installed`.
- **Stale cached answers** → Paseo caches `inspect` for 30 seconds and conclusive update checks for an hour per installed version; this is Paseo's contract and refreshes after the version changes or the user refreshes.
- **Older Paseo daemons** → The manifest now declares `>=0.17.0`; older daemons are outside the supported floor. The SDK bump does not change runtime behavior for existing sessions.

## Migration Plan

No data or config migration. Deploy by updating the plugin through Paseo's plugin update flow or reinstalling the plugin and reloading the daemon; the new registration takes effect on plugin reload. Rollback is reverting the change (and lockfile) and reloading the plugin; no DSH files or settings are modified by this change, so rollback leaves no cleanup behind.
