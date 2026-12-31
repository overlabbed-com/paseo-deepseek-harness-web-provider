# Design

## Context

See `proposal.md` for motivation. The design rests on this measured state:

- **Paseo:** `paseo --version` reports `0.23.2`. The provider's `package.json`
  declared `@getpaseo/plugin` `^0.22.4`; the installed package is `0.23.2`.
  `ProviderInput` in `@getpaseo/plugin/dist/server/provider.d.ts` still has the
  same 13 verbs, and the provider advertises the same capability list.
  Paseo 0.23.2 adds the surroundings the provider now uses: `instance`
  (`ProviderInstanceHooks` with `instanceSettings` fields/schema and
  `resolveInstance` env/unsetEnv/args), `PluginServerContext.dataDir`, the
  caller `account`/`origin` context, access/authentication and lifecycle hooks,
  and new client renderers.
- **DSH:** `/Applications/DeepSeek Harness.app` reports `0.4.1-alpha.1`
  (`CFBundleShortVersionString`), and the develop feed offers `0.4.1-alpha.1`.
  The provider-managed runtime pointer at
  `<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/current` names
  `0.4.0-alpha.2`.
- **Surface diff 0.4.0-alpha.2 → 0.4.1-alpha.1:** 54 packages (from 53), 335
  methods, 464 parameters, 39 events; endpoints +3 / −3 / 11 changed, with the
  three additions and removals being the `accountNotifications/*` move from
  `@deepseek-ai/dsh-deepseek-account` to
  `@deepseek-ai/dsh-deepseek-account-notifications`; no relevant new provider
  verbs. `tools/surface/diff-surface.mjs` classifies 0 breaking provider seams,
  1 reflection gap (`agentPresets/list` result schema emptied while
  `result.typeSymbol` stays
  `@deepseek-ai/dsh-agent-preset-registry/types#AgentPresetRoster`), and 5
  seams with compatible changes (`agentPresets/label`, `agentPresets/list`,
  `agentPresets/select`, `permissionPresets/catalog`, `session/prompt`).
- **Baseline diff 0.4.0-alpha.1 → 0.4.0-alpha.2:** the report records
  `session/search` removed and `session/searchStream` added. The provider sends
  `session/searchStream` on the picker query path now. It collects its `matches`
  batches through the `done` frame and falls back to title-substring matching,
  loudly, when the host has no index, lacks the method, or the stream fails or
  times out. The refreshed `surface/report-0.4.0-alpha.2.md` has no structural
  break against the updated seam inventory.
- **DSH 0.4.1 changes that matter:**
  - `permissionPresets/catalog` options gain optional `requiresConfirmation`.
    DSH's server sets it on `auto`; DSH's own client UI also gates
    `danger-full-access`, which does not carry the flag on the host.
  - `session/prompt`'s result gains optional `admitted` ("True when the prompt
    bypassed the pending queue directly into step admission").
  - `agentPresets/list` returns offered `presets` plus `unavailable`,
    `legacyIds` and `legacyEnabled`; its generated result schema is empty in
    the snapshot (reflection gap), so the runtime answer is the only accurate
    source.
  - `agentPresets/label` returns the display metadata for the Session's
    *effective* preset, and the `agent-preset/selected` Session event records
    the preset a Session runs under.
  - Built-in labels changed to `standard` → Legacy mode, `chat` → Chat mode,
    `ptc` → Agent Mode, `minimal` → Minimal mode; `cordis` is a recorded legacy
    alias the host resolves to `standard`.
- **Provider state before this change:** `session.config` emitted the deprecated
  `settings` array. The provider ignored `requiresConfirmation` and `admitted`.
  It labelled a recorded preset absent from the roster by `agentPresets/label`
  without following its effective id. It hardcoded
  `<PASEO_HOME>/plugin-data/dsh-web-provider` and registered no `instance`
  hooks.
- **Deployment state:** the installed plugin serves commit `4048bb7`, the
  catalog warm-race fix. The work branch carries its cherry-pick as `1205c89`
  (current head commit). Rollout and rollback must preserve that commit; do not
  replace or revert it.
- Paseo's provider settings picker has no interception hook for a provider
  option selection, and DSH browser plugins do not run inside Paseo.

## Goals / Non-Goals

**Goals:**

- Adopt the Paseo 0.23.2 seams that remove real defects: `controls` plus
  committed `providerOptions`, an explicit plugin data directory, provider
  instances with DSH home/profile/isolation, and `clearPendingPermissions` for
  cancelling pending acknowledgements.
- Give Paseo the same risk-acknowledgement bar DSH's own UI applies to risky
  permission presets, using Paseo's native permission prompt and without any
  new plugin or upstream change.
- Report the preset DSH actually runs, with DSH 0.4.1's built-in labels, and
  record `admitted` without inventing a Paseo prompt state.
- Keep the surface snapshots, diff classification and seam inventory truthful
  for Paseo 0.23.2 and DSH 0.4.1-alpha.1.
- Roll out through backups, a plugin deploy before the runtime update, an
  idle-prompt checkpoint, a fresh-host check and a tested rollback.

**Non-Goals:**

- No adoption of workspace installation-directory flags, account notifications,
  office preview, live share, device hub, connectors, or other DSH routes with
  no provider consumer.
- No Paseo access/authentication hooks, blocking lifecycle hooks, caller
  account/origin context, or new client renderers; this bridge has no consumer
  for them.
- No new Paseo plugin or DSH browser plugin, and no Paseo or DSH source change.
- No managed DSH home, sign-in command, home creation or home cleanup; DSH
  homes and credentials remain the user's.
- No new provider verb, no new DSH request/response or stream route, and no
  change to the 13 `ProviderInput` verbs or capability list.
- No automatic host restart after a runtime update, and no Paseo "queued"
  prompt result.

## Decisions

### 1. Use Paseo's native permission prompt for the acknowledgement gate

- Paseo's provider settings picker has no interception slot: the provider can
  describe options in `controls` and publish committed values, but Paseo sends
  the chosen value to `session.configure`. A separate Paseo plugin cannot
  intercept that call. DSH's own warning UI is a browser plugin and does not
  run in Paseo.
- The provider therefore owns the gate inside its live `session.configure`
  path and reuses Paseo's already-advertised `permission` capability:
  - The provider gates a preset when the current catalog option has
    `requiresConfirmation: true` or its value is in the known risky set
    `{auto, danger-full-access}`. The known set covers DSH's unflagged Full
    access UI gate and an older/cached catalog without the flag.
  - Before validating a permission change, the provider re-reads
    `permissionPresets/catalog` so the decision uses the catalog the host
    serves now.
  - No DSH write happens while the prompt is open. The provider emits
    `session.permission` with `kind: "mode"`, a unique
    `dsh-permission-ack-<uuid>` id, `metadata.permissionPreset`, and an `allow`
    action plus a `cancel` deny action.
  - The configure request settles as soon as the card is raised, without a
    write, and the config it reports keeps the current preset. Paseo holds its
    per-agent lifecycle lock until `configure` returns, so settling first frees
    that lock for a message send or an agent close that arrives while the card
    is open.
  - The answer arrives on `session.permission`, which Paseo's dispatch path
    handles as control work. Allow re-reads the catalog and calls
    `permissionPresets/set` only if the preset is still offered, then publishes
    `session.config`; Paseo applies that option change to the agent. A
    withdrawn preset leaves the current preset in place and posts a warning
    `session.notice`.
  - Decline or cancel resolves the card with no write. A second gated change
    while one acknowledgement is pending fails with
    `PERMISSION_ACKNOWLEDGEMENT_PENDING`; selecting the preset already in
    effect raises no prompt and writes nothing.
  - A stored create-time gated option is advisory: open skips it with a
    warning `session.notice` and no prompt. The user selects the preset in
    Paseo to receive the prompt.
  - `clearPendingPermissions` on a prompt, an interrupt, a failed or canceled
    turn, session close and host failure all cancel pending acknowledgements,
    emit `session.permission_resolved`, and leave the current preset unchanged.
    A late Allow after cancellation cannot apply. A `clearPendingPermissions`
    prompt that arrives while a gated configure is still queued fails that
    configure declined without raising a card.
- **Rejected alternatives:**
  - A new Paseo plugin to intercept the settings picker: no interception slot
    exists, it would need a Paseo source change, and it adds a second plugin for
    a provider-internal safety decision.
  - A DSH browser plugin rendering the warning in DSH's UI: DSH browser plugins
    do not run in Paseo, which renders provider controls itself.
  - Relying only on the host's `requiresConfirmation` flag: DSH's server does
    not flag `danger-full-access` yet its own UI gates it, so Paseo would offer
    Full access with no acknowledgement. First-class parity requires the known
    preset set.
  - Removing risky presets from Paseo's picker or refusing them outright:
    loses a supported DSH capability instead of matching DSH's safety bar.
  - Blocking `session.open` on a prompt for a stored gated option: the user did
    not request a change on open; a notice with an explicit select is better.
  - Waiting inside `configure` for the answer (the first implementation): live
    2026-12-31 verification on Paseo 0.23.2 showed a message send or agent
    delete queues behind Paseo's lifecycle lock while configure waits, so the
    provider never receives `clearPendingPermissions` or `session.close` until
    the card is answered or the client times out. Settling configure first
    avoids that stall at the cost of reporting the config change before the
    preset applies.
- **Fallback gate:** the idle permission-prompt checkpoint remains a go/no-go
  step. If Paseo does not render or answer an idle session's prompt, stop and
  bring back a Paseo-plugin fallback design rather than shipping a partial
  gate. The chosen decoupled path settles configure before the answer so send
  and close stay unblocked while the card is open.

### 2. Port DSH 0.4.1 warning copy statically

- The Auto and Full access copy is a static English port of DSH 0.4.1's warning
  strings (Auto title, description, token-cost sentence; Full access title and
  description), adapted to selecting a preset for a session rather than making
  it the new-session default. The provider replaces DSH's interactive
  reviewer-model picker, settings button and "don't remind me" preference with
  a sentence saying those controls stay in DSH.
- Any other host-flagged preset uses its host name and description plus a
  generic sandbox-and-approval risk sentence; a missing description leaves the
  generic sentence alone, and a blank name falls back to the preset id.
- Paseo's permission card renders plain text, so the copy carries no Markdown
  links or HTML and the allow/cancel labels name the preset explicitly.
- **Rejected alternatives:**
  - Reading DSH's locale files or app resources at runtime: couples the
    provider to DSH's archive layout and version, and the provider should not
    read the Desktop app's resources.
  - Using only the host-provided description: DSH's risk and token-cost
    warnings are not all in the catalog's option description.
  - Fetching warning text over a DSH endpoint: no such endpoint exists.
  - Carrying DSH's markdown links and interactive controls: Paseo renders them
    as inert text.
- Expect the copy to drift when DSH changes wording; tests pin the current
  strings and the generic fallback covers presets without a ported copy.

### 3. Publish `controls` plus committed `providerOptions`; keep accepting both channels

- `session.config` reports `controls` descriptors for Plan (toggle), Agent
  teams (select, only once the host exposes team state) and Permissions
  (select, with each option's description and the host default as
  `defaultValue`). The same event reports committed values in
  `providerOptions`; it no longer emits the deprecated `settings` array.
- `session.configure` merges `changes.settings` then `changes.providerOptions`
  (current name wins) and open reads either channel, so an older Paseo keeps
  working. `null` remains the reset marker; Plan and Agent teams reset to off
  and the permission preset resets to the host catalog's `defaultPreset`.
- **Rejected alternatives:** emitting both channels duplicates a value and
  invites disagreement. Reading only `providerOptions` breaks older Paseo.
  Keeping `settings` does not adopt the 0.23.2 contract and would leave the
  composer without the new control metadata. Dropping the permission select
  loses the entry point for the acknowledgement gate.

### 4. Follow the effective preset through roster, label and event

- The provider parses `agentPresets/list` into offered presets plus an
  `unavailable` map, `legacyIds` and `legacyEnabled`. The provider normalizes
  the legacy metadata but does not itself add hidden presets to Paseo's mode
  list. It reports the host's offered list and uses `unavailable` only for a
  recorded or selected id that the host does not offer.
- When the host does not offer the recorded preset, the provider resolves it in
  order:
  1. the `unavailable` entry, whose `id` is the effective preset (for example
     `cordis` → `standard`); if the host offers that effective id, follow it
     and report the effective id as current mode;
  2. `agentPresets/label`, whose non-empty `id` is also the effective preset;
  3. older-host fallback: the recorded id with the label endpoint's name or the
     id itself.
- The `agent-preset/selected` event updates the current preset when DSH changes
  it outside Paseo's own `agentPresets/select` call; an unavailable selection
  resolves its label asynchronously. Replay updates state without emitting a
  config echo.
- Built-in labels without a published host name follow DSH 0.4.1: Legacy mode,
  Chat mode, Agent Mode, Minimal mode. The provider does not give `cordis` a
  separate Creator label because DSH runs `standard`.
- **Rejected alternatives:** reporting the recorded id while DSH runs the
  effective preset would make the mode picker lie. Keeping the old
  `Standard`/`PTC`/`Creator`/`Minimal` labels loses DSH 0.4.1's names.
  Treating `legacyEnabled: false` as a provider-side filter ignores that DSH
  owns the Legacy switch and the roster already reflects it. Populating Paseo
  modes from `unavailable` would offer hidden legacy presets. Trusting the
  generated result schema fails because it is empty for `agentPresets/list`.

### 5. Record prompt admission without changing Paseo's prompt result

- After a successful `session/prompt`, the provider reads optional `admitted`
  from the receipt and logs it with the queue/steer mode (`admitted=true`,
  `false`, or `unreported`). The turn-id mapping and
  `session.prompt_result` (`turn` or `steer`) stay unchanged.
- **Rejected alternatives:** adding a Paseo "queued" result (the package's
  `session.prompt_result` union has no such variant), emitting a warning notice
  when `admitted` is false (a queued prompt is normal DSH behavior), or failing
  a prompt when the field is absent (older hosts omit it).

### 6. Instances use existing DSH homes and launch-env defaults, with no managed home

- The three instance settings are plain field descriptors: `dshHome` (optional
  text, `~/.dsh` placeholder, blank means the daemon's ambient home),
  `defaultProfile` (text, default `web`) and `isolation` (select, default
  `auto`: auto-detect, isolate, leave profile unchanged). The provider
  validates profile names as safe path segments. It expands a configured home
  from `~` / `~/...`, requires an absolute path and checks that the directory
  already exists.
- `resolveInstance` is pure apart from that existence check. It returns
  `PASEO_DSH_PROFILE` and `PASEO_DSH_ISOLATE`, plus `DSH_HOME` for a configured
  home. A configured home also returns `unsetEnv: ["DEEPSEEK_API_KEY"]` so an
  ambient API key cannot override the chosen home's credential store; Paseo
  layers the user's explicit instance env afterwards, so an explicit
  `DEEPSEEK_API_KEY` still wins. An ambient home leaves the daemon environment
  and credential lookup untouched.
- The provider declares no `prepareInstance`, `cleanupInstance` or
  `signInCommand`. A configured DSH home is the user's existing home with its
  credentials, profiles and sessions; creating, writing or deleting it would
  risk user data and duplicate DSH's own credential flow.
- `provider.ts` reads `PASEO_DSH_PROFILE` and `PASEO_DSH_ISOLATE` back from
  `request.launch.env` and merges them under a session's `providerOptions`, so
  a per-session `profile` or `isolate` overrides the instance default while the
  shared host boots with the instance defaults. The provider ignores malformed
  env values and falls back to `web` / `auto` rather than failing a session.
- **Rejected alternatives:**
  - Declaring Paseo managed directories for the DSH home: Paseo's managed
    folder would be a new empty home, not the user's existing DSH data; moving
    or copying the home would risk credentials and session stores.
  - Secret fields or a `signInCommand`: DSH already owns credentials in its
    home, and the provider has no sign-in flow to drive.
  - Creating a missing home or accepting relative paths: a relative path would
    resolve against the daemon's cwd and silently pick the wrong home; creating
    a home would hide a typo.
  - Always unsetting `DEEPSEEK_API_KEY`: it would break an ambient-home login
    that relies on the daemon's key.
  - Carrying defaults as launch `args`: `resolveInstance.env` is the supported
    carrier, and `connect` receives the launch env, not the instance settings.

### 7. `dataDir` owns writable state; the launcher still derives `PASEO_HOME`

- `server.dataDir` is Paseo's explicit plugin directory
  (`<PASEO_HOME>/plugin-data/dsh-web-provider`). It feeds the runtime store
  (`<dataDir>/runtimes`), usage logs (`<dataDir>/usage`), served-commit file
  (`<dataDir>/served-commit.txt`), stable launcher stub
  (`<dataDir>/bin/dsh-web-host.sh`), and the installation/runtime manager's
  active-runtime resolution, update and rollback paths. When `dataDir` is
  absent (direct API use, tests), the existing `PASEO_HOME` convention remains
  the fallback.
- The tracked `scripts/dsh-web-host.sh` and the stable stub still resolve
  `PASEO_HOME` independently, because they run as standalone shells before the
  plugin process exists. Under Paseo's documented layout the two paths name the
  same directory; tests assert the equivalence (`stableLauncherPath(base,
  dataDir)` equals the default stub, and `runtimeRootForDataDir(dataDir)` equals
  `runtimeRootFor(paseoHome)`), and the rollout verifies the launcher sees the
  `current` pointer the updater wrote. A daemon configured with a `dataDir`
  outside that layout is a configuration mismatch to resolve before a runtime
  update, not something the provider silently relocates.
- **Rejected alternatives:** keeping the hardcoded convention breaks an explicit
  `dataDir` and splits state. Storing runtime/usage under the plugin checkout
  would lose it during an in-place update. Changing the launcher to read a
  hardcoded dataDir fails because the launcher is standalone and only has its
  environment. Ignoring `dataDir` is not an option.

### 8. Surface diff separates compatibility classes and the seam scanner accepts hyphens

- The change commits two snapshots: `surface/surface-0.4.0-alpha.2.json`
  (baseline) and `surface/surface-0.4.1-alpha.1.json` (target), with their
  reports.
- `tools/surface/diff-surface.mjs` classifies each changed provider seam leaf:
  description-only edits and optional additions to result or parameter schemas
  count as compatible. The differ reports a reflection gap when a result schema
  goes empty while `result.typeSymbol` stays unchanged. It compares a
  same-named endpoint that moves to another package against its new package.
  Removals, changed parameter/result types and `required` list changes remain
  breaking. The report lists breaking, reflection-gap and compatible changes
  separately and says plainly when no seam structurally broke.
- `tools/surface/lib/seams.mjs` accepts a hyphen in the first path segment so
  the scanner inventories `agent-preset/selected` and `user-questions/request`
  as events/references instead of dropping them. The provider regenerates
  `provider-seams.json` and updates `docs/seams.md` counts and adoption notes.
  The 41 wire routes stay the same because `session/searchStream` replaces the
  removed `session/search`.
- **Rejected alternatives:** reporting every schema leaf change as breaking
  would claim breaking seams that do not change the wire contract. Suppressing
  the reflection gap hides real schema loss. Ignoring moves could make a
  package split look like remove + add. Leaving the unary `session/search` call
  in place after its removal would carry the real regression; the seam report
  caught it, so the streaming route is adopted instead.

## Risks / Trade-offs

- **Idle prompt delivery** — Paseo runs a gated `session.configure` through its
  agent lifecycle lock. The first implementation waited inside configure for
  the answer; live 2026-12-31 verification on Paseo 0.23.2 showed a message
  send or agent delete then queued behind the open card and waited until the
  answer or a 60-second client timeout, while no preset write occurred. The
  chosen design settles configure before the answer, so the lock is free while
  the card is open; the allowed write runs after the answer and publishes
  `session.config`. Cost: the option change reports success before the preset
  applies and Paseo shows the new value only after Allow. A withdrawn preset
  posts a warning notice. Mitigation: the live checkpoint on `74fe142` passed,
  with configure settling in 22 ms, a send with the card open in 11 ms, delete
  with the card open in 3 ms, and no write on deny or close.
- **Warning copy drift** — DSH may change its English wording. Mitigation:
  tests pin the copy, adapt it to preset selection, and cover other flagged
  presets with a generic risk sentence; refresh the port when DSH wording
  changes.
- **Host flag coverage** — a future risky preset that the host neither flags
  nor adds to the known set would go ungated. Mitigation: the DSH catalog
  contract marks confirmation presets; the known set covers the current
  unflagged Full access UI gate; review new DSH built-ins at each release.
- **Stored gated option surprise** — a remembered Auto/Full access selection is
  not applied on open. Mitigation: a warning notice explains why and points to
  selecting the preset in Paseo; the user still gets an explicit prompt.
- **`dataDir` / `PASEO_HOME` split** — an operator setting them differently
  would make the launcher miss a runtime the updater activated. Mitigation:
  equivalence tests, documented layout and a live launcher/update check;
  treat a mismatch as a configuration error.
- **Hidden legacy behavior** — `legacyIds` / `legacyEnabled` semantics may vary
  by host or profile. Mitigation: parse defensively, use only `unavailable`
  and the effective id for display, and verify on a fresh 0.4.1 host.
- **Diff classification heuristics** — a heuristic could hide a real break.
  Mitigation: removals, type changes and `required` changes stay breaking;
  reports separate categories; tests pin each category.
- **Rollout order** — deploying the runtime before the plugin would leave the
  old provider in place, which does not gate `requiresConfirmation`; deploying
  a branch without `1205c89` would regress the catalog warm-race fix.
  Mitigation: plugin deploy and commit verification precede the runtime update;
  `1205c89` is a required ancestor of the deployed commit.
- **Running host stays on the old runtime** — the update swaps the pointer for
  new host starts only. Mitigation: existing update semantics, stated in the
  success message, and a controlled fresh-host verification.
- **Storage compatibility on rollback** — a 0.4.1 host may write storage that
  an older runtime cannot read. Mitigation: back up `workspace.json`,
  `schedule.json` and any routed SQLite database before the first 0.4.1 boot,
  and record the restore path with the pointer rollback.
- **Search stream failure** — `session/searchStream` is a stream, so a host
  can fail after opening it or omit `done`. Mitigation: the collector cancels
  on timeout, requires a `done` frame to treat the result as complete, and
  falls back to title matching on any failure.
- **Provider reload closes its active DSH sessions** — measured in an isolated
  Paseo 0.23.2 daemon on 2026-12-31: `paseo plugin reload dsh-web-provider`
  changed an idle test agent to `closed`, because the provider process owns the
  DSH host child. Rollout therefore runs the plugin update/reload from outside
  a session the provider is hosting; do not reload it from inside that
  session.

## Migration Plan

1. Back up DSH storages (`~/.dsh/storages/workspace.json`,
   `schedule.json` and any routed SQLite database) and Paseo plugin/runtime
   state (`config.json`, `plugin-data/dsh-web-provider/runtimes/current` and
   `previous`, stable launcher); verify copies and hashes.
2. Deploy the merged plugin while Paseo 0.23.2 runs and the provider-managed
   runtime is still 0.4.0-alpha.2. Verify the served commit is a descendant of
   `1205c89` (with the installed `4048bb7` warm-race fix) and the provider is
   available.
3. Run the idle permission-prompt checkpoint: select Auto and Full access on an
   idle session, answer Allow and Cancel, clear pending permissions, send a
   message and close an agent while a card is open, and open a session carrying
   a stored gated option. Stop and bring back a Paseo-plugin fallback design if
   the card does not appear or answer for an idle session.
4. Update the provider-managed runtime from 0.4.0-alpha.2 to 0.4.1-alpha.1
   through the existing Installation Update path; verify artifact size and
   sha512, `current`/`previous` pointers, unchanged running host PIDs, and
   untouched Desktop app/profiles/storages.
5. Verify a fresh host on 0.4.1-alpha.1: offered presets and built-in labels,
   effective identity (`cordis` → `standard`), `requiresConfirmation` gating,
   `admitted` logging, controls and committed options, instance defaults,
   custom-home credential isolation, `dataDir` usage/served-commit/runtime
   pointers, and the launcher seeing the active pointer.
6. Rollback: swap `current`/`previous` to restore 0.4.0-alpha.2; removing
   `current` falls back to the installed Desktop app, which is 0.4.1-alpha.1,
   so a true runtime rollback needs the pointer swap. Redeploy the previous
   plugin checkout only if needed, keeping `1205c89`; restore DSH storages if
   the 0.4.1 host migrated them.
