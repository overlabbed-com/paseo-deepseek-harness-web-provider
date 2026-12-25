# Design

## Evidence

Measured on the Studio Paseo daemon (0.22.3 / plugin 0.22.4) against this
provider at `origin/main` 4f9e1aa and the running DSH 0.4.0-alpha.1 host.

- Paseo maps a draft's options into both `config.providerOptions` and the
  deprecated `config.settings` alias on `session.open`
  (`plugin-provider.js` `mapSessionConfig` in @getpaseo/server 0.22.3).
- `Session.open` reads `config.providerOptions` only through `optionsOf` for
  DSH boot options (`profile`, `patch`, `isolate`); it never applies
  `plan_mode`, `agent_team` or `permission_preset`. `configure` is the only
  path for them, and it reads only `changes.settings`.
- Live reproduction via Paseo's own client SDK: creating a session with
  `providerOptions: { plan_mode: true, agent_team: "on" }` returned a config
  with both `false`/`off`. Applying the same values with `setOptions` on the
  open session did change them and appended the expected host state.
- Live reproduction of the mode round trip: `paseo agent mode <id> plan`
  succeeded, but `paseo inspect` read `currentModeId: standard` back. The
  provider's `emitConfig` computed `mode` only from the preset list, so
  `session.config.mode` overwrote Paseo's optimistic Plan selection. The host
  log did record `plan/mode { active: true }` and the Plan setting stayed on.
- The same host state persisted across a provider session reload.

## Root causes

1. `Session.open` has no step that applies the session-scoped options from the
   open request. Paseo's create screen uses exactly those values.
2. `Session.configure` accepts only the deprecated `changes.settings` channel;
   a `changes.providerOptions`-only call is silently a no-op.
3. `emitConfig` reports the preset as `mode` even while plan mode is active, so
   the mode picker (which reads `session.config.mode` via `getCurrentMode`)
   snaps back. Selecting the recorded preset while plan is active then hits the
   DSH post-first-turn preset lock instead of leaving plan mode.

## Design

### One settings application path

Extract the recognized-setting validation and application from
`configure` into a private `applySessionSettings(settings)` used by both
`configure` and the new open-time step. The accepted keys remain the three
live settings; unknown keys and invalid values keep the current refusals.
DSH boot options (`profile`/`patch`/`isolate`) stay in `optionsOf` and never
enter this path.

### Creation-time application

After `loadPresets`, `applyRequestedModel` and `loadPermissionCatalog`, and
before the first `emitConfig`, a session Paseo is creating (an open without a
persisted DSH session; `createdFresh`) collects the three live settings from
`config.providerOptions` merged over `config.settings` (the current name wins)
and runs the shared application path. The permission catalog must be loaded
first so `permission_preset` is validated against the host's options.

Application is create-only. `session.open` also serves resumes, where the host
snapshot adopted at the top of open is the durable truth: Paseo's stored
options can be stale (26 of 1,897 real dsh-web agents carry `plan_mode: true`
while their host log shows plan never entered), and replaying option commands
for state the host already has would add stray "DSH command" notices and
durable command events. A resumed session therefore keeps the snapshot's Plan
mode, Agent teams selection and permission preset. `createdFresh` is false for
a mirrored subagent child (its Session mirrors an existing DSH child), so a
child never receives the root-only `agentTeams/setEnabled` write.

Before applying, each create-time value is checked against this host: a
remembered preference the host no longer accepts (for example a retired
permission preset, or `custom` from the snapshot's vocabulary) is logged and
skipped rather than failing the create; the snapshot's permission value
stands.

When the create request itself carries `mode: "plan"` the existing `/plan`
path is authoritative: a stale `plan_mode: false` left in the options is not
allowed to undo the explicit mode. This matters for a draft that remembers an
old option while the user chose Plan in the mode picker.

### Current mode is Plan while plan is active

`emitConfig` overrides the mode derived from the preset list with
`PLAN_MODE_ID` whenever `planActive` is true. With plan off it reports the
preset as before. No change is needed to `modesFromPresets`: the stored preset
(`currentPreset`) remains the DSH agent preset.

`configure({ mode })` now handles the two directions explicitly:

- `mode: "plan"` keeps the existing `/plan` switch path.
- Any other mode while plan is active: skip `agentPresets/select` when the
  target is the recorded preset (that is the mode picker's "leave Plan"
  choice; calling `selectPreset` there would fail with the post-first-turn
  lock), run `/plan off`, then set `planActive` false. A target that differs
  from the recorded preset still goes through `selectPreset` first.

### Options in configure

`configure` merges `changes.settings` then `changes.providerOptions` (the
newer channel wins on the same key) and applies them through the shared path.
This keeps older Paseo installs working and makes the current provider contract
work when Paseo stops sending the deprecated alias.

All values are validated before the first host write (unknown key, non-boolean
`plan_mode`, invalid `agent_team`, an unknown permission preset). The earlier
code could run `/plan` and then refuse the permission value, leaving plan
active after a failed request.

`applySessionSettings` runs `/plan` only when the requested state differs from
`planActive`. DSH records a `command/run`/`command/done` pair for a `/plan`
no-op and the provider turns that into a "DSH command" notice; guarding also
makes a repeated configure (or a create whose snapshot already matches) quiet.

`null` is Paseo's reset marker for a provider option (`provider.d.ts`): both
channels can carry it. Plan and Agent teams reset to DSH's off default; the
permission preset resets to the `defaultPreset` the host's
`permissionPresets/catalog` reports. A host that publishes no catalog default
leaves the permission unchanged rather than guessing.

### Setting precedence at open

`mode: "plan"` wins over a stale `plan_mode: false` from the same request (the
draft's mode picker selected Plan). In the other direction `plan_mode: true`
wins while `mode` names a preset, because Paseo's draft Plan-mode toggle
changes only the option and leaves the preset field at `standard` — that is
the normal request for a new Plan-mode agent, not a conflict.

## Alternatives rejected

- **Change Paseo to call `setOptions` after create.** Paseo's contract already
  sends the options in the open config; the provider is the side that ignores
  them. A client workaround would still leave direct `session.open` callers
  wrong.
- **Drop the deprecated `settings` reporting then rely on
  `providerOptions`.** That would be an unrelated contract migration, could
  break older Paseo versions, and does not fix the open path.
- **Treat plan as an agent preset.** DSH models plan as a per-session switch
  (`/plan`), not a preset; the synthetic mode entry remains a report of that
  switch.

## Verification

- Unit tests through the fake host: open with plan/team/permission values,
  providerOptions-only and legacy settings opens, providerOptions-only
  configure, validation before any write, null resets, mode: plan sticks,
  mode: standard exits plan after the first turn without `PRESET_LOCKED`, a
  different preset still goes through `selectPreset`, toggling `plan_mode`
  off restores the preset mode.
- `npm run typecheck`; `npm test` 541 passed, 35 skipped.
- Live probe through Paseo's client SDK on an isolated daemon and scratch
  DSH home: create with the three options up, `setMode("standard")` →
  `setMode("plan")` round trip, and a null reset all read back correctly.

## Rollback

Revert the provider source and tests. The change adds no storage, migration,
dependency, DSH wire call, or host configuration; the host-side effects are
the same settings commands `configure` already sends.
