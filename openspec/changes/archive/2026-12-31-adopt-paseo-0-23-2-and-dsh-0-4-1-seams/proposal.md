# Proposal

## Why

Paseo CLI 0.23.2 is installed, but the provider is still built against
`@getpaseo/plugin` 0.22.4. Paseo 0.23.2 adds provider instances, an explicit
plugin data directory, `controls` plus committed `providerOptions` in place of
the deprecated `settings` array, and `clearPendingPermissions` on prompts. At
the same time DSH Desktop is 0.4.1-alpha.1, the provider-managed runtime is
0.4.0-alpha.2, and the develop feed offers 0.4.1-alpha.1. The
0.4.0-alpha.2 → 0.4.1-alpha.1 surface diff adds no relevant provider verbs, but
it changes how permission presets are gated and how preset identity and prompt
admission are reported.

DSH 0.4.1 marks risky permission presets with `requiresConfirmation`; the host
flags `auto`, and DSH's own UI also gates `danger-full-access`. Paseo's
provider settings picker has no interception slot, so a provider that ignores
the flag would let a user enable a preset that removes DSH's safeguards with no
warning. This change gives Paseo the same safety bar through Paseo's native
permission prompt and adopts the newer seams that remove real defects in data
placement, instance configuration and mode reporting.

## What Changes

### Paseo 0.23.2 compatibility

- Raise `@getpaseo/plugin` from `^0.22.4` to `^0.23.2`, declare
  `paseo >= 0.23.2` in `paseo-plugin.json`, and update the inbound contract
  version. Re-measure Paseo's `ProviderInput` union at 0.23.2: the 13 verbs
  and the provider capability list are unchanged, so no provider verb is added.
- Adopt `server.dataDir` as the source of truth for the provider's writable
  state: the managed runtime store, per-turn usage logs, served-commit
  identity, stable launcher stub, and installation/runtime update resolution.
  Keep `<PASEO_HOME>/plugin-data/dsh-web-provider` as the fallback; the tracked
  launcher still derives its runtime root from `PASEO_HOME`, and tests assert
  both paths resolve to the same directory.
- Adopt provider instances with three settings (`dshHome`, `defaultProfile`,
  `isolation`) and `resolveInstance`, carrying launch defaults in
  `PASEO_DSH_PROFILE` and `PASEO_DSH_ISOLATE`. A custom DSH home sets
  `DSH_HOME` and removes the daemon's ambient `DEEPSEEK_API_KEY`; the provider
  never creates, writes or deletes a DSH home and declares no prepare, cleanup
  or sign-in hooks.
- Publish `controls` and committed `providerOptions` in `session.config` (Plan
  toggle, Agent teams select, Permissions select with descriptions and
  defaults) and stop emitting the deprecated `settings` array. Continue
  accepting both `settings` and `providerOptions` on open and configure, with
  `providerOptions` winning; cancel a waiting risk acknowledgement when a
  prompt carries `clearPendingPermissions`.

### DSH 0.4.1 compatibility and adopted seams

- Report a recorded preset's effective identity: read `agentPresets/list`'s
  `unavailable` map, `agentPresets/label`'s effective metadata and the
  `agent-preset/selected` session event, so a legacy alias such as `cordis`
  reports the preset DSH actually runs (`standard`). Replace the built-in
  labels with DSH 0.4.1's names (Legacy mode, Chat mode, Agent Mode, Minimal
  mode); a host-published name still wins.
- Parse and log the new optional `session/prompt` `admitted` receipt. Paseo's
  prompt result has no queued variant, so `session.prompt_result` and its
  turn-id mapping stay unchanged.
- Replace the removed unary `session/search` with the streaming
  `session/searchStream` on the session-picker query path, collecting its
  `matches` batches through the `done` frame and falling back to
  title-substring matching when the host has no index, lacks the method, or
  the stream fails or times out.
- Use `permissionPresets/catalog`'s `requiresConfirmation` flag as one input to
  the acknowledgement gate, alongside the known `auto` and `danger-full-access`
  presets.

### Permission acknowledgement safety bar

- Gate a gated preset selection behind Paseo's native agent permission request
  (`kind: "mode"`, unique `dsh-permission-ack-*` id, explicit allow and cancel
  actions). Settle the configure request without a DSH write so Paseo's agent
  lifecycle lock stays free for a message send or an agent close; nothing is
  written before the answer.
- After Allow, re-read the permission catalog and call `permissionPresets/set`
  only if the preset is still offered, then publish the new config. A
  withdrawn preset posts a warning notice. Decline, cancellation,
  `clearPendingPermissions`, interrupt and session close cancel the pending
  request without writing; a late Allow after cancellation cannot apply.
- Skip a stored gated create-time option with a warning notice instead of
  applying it or prompting on open; the user selects the preset in Paseo to
  receive the prompt.
- Port DSH 0.4.1's English Auto and Full access warning copy statically,
  adapted to selecting a preset and without DSH's interactive controls; use a
  generic risk sentence plus host name and description for any other flagged
  preset. The copy is plain text for Paseo's permission card.
- If the live idle-prompt checkpoint fails (Paseo does not show or answer the
  card for an idle session), stop and bring back a Paseo-plugin fallback
  design rather than shipping a partial gate.

### Surface snapshot, diff and seam inventory

- Commit `surface/surface-0.4.0-alpha.2.json` and
  `surface/report-0.4.0-alpha.2.md` as the baseline, and
  `surface/surface-0.4.1-alpha.1.json` and `surface/report-0.4.1-alpha.1.md` as
  the target.
- Classify seam changes leaf by leaf: description-only edits, optional
  result/parameter additions and moves to another package are compatible; an
  emptied result schema whose `result.typeSymbol` is unchanged is a reflection
  gap, not a breaking change; removals, changed types and `required` changes
  remain breaking.
- Extend the seam scanner to accept hyphenated first path segments, regenerate
  `provider-seams.json`, and update `docs/seams.md` counts and adoption notes.
  The 41-route count is unchanged: `session/searchStream` replaces the removed
  `session/search`. The 0.4.0-alpha.2 baseline report records that swap, and
  the refreshed report is clean against the updated inventory.
- Leave out of scope, with reasons recorded: workspace installation-directory
  flags, account notifications, office preview, live share, device hub,
  connectors, Paseo access/authentication hooks, lifecycle hooks, caller
  account/origin context and new client renderers. No upstream Paseo or DSH
  change is made, and no new Paseo or DSH plugin is added.

### Rollout

- Back up DSH storages and Paseo plugin/runtime state, deploy the plugin from
  a branch containing `1205c89` (the cherry-picked catalog warm-race fix; the
  installed plugin serves `4048bb7`) from outside a session the provider hosts,
  run the idle permission-prompt
  checkpoint, then update the provider-managed runtime from 0.4.0-alpha.2 to
  0.4.1-alpha.1 through the existing Installation Update path and verify a
  fresh host. Rollback restores the previous pointer and backups; `1205c89` is
  never overwritten.

## Capabilities

### New Capabilities

- `provider-permission-acknowledgement`: How the `dsh-web` provider requires an
  explicit risk acknowledgement through Paseo's native permission prompt before
  applying a DSH permission preset that removes safeguards, and how it warns,
  skips stored gated options and cancels pending acknowledgements.
- `provider-instance-configuration`: How Paseo provider instances choose an
  existing DSH home, a default profile and an outward-row isolation policy, how
  those defaults reach host launches, and how a custom home isolates
  credentials.
- `provider-session-controls`: How the provider publishes composer controls and
  committed `providerOptions`, accepts the legacy settings channel, reports the
  effective DSH preset identity and its built-in label, and records prompt
  admission.
- `provider-plugin-data-layout`: How the provider places its runtime store,
  usage logs, served-commit identity and stable launcher under Paseo's plugin
  data directory while the tracked launcher keeps deriving its runtime root
  from `PASEO_HOME`.
- `provider-seam-compatibility`: How the provider declares its Paseo 0.23.2 and
  DSH 0.4.1-alpha.1 baseline, classifies surface diffs and reflection gaps, and
  keeps its seam inventory and docs truthful.

### Modified Capabilities

None. No durable capability exists under `openspec/specs/` yet.

**Relationship to earlier changes:** `fix-agent-teams-plan-mode-controls`
(`provider-session-options`) and `dsh-0-4-alpha-1-compatibility`
(`provider-runtime-compatibility`) are complete but unarchived. This change
keeps their behavior (create-time option application, null resets, Plan mode
reporting, resumed preset labels, seam inventory) while adding the 0.23.2
controls/providerOptions contract, effective preset identity and 0.4.1 surface
classification. Because no durable specs exist yet, its deltas are written as
new capabilities; if an earlier change archives first and creates a durable
capability that overlaps one of these, reconcile the requirements at archive
time instead of keeping two near-duplicate specs.

## Impact

- `package.json`, `package-lock.json`, `paseo-plugin.json`, `README.md`:
  `@getpaseo/plugin` ^0.23.2, Paseo >= 0.23.2 requirement, and updated
  requirements/testing notes.
- `index.server.ts`: pass `server.dataDir` into provider code identity, stable
  launcher installation and provider registration.
- `server/provider.ts`: register `instance` hooks; read instance defaults from
  the launch environment and merge them under session options; route
  `session.permission` answers as control work and cancel pending
  acknowledgements on `clearPendingPermissions`; thread `dataDir` into the
  connection.
- New `server/internal/instances.ts` and `server/internal/permission-ack.ts`
  with `instances.test.ts` and `permission-ack.test.ts`.
- `server/internal/session.ts`: `controls` and committed `providerOptions`
  emission, dual-channel settings acceptance, permission acknowledgement
  gating and cancellation, effective preset identity, and `admitted` logging.
- `server/internal/catalog.ts` and `catalog.test.ts`: roster parsing
  (`unavailable`, `legacyIds`, `legacyEnabled`), effective label resolution and
  DSH 0.4.1 built-in labels.
- `server/internal/launcher.ts`, `server/internal/version.ts`,
  `server/internal/runtime-manager.ts`, `server/internal/installation.ts` and
  their tests: explicit `dataDir` paths with the `PASEO_HOME` convention
  fallback.
- `server/internal/inbound.ts` and `server/internal/inbound.test.ts`: contract
  version 0.23.2 and unchanged verb/capability checks.
- `test/fake-host.mjs`, `server/provider.test.ts`,
  `server/internal/session-compat.test.ts`,
  `server/internal/session-reconnect.test.ts`, `server/live.test.ts`,
  `server/permission-gate.test.ts`, `server/provider-seams.test.ts`: new
  fixtures and coverage for the changed contract.
- `tools/surface/diff-surface.mjs`, `tools/surface/lib/seams.mjs`,
  `tools/surface/diff.test.ts`, `tools/surface/seams.test.ts`,
  `provider-seams.json`, `docs/seams.md`: diff classification, hyphenated event
  scanning, seam inventory and documentation.
- `surface/surface-0.4.0-alpha.2.json`,
  `surface/report-0.4.0-alpha.2.md`,
  `surface/surface-0.4.1-alpha.1.json`,
  `surface/report-0.4.1-alpha.1.md`: new snapshots and diff reports.
- No Paseo or DSH source changes, no new Paseo plugin, no DSH browser plugin,
  and no new DSH request/response or stream route.
