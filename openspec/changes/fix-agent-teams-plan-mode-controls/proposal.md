# Proposal

## Why

Paseo's new-agent composer carries the user's **Plan mode**, **Agent teams** and
**Permissions** picks in the create request's `providerOptions`. The provider
never reads those values when it opens a session, so a new agent falls back to
the host defaults the moment the first config event lands. The same options do
work when changed after the session exists, which makes the create screen look
like the controls have stopped working.

Plan mode has a second defect. While plan is active, `session.config.mode`
still reports the preset (`standard`), so Paseo's mode picker immediately snaps
back from **Plan** to **Standard**. Choosing Standard again from an active plan
would also hit the preset lock instead of leaving plan mode.

## What Changes

- Apply the session-scoped options supplied with an open/create request
  (`plan_mode`, `agent_team`, `permission_preset`) using the same path as
  `session.configure`.
- Read the current `providerOptions` channel in `session.configure` as well as
  the deprecated `settings` alias Paseo still sends.
- Report `mode: "plan"` in `session.config` while plan mode is active, and
  treat selecting a preset from plan mode as a plan-mode exit rather than a
  locked preset change.
- Add regression tests that create a session with plan and team selected and
  that exercise the Plan-mode mode round trip, including after the first turn.
- Record the behaviour as the `provider-session-options` capability.

## Capabilities

### New Capabilities

- `provider-session-options`: How the dsh-web provider applies Paseo's
  session-scoped options (Plan mode, Agent teams, permission preset) on
  create/open and on live configure, and how Plan mode is reported as the
  current mode.

### Modified Capabilities

None.

## Impact

- `server/internal/session.ts`: shared settings application, open-time
  application from `config.providerOptions`, `providerOptions` on configure,
  and plan-aware `session.config.mode` / mode changes.
- `server/provider.test.ts`: create-time-options and Plan-mode regression tests.
- No DSH wire method, Paseo configuration, dependency, or data migration
  changes. Rollback is a source revert.
