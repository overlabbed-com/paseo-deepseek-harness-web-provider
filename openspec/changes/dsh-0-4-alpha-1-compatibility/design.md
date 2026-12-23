# Design

## Context

See `proposal.md` for motivation and measured state. Key facts that shape the design:

- Installed DSH Desktop app is 0.4.0-alpha.1 (develop channel); stable and nightly feeds still advertise 0.3.0-rc.5. Paseo's DSH host process is still running the old extracted 0.3.0-rc.4 runtime; the next host start extracts and runs 0.4.0-alpha.1.
- Extracted surface delta rc.4 → alpha.1 (measured by `surface/report-0.4.0-alpha.1.md`): 52→53 packages (1 package added, 0 removed, 52 version-bumped), 328→335 methods, 458→463 params, 39 TYPERT events; +17 / −10 / ~17 endpoints; the five changed provider seams are `job/follow`, `job/list`, `schedule/catalog`, `session/fork`, `workspace/follow`. `environment/change` is a Session log event, not a TYPERT service event, so it is verified from the app.asar Session event definitions rather than the surface event list. None of the changed seams hard-breaks the current call sites except schedule target semantics if a caller sends `cwd`.
- `scripts/dsh-web-host.sh` currently uses `APP="${DSH_APP_BUNDLE:-/Applications/DeepSeek Harness.app}"`, answers `--version` from that app's Info.plist or `dsh --version`, extracts `app.asar` (+ unpacked overlay, runtime symlink) into `~/.dsh/dsh-runtimes/dsh-web-host/<version>/app`, and runs the host with the harness Node. The stable launcher stub under `<PASEO_HOME>/plugin-data/dsh-web-provider/bin/dsh-web-host.sh` resolves the configured checkout and execs its script; it sets `PASEO_HOME` locally but does not export it today.
- The official DSH update feed is `https://download.deepseek.com/dsh-desk/feeds/<target>/<feed>`: target `mac-arm64`/`mac-x64` use `<channel>-mac.yml`; `win-x64`/`win-arm64` use `<channel>.yml`. Channels are `stable`, `develop`, `nightly`; DSH Desktop stores `updates.channel` in `desktop/settings.json` under its Electron user-data directory. Missing settings/channel means `stable`; `nightly` is honored only with `version: "1"` and `updates.channelUnlocked: true`.
- Feed YAML carries top-level `version`, `files[0].url`, `files[0].size`, `files[0].sha512` (base64; folded scalars `>-` are used). The Desktop update artifact is a zip whose top level is `DeepSeek Harness.app/Contents/...`, including `Info.plist`, `Resources/app.asar`, `Resources/app.asar.unpacked` and `Resources/runtime` (verified by listing the cached update.zip). Size is roughly 377 MB per release.
- DSH's own updater is Electron/GUI-confirmed and has no CLI flag, deep link or external IPC. The provider currently has no provider-owned runtime; `add-provider-installation` (unarchived prerequisite change) defines the visibility-only Paseo Installation contract (`inspect`, `checkForUpdates`, install/update links) and deliberately omits `update`.
- Paseo's `ProviderInstallation.update` contract gives the provider `{launch, signal, report}` and expects `{status: "succeeded", message?}` or `{status: "failed", message}`. It serializes one update per provider, re-reads `inspect`/`checkForUpdates` after success, shows `report` text unchanged, and never restarts host processes itself.
- The provider's shared DSH host (`sharedHosts`) persists across sessions; a runtime update cannot stop it without interrupting active work. The launcher resolves the runtime at exec time, so a pointer swap affects the next host start.
- Profile audit: `web`, `desktop`, `rescue`, `optest` override `preset-standard`, `preset-ptc`, `preset-cordis`, `preset-minimal`; standard/ptc/cordis overrides reference packages removed in 0.4.0-alpha.1. The 31 specialist presets in `@local/dsh-specialist-registry` and all 31 Paseo `daemon.agentProfiles` are structurally compatible and need no changes. DSH storage v3 (`workspace.json`, `schedule.json`) and `environment/change` Session events are refused by older DSH releases.

## Goals / Non-Goals

**Goals:**

- Keep all provider seams truthful and working against DSH 0.4.0-alpha.1, adopting only the new endpoints that fill a provider behavior gap (`agentPresets/label`, `session/resumeQueue`).
- Give the provider its own versioned DSH runtime store and a Paseo-driven Update path that downloads, verifies, installs and activates official releases without touching the system Desktop app or stopping running hosts.
- Make updates fail closed: no downgrade, no unverified artifact, no partial activation, no silent cleanup of the active runtime.
- Repair the DSH profile prerequisites that otherwise break ordinary sessions at the next host start.

**Non-Goals:**

- No mapping for `worktreeUi/*`, `execHostOption/*`, or `workspace/updateEnvironment`/`checkResources`; Paseo has no provider contract for them yet.
- No Windows/Linux managed runtime installation in this change; the launcher and system extractors are macOS-based, so supported targets are `mac-arm64` and `mac-x64`. Unsupported platforms fail cleanly.
- No automatic DSH profile editing, no automatic DSH storage migration or backup, and no automatic DSH host restart after activation.
- No Apple code-signature verification beyond feed sha512/size and extracted-bundle structure/version checks; the trust anchor is HTTPS `download.deepseek.com` plus the feed hash.
- No host auto-restart, no rollback button in Paseo, and no sync with DSH Desktop's own updater state.

## Decisions

### 1. Surface compatibility changes are narrow and contract-tested

- **`agentPresets/label`**: add a temporary call in `server/internal/session.ts` (with `noteCapability`) when the session's recorded preset is not in the filtered roster built by `presetsFromHost`. Synthesize a mode entry from `{id, name?, description?}` and set `session.config.mode` to the recorded id instead of letting `modesFromPresets` fall back to the default. On `null` or `gateway/method-unavailable`, use the id as label and keep the recorded id as current mode. Cache the label per session; refresh on preset change/open.
- **`session/resumeQueue`**: after adopting an existing ordinary session and receiving a successful `session/state`, if the state reports no running turn and a non-empty `queue` or `pendingInput`, call `session/resumeQueue` once with `{sessionId: this.nativeId}`. Skip subagent sessions and fresh sessions. Ignore `gateway/method-unavailable` (older host); log any other refusal without failing the session open. This is recovery for queued input left pending after an interrupt, cold resume or restart.
- **Job rows**: extend `JobRow` in `server/internal/jobs.ts` with `attached?: boolean` and `description?: string`; keep `isJobRow` permissive. In `projectJobRegistered`/job-card seeding, use `description` as the card heading when non-empty, else `label`. Attached jobs are already hidden by `job/list` until detached and `job/registered` session event data is unchanged, so no filtering change is needed.
- **`schedule/*`**: keep opaque payload forwarding; add contract tests/fixtures showing `target.create.workspaceId` round-trips unchanged and `cwd` is forwarded but documented as ungrouped in DSH 0.4.0-alpha.1. Schedule verbs remain outside Paseo's provider input union; no new provider verb is added.
- **`workspace/follow` and `session/fork`**: keep the existing call sites. `archivedSessionIds` remains a required baseline field alongside `environments`; ignore `environment`/`environmentRemoved` frames. `session/fork` already sends no `origin`. Add 0.4 fixture tests to lock both behaviors.
- **Unknown Session events**: the projector's default no-op is the intended compatibility mechanism; add a replay fixture containing `environment/change` and assert later events still project.
- **Surface inventory**: generate `surface/surface-0.4.0-alpha.1.json` and `surface/report-0.4.0-alpha.1.md` with the existing `extract-surface.mjs`/`diff-surface.mjs` tools (against installed app.asar), commit them, regenerate `provider-seams.json` with `tools/surface/provider-seams.mjs`, and update `docs/seams.md` counts to match actual calls.

### 2. Provider-owned runtime layout and launcher pointer

- Runtime store root: `<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/`.
  - Each installed version lives at `runtimes/<version>/DeepSeek Harness.app` (version is a validated SemVer string; directory names are sanitized).
  - `runtimes/current` is a plain text file containing the active managed version; `runtimes/previous` contains the prior managed version retained for rollback.
  - Staging directories use `runtimes/.staging-<version>-<uuid>/`; lock file is `runtimes/.update.lock`.
- Launcher precedence in `scripts/dsh-web-host.sh`, used by both `--version` and boot:
  1. explicit `DSH_APP_BUNDLE` environment override;
  2. valid provider-managed bundle named by `runtimes/current` (pointer version passes safe-version validation; `Contents/Info.plist` and `Contents/Resources/app.asar` exist);
  3. installed `/Applications/DeepSeek Harness.app` as today;
  4. `dsh` on PATH as today.
  An invalid/missing managed pointer falls through with a warning, never failing the launch. The launcher computes `PASEO_HOME="${PASEO_HOME:-$HOME/.paseo}"`; the stable stub in `server/internal/launcher.ts` exports `PASEO_HOME` so the child script resolves the same store for non-default homes. The stable stub keeps its existing update-survival behavior.
- Launcher continues to extract the selected app's `app.asar` into the existing `DSH_WEB_RUNTIME_ROOT` cache keyed by version + asar size. Provider ownership applies to the source app bundle and activation pointer; the derived extraction cache stays an internal cache and is re-derived on version change. No new runtime files are written into `/Applications` or DSH's own profile/storage directories.

### 3. Runtime upgrade manager

Create `server/internal/runtime-manager.ts` (with a small shared feed helper in `server/internal/dsh-feed.ts` or `installation.ts`) exporting an upgrade operation and runtime-selection helpers with injectable dependencies; keep provider registration thin.

Flow for an update:

1. **Preconditions**: host platform must be `darwin` with arch `arm64` or `x64`; launch must resolve to the provider's own launcher (same launcher identity gate used by update checks; explicit override/PATH `dsh` returns failed with guidance); acquire `.update.lock` with exclusive create; on lock present return `{status: "failed", message: "An update is already in progress"}`.
2. **Channel and feed**: resolve channel from DSH Desktop settings using the same rules as `add-provider-installation`; malformed settings or unknown channel fails without guessing. Fetch `https://download.deepseek.com/dsh-desk/feeds/<target>/<feed>` with caller signal plus a bounded request timeout. Parse `version`, first file `url`, `size`, `sha512` using a full YAML-subset parser ported from `tools/surface/lib/feed.mjs` (folded scalars supported). Require valid SemVer version, HTTPS URL under `https://download.deepseek.com/`, positive integer size, and normalized sha512 hex.
3. **No-downgrade and adoption check**: resolve the active runtime version (managed pointer/plist if active, else Desktop app/dsh version through the launcher's `--version`). If the feed version is older under strict SemVer precedence, return succeeded with an already-current-or-newer message and change nothing. If the feed version equals the active version and that version is already the active, valid provider-managed runtime, return succeeded idempotently without downloading. If the feed version equals the active version but the active runtime is the Desktop app or another non-managed source, continue to download and install a provider-owned copy of that version so ownership is adopted without a version change.
4. **Download**: stream the artifact to `staging/archive.zip` with `fetch` + `Readable.fromWeb`/file stream, reporting coarse progress messages (start, bounded percent/chunk milestones, completion). Enforce the feed size while streaming and at end; follow redirects only while the final URL stays on `download.deepseek.com`. Abort stops the stream and cleans staging.
5. **Verify**: compute sha512 while streaming (or over the written file) and compare to feed. Any size/hash/URL/network/HTTP/abort failure returns failed, removes staging and releases the lock with the active pointer untouched.
6. **Safe extract**: list archive entries (`unzip -Z1`); reject entries with absolute paths, `..` segments, or empty archives. Extract into the fresh staging directory with `/usr/bin/ditto -x -k` (macOS system tool) using argv arrays (no shell string interpolation), bounded by the abort signal.
7. **Validate bundle**: expect `staging/DeepSeek Harness.app`; read `Contents/Info.plist` `CFBundleShortVersionString` with `plutil -extract ... raw -o -` and require it equals feed version; require regular `Contents/Resources/app.asar` and `Contents/Resources/runtime`. Invalid bundle fails without activation.
8. **Atomic activation**: move the validated bundle directory into `runtimes/<version>/DeepSeek Harness.app` (staging and target on the same filesystem; fail if target exists and is invalid); write new `previous` (old current, if any and different) and `current` version files via temp-file + rename in order, so a crash before pointer swap leaves the old runtime active. `current` is swapped last. Keep current and previous version directories; prune other `runtimes/<version>` directories and stale staging only after successful swap. Release lock in `finally`.
9. **Report and return**: pass progress messages through `report({type: "message", text})`; return `{status: "succeeded", message: "Updated provider-owned DSH runtime to <version>. Running sessions keep their current host; new host starts use <version>."}`. Failures return `{status: "failed", message: "<stage>: <reason>"}`. Never stop or restart `sharedHosts` or running DSH processes.

Alternatives considered:
- **npm `@deepseek-ai/dsh` package as managed runtime**: smaller artifacts and no macOS system tools, but a different launch path from the current Desktop-host extraction, different profile/runtime coupling, and a second node_modules tree. The Desktop release zip matches what the provider already boots and what the vendor feed hashes; use it.
- **Download only the new `app.asar`**: no published hash/URL for that sub-artifact; must use the vendor's signed/hashed whole-app update zip.
- **Replace `/Applications/DeepSeek Harness.app`**: mutates the user's system app, races DSH Desktop's auto-updater and may require elevation; rejected. Provider-owned store + pointer avoids both.
- **Auto-restart the DSH host after activation**: would interrupt active sessions; rejected. The message and README state when the new runtime takes effect.

### 4. Installation contract integration

`server/internal/installation.ts` from the prerequisite change is extended:

- `createDshInstallation` declares `update` wired to `runtime-manager`; `inspect` continues to run the launch's `--version`, which the updated launcher answers from the managed bundle when the pointer is valid.
- `checkForUpdates` gating accepts the provider launcher when the managed pointer resolves a valid bundle OR the Desktop app bundle has `Contents/Resources/app.asar`; PATH fallback/overridden commands still return `unknown` with the Desktop-feed explanation.
- After a successful update Paseo re-reads inspect and check; the new managed version is reported. Running sessions remain on the old shared host until Paseo's existing idle cleanup or a restart closes it.

### 5. DSH profile readiness prerequisites

These are operator-configuration edits, not shipped plugin code, and are tracked as explicit tasks because the next host restart loads the new runtime:

- **Preset overrides** in `~/.dsh/profiles/web/cordis.patch.yml` (lines 385/541/703), `desktop` (433/589/751), `rescue` (18/168/324), `optest` (88/242/402): regenerate each of `preset-standard`, `preset-ptc`, `preset-cordis` from the 0.4.0-alpha.1 built-in preset file plus local customizations, preserving local rows such as MCP/LSP/local-plugin/tool config. Specifically remove `dsh-workflow-ptc`, `dsh-tool-workflow`, `dsh-tool-ralph` and the `workflowEngine: true` isolate; replace `dsh-agent-tool-presentation` (`config.mode: ptc`) with `@deepseek-ai/dsh-tool-registry-ptc` row id `tool-registry-ptc` and drop `config.mode`; ensure the new built-in rows (`progress-updates`, `time-context`, `tool-schedule`, `tool-cordis`, `tool-document`, `tool-plugin-market`) are present. Leave `preset-minimal`/`chat` as-is except for any unrelated local maintenance. Do not edit the 31 specialist presets: they are compatible as generated.
- **Compaction**: add `retainTail: true` next to every `retainRatio: 0.16` row in the affected profile patches (web/desktop/rescue/optest/headless/tui), or switch to `quoteRatio`/`quoteTokens` if quote mode is preferred; verify no `compactionRetries` keys exist. Without it, 0.4.0-alpha.1 silently switches to quote mode because `retainTail` defaults false and `retainRatio` has no effect.
- **Profile-local plugins**: update `@deepseek-ai/dsh-lsp`, `dsh-lsp-stdio`, `dsh-tool-lsp`, `dsh-brand` in web and desktop profile `package.json`/lockfile to `0.4.0-alpha.1` (published on npm) and reinstall; their exact peer ranges otherwise reject the 0.4 runtime. Verify the profile package versions match the runtime.
- **Retired bundle**: remove `@deepseek-ai/dsh-experimental-ralph-bundle` from web profile `package.json` `dsh.profile.bundles` (DSH also auto-retires it when opening the profile).
- **Rollback safety**: before the first 0.4.0-alpha.1 host boot, copy `~/.dsh/storages/workspace.json` and `~/.dsh/storages/schedule.json` (and SQLite DB if domains are routed there) if reverting to rc.4 might be needed; v3 files and `environment/change` Sessions cannot be read by rc.4. Specialists and Paseo agent profiles need no edits.

## Risks / Trade-offs

- **Large downloads and disk use** (~377 MB zip + extracted app per version, two versions retained) → stream progress, enforce size, clean staging on every failure/abort, retain only current+previous and prune older versions only after successful activation; report disk/write failures as failed with the active runtime untouched.
- **Trust model** (hash from vendor feed instead of an independent signature check) → restrict feed/artifact hosts to HTTPS `download.deepseek.com`, verify sha512 and size, validate plist version and required bundle files, never execute archive-provided scripts; document the residual vendor-feed trust. Apple code-signature verification can be added later without changing the store.
- **Proxy/TLS environment** → Node `fetch` may not honor shell proxy variables in the daemon environment; a failed fetch reports a clear error and leaves state unchanged. Same transport risk as the existing update check.
- **Profile repairs are external to the repo** → tasks explicitly cover them and live verification must boot the `web` profile after repair; provider code cannot repair operator profile patches itself. Rollback to rc.4 after storage migration requires restoring backups.
- **`add-provider-installation` overlap** → implement that prerequisite first (or both together); its no-update clause is superseded by this change's `installation.update`. Keep the installation module cohesive and avoid two competing `createDshInstallation` implementations.
- **Running host stays on old version** → `current` pointer changes immediately for inspect/new starts, while the shared host remains on its old runtime until closed; README and update success message state this explicitly.
- **Feed/channel format or URL drift** → strict parser and URL/host checks return failed/unknown with a diagnostic; tests pin folded YAML, mac/win filenames, channel resolution, invalid inputs; no partial activation.
- **Concurrent daemon/plugin instances** → `.update.lock` exclusive create plus Paseo's per-provider serialization; stale lock cleanup is manual if a process dies mid-update (documented in README/troubleshooting); staging cleanup is safe because active pointer never points into staging.

## Migration Plan

1. Repair the DSH profiles (preset overrides, compaction retention, lsp pins, retired bundle) and take storage backups before the next Paseo host restart loads 0.4.0-alpha.1.
2. Apply `add-provider-installation` first (visibility contract and SDK bump), then this change. Until a managed runtime is installed, the launcher behaves as today (explicit override → Desktop app → PATH) and no provider-owned runtime exists.
3. Deploy the updated plugin through Paseo's plugin update/reload. The first user-initiated Update downloads/verifies/installs the feed version into `<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/` and activates it for subsequent host starts. Verify `current`/`previous`, managed `--version`, and a host restart (or idle cleanup) using the new runtime.
4. Rollback: restore the `current`/`previous` pointer swap to return to the prior managed runtime; delete `runtimes/current` to fall back to the installed Desktop app. To return DSH itself to 0.3.0-rc.4, stop the host and restore the pre-migration `workspace.json`/`schedule.json` backups; new Sessions that ran under 0.4.0-alpha.1 cannot be opened by rc.4.
