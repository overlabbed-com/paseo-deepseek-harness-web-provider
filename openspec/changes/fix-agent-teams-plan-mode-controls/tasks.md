# Tasks

## 1. Apply session options and report Plan as the current mode

- [x] 1.1 Extract the three session-scoped setting applications out of `configure` into one shared `applySessionSettings` path in `server/internal/session.ts`. Keep the three accepted keys and the existing `UNSUPPORTED_SETTING` / `INVALID_SETTING` refusals.
- [x] 1.2 In `Session.open`, only when the session is being created (`createdFresh`), after the permission catalog loads and before the first `emitConfig`, apply the `plan_mode`, `agent_team` and `permission_preset` values from the request's `config.providerOptions` merged with the deprecated `config.settings` alias. A resumed session (or a mirrored child, which is not created fresh) keeps the host snapshot. Let an explicit `mode: "plan"` win over a stale `plan_mode` option in the request.
- [x] 1.3 Read `changes.providerOptions` in `configure` as well as `changes.settings`; merge with the current name winning.
- [x] 1.4 Report `session.config.mode: "plan"` while plan is active, and let the mode picker leave plan by selecting the recorded preset without calling `selectPreset` (which is locked after the first turn). A different preset still goes through `selectPreset`.
- [x] 1.5 Validate every value before the first host write and honour Paseo's `null` reset marker (plan/team reset to off; permission resets to the host catalog's `defaultPreset`). Record that default from `permissionPresets/catalog`.
- [x] 1.6 On create, skip a remembered option value this host no longer accepts instead of failing the open; only run `/plan` when the target differs from `planActive` (a no-op command would add a "DSH command" notice).

## 2. Tests and evidence

- [x] 2.1 Add a provider test opening a session with Plan mode, Agent teams and the permission preset selected: assert the config reports all three, `agentTeams/setEnabled` got `enabled: true`, `permissionPresets/set` got the preset, and `mode` is `plan`.
- [x] 2.2 Add tests for a `providerOptions`-only configure patch (team and plan) and for refusing an unknown `providerOptions` key.
- [x] 2.3 Add a Post-first-turn Plan-mode round trip: configure `mode: "plan"` sticks, then `mode: "standard"` exits without `PRESET_LOCKED`.
- [x] 2.4 Update the three assertions that previously pinned `config.mode` to `standard` while plan was on.
- [x] 2.5 Run `npm run typecheck` and `npm test`.
- [x] 2.6 Cover providerOptions-only open (legacy settings map empty), the legacy settings alias at open, validation before any write, null resets, Plan-setting-off restoring the preset mode, and leaving Plan for a different preset before the first turn.
- [x] 2.7 Cover the create-only gate: a resumed session with conflicting stored options keeps the host snapshot and runs no option command; a stale permission value on create is skipped; a repeated plan request makes no host write; a mirrored subagent child gets no root option write.

## 3. Validation and landing

- [x] 3.1 Validate `fix-agent-teams-plan-mode-controls` with `openspec validate --strict`.
- [ ] 3.2 Commit, push the branch, open the PR and land it through the normal autonomous merge path.
- [x] 3.3 Live-verify on an isolated Paseo daemon (port 6791, worktree provider `4f9e1aa-dirty`, scratch DSH_HOME): create with `plan_mode: true`, `agent_team: "on"`, `permission_preset: "read-only"` came up with all three applied and mode `plan`; `setMode("standard")` exited plan, `setMode("plan")` re-entered it, and `setOptions({agent_team: "off"})` applied. The scratch DSH session log shows `plan/mode` true→false→true and `team/mode` true→false.
- [ ] 3.4 Deploy the merged provider to the main Paseo daemon's managed plugin checkout; a reload of the running daemon would interrupt this session's host, so schedule it at the next safe point and verify the served commit afterward.

## Verification notes

- `npm run typecheck`: passed.
- `npm test`: 541 passed, 35 skipped (576); 39 test files passed, 13 skipped.
- `openspec validate fix-agent-teams-plan-mode-controls --strict`: valid.
- Live isolated daemon (final code): created agent `75235998-e294-4285-8688-c21ddc35670e` with the three options selected; read back `mode: plan`, `plan_mode: true`, `agent_team: "on"`, `permission_preset: "read-only"`. After `setMode("standard")` read back `mode: standard`, `plan_mode: false`; after `setMode("plan")` read back `mode: plan`, `plan_mode: true`; after `agent.reload()` the state stayed `mode: plan` with no extra `/plan` command; after `setOptions({agent_team: "off"})` read back `agent_team: "off"`; after `setOptions({plan_mode: null, agent_team: null})` read back `mode: standard`, `plan_mode: false`, `agent_team: "off"`.
- Scratch DSH session `session-985bdefc-fe6d-48da-8961-df3ef199df72` log: `command/run plan` (seq 5) → `plan/mode` true (seq 6); `team/mode` true (seq 11); `/plan off` (seq 12) → active false (seq 13); `/plan` (seq 16) → active true (seq 17); `team/mode` false (seq 32); `/plan off` (seq 33). No command events around the reload.
