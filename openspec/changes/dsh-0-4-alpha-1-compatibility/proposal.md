# Proposal

## Why

DSH Desktop has been upgraded from 0.3.0-rc.4 to 0.4.0-alpha.1. The new host surface adds 17 endpoints, removes 10 and changes 17 across 53 packages, and DSH removed several packages that four DSH profiles still reference. The provider's existing 39 seams do not hard-fail on the schema changes, but new capabilities, additive job fields, schedule target semantics and broken lead presets need an explicit compatibility pass before the next Paseo restart boots the new host.

The provider also needs to own the DSH runtime it boots instead of depending on DSH Desktop's GUI-only updater. A provider-owned runtime lets Paseo's Installation **Update** action download, verify, install and activate an official DSH release directly, without mutating `/Applications/DeepSeek Harness.app` or requiring clicks in the DSH Desktop app.

## What Changes

### DSH 0.4.0-alpha.1 surface compatibility

- Refresh the committed surface snapshot and diff report for 0.4.0-alpha.1 and regenerate `provider-seams.json` / `docs/seams.md` as new seams are adopted.
- Adopt `agentPresets/label` as a label fallback for a Session's recorded preset when that preset is absent from the filtered roster, degrading to the id on older hosts.
- Adopt `session/resumeQueue` to drain pending inbox input when an existing idle/cold Session is opened, degrading silently when the host lacks the endpoint.
- Extend job row handling with the additive `attached` and `description` fields; use `description` as the card heading when present and keep hidden attached jobs out of the background roster.
- Forward and contract-test schedule payloads that carry `target.create.workspaceId`; document that `create.cwd` no longer attaches a created Session to a workspace in 0.4.0-alpha.1.
- Contract-test unchanged provider seams against 0.4.0-alpha.1 shapes: `workspace/follow` baseline with `environments` and new increment frames, `session/fork` without `origin`, and the new `environment/change` Session event being ignored without breaking replay.
- Leave `worktreeUi/*` (10 methods), `execHostOption/*` (3 methods) and `workspace` environments (`updateEnvironment`, `checkResources`) unmapped: Paseo exposes no provider contract for them yet.

### Provider-owned DSH runtime upgrade management

- Add a provider-owned runtime store under `<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/`, with one directory per installed version (`<version>/DeepSeek Harness.app`), a `current` version pointer and a `previous` version pointer for rollback. Provider-managed runtime files never live inside `/Applications/DeepSeek Harness.app` or DSH's own runtime cache.
- Make the tracked launcher prefer, in order: an explicit `DSH_APP_BUNDLE` override, a valid provider-managed runtime selected by the `current` pointer, the installed `/Applications/DeepSeek Harness.app` bundle, then `dsh` on PATH. `--version` and boot resolve the same bundle; an invalid or missing pointer falls back cleanly.
- Add a runtime upgrade manager that resolves the official DSH feed for the active DSH Desktop channel and platform target, refuses downgrades, adopts an equal version into the provider-owned store when the active runtime is the Desktop app, downloads the official zip artifact to an isolated staging directory with progress and abort handling, verifies byte size and `sha512` against the feed, rejects unsafe archive paths, extracts with a platform extractor, validates the extracted bundle's plist version and required `Contents/Resources/app.asar`, installs atomically under the version directory, and swaps the `current` pointer only after validation. The previous managed runtime is retained; failures and cancellation leave the active pointer untouched and clean staging.
- Wire Paseo's Installation `update` operation to that manager on top of the `add-provider-installation` visibility contract: report download/verify/extract/activate progress, return a succeeded message stating that running sessions keep their current host and new host starts use the new runtime, or a failed message with the reason. Running DSH hosts are never stopped or restarted by an update.
- Support provider-owned runtime installation on the macOS targets the launcher supports (`mac-arm64`, `mac-x64`); unsupported platforms fail cleanly without changing anything. PATH-installed or operator-overridden `dsh` launches keep their `unknown` update-check behavior until a managed runtime is active.
- Update README documentation and add unit/integration tests using fixture feeds, archives, app bundles and a local HTTP server; include a live smoke check plan for the Studio.

### DSH environment prerequisites (outside this repository's shipped code)

- Rebase the `preset-standard`, `preset-ptc` and `preset-cordis` overrides in the `web`, `desktop`, `rescue` and `optest` DSH profiles on the 0.4.0-alpha.1 built-ins: replace removed `dsh-agent-tool-presentation` with `dsh-tool-registry-ptc`, drop removed workflow/Ralph rows and `workflowEngine` isolation, and restore `progress-updates`, `time-context`, `tool-schedule`, `tool-cordis`, `tool-document` and `tool-plugin-market`.
- Add `retainTail: true` (or migrate to `quoteRatio`/`quoteTokens`) to compaction configurations that currently rely on `retainRatio` alone, preserving the old keep-a-tail behavior.
- Repin/reinstall `dsh-lsp`, `dsh-lsp-stdio`, `dsh-tool-lsp` and `dsh-brand` in the `web` and `desktop` profiles from 0.3.0-rc.4 to 0.4.0-alpha.1.
- Remove the retired `@deepseek-ai/dsh-experimental-ralph-bundle` from the `web` profile bundle list.
- Back up `workspace.json` and `schedule.json` before the first 0.4.0-alpha.1 host boot if rollback to 0.3.0-rc.4 is required; the new storage v3 and `environment/change` Session logs are refused by the older release.

## Capabilities

### New Capabilities

- `provider-runtime-compatibility`: How the `dsh-web` provider adopts additive DSH wire endpoints and fields, tolerates changed and removed seams, and preserves truthful preset labels, queued-prompt recovery and job-card rendering across DSH releases.
- `provider-runtime-upgrade`: How the `dsh-web` provider owns, verifies, installs, activates and rolls back DSH runtime versions from DSH's official release feeds, and exposes user-initiated updates through Paseo's Installation contract without touching the system Desktop app or interrupting running hosts.

### Modified Capabilities

None. No durable capabilities exist under `openspec/specs/` yet.

**Relationship to `add-provider-installation`:** that change supplies the visibility-only Installation contract (`inspect`, `checkForUpdates`, install/update links) and explicitly forbids an `update` callback. This change builds on it as a prerequisite and supersedes that no-update stance: when both are implemented, `installation.update` is added and `inspect`/`checkForUpdates` report the active provider-managed runtime when the pointer selects one. Apply `add-provider-installation` first or implement both together; do not archive its no-update requirement unchanged.

## Impact

- `server/internal/installation.ts` (from `add-provider-installation`): add `update` wired to the manager; extend `checkForUpdates`/gating to accept a provider-managed runtime bundle as the active launcher target.
- New `server/internal/runtime-manager.ts` and tests: feed/artifact resolution, download, sha512/size verification, safe extraction, bundle validation, atomic pointer activation, retention, lock and rollback helpers.
- New/updated launcher logic in `scripts/dsh-web-host.sh` and `server/internal/launcher.ts`: managed runtime pointer precedence and matching `--version` behavior; stable stub exports `PASEO_HOME` so non-default homes resolve the same runtime store.
- `server/internal/session.ts`: temporary seams `session/resumeQueue` and `agentPresets/label` with capability fallback.
- `server/internal/jobs.ts` and job-card projection: `JobRow` gains `attached?` and `description?`; card heading uses `description` when present.
- `server/internal/catalog.ts`: preset-label fallback path and tests.
- `server/internal/schedules.ts`, `server/internal/inbound.ts`, `server/provider.test.ts`: `workspaceId` forwarding and `cwd` semantics contract tests/docs.
- `provider-seams.json`, `docs/seams.md`, `surface/surface-0.4.0-alpha.1.json`, `surface/report-0.4.0-alpha.1.md`: refreshed seam inventory and DSH 0.4.0-alpha.1 snapshot.
- DSH profile edits live under `~/.dsh/profiles/{web,desktop,rescue,optest}` and the linked specialist registry repo; no specialist role preset or Paseo agent profile definition needs a change.
- No changes to DSH host launch semantics beyond runtime selection, Paseo SDK dependencies (covered by the prerequisite change), or the existing `add-provider-installation` change files until it is applied.
