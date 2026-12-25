# Spec Delta

## Purpose

Define how the dsh-web provider applies Paseo's session-scoped options — Plan
mode, Agent teams and the permission preset — at session creation and on a live
configure, and how plan mode is reflected as the session's current mode.

## ADDED Requirements

### Requirement: Creating a session applies its session-scoped options

When a session is created, the provider SHALL apply each recognized option
from the request's `config.providerOptions` (or the deprecated
`config.settings` alias) before the first `session.config`. The recognized
options are `plan_mode`, `agent_team` and `permission_preset`; boot options
(`profile`, `patch`, `isolate`) are not session settings.

#### Scenario: New agent created with Plan mode and Agent teams selected

- **WHEN** Paseo opens a new session with `providerOptions: { plan_mode: true, agent_team: "on" }`
- **THEN** the first config event reports `plan_mode: true` and `agent_team: "on"`, DSH has received `/plan` and `agentTeams/setEnabled { enabled: true }`, and `session.config.mode` is `"plan"`

#### Scenario: New agent created with a permission preset selected

- **WHEN** Paseo opens a new session with `providerOptions.permission_preset: "read-only"`
- **THEN** the host permission preset is set to `read-only` and the config's permission setting reports `read-only`

#### Scenario: No options were selected

- **WHEN** a session opens with no recognized options in either channel
- **THEN** the provider applies no setting change and reports the host snapshot's state unchanged

#### Scenario: Option-launch configuration arrives in the deprecated settings channel

- **WHEN** an older Paseo sends `settings: { plan_mode: true }` at session open instead of `providerOptions`
- **THEN** the provider applies Plan mode from that channel exactly as from `providerOptions`

#### Scenario: A remembered option value the host no longer accepts

- **WHEN** a new session is created with a stored permission preset the host catalog does not list
- **THEN** the provider skips that value, keeps the host snapshot's permission, and the session still opens

#### Scenario: Mirrored subagent child opens

- **WHEN** a mirrored DSH subagent child opens with the parent's config copied by Paseo
- **THEN** the provider does not issue root-only option writes such as `agentTeams/setEnabled` for the child; it relies on the child's host state

### Requirement: Reopening keeps the host's durable option state

A resumed session SHALL adopt the Plan mode, Agent teams selection and
permission preset from the host snapshot. Stored open-request options SHALL NOT
be applied again on reopen, and the provider SHALL NOT run option commands
such as `/plan` for a state the host already holds.

#### Scenario: Stored options conflict with the host snapshot on reopen

- **WHEN** a reopened session is asked for `plan_mode: false` and an unknown permission preset while the host snapshot has plan active
- **THEN** the config reports the snapshot's plan mode and permission, and no option command is executed

### Requirement: Live configure reads the current providerOptions channel

`session.configure` SHALL read session-scoped option changes from
`changes.providerOptions` as well as the deprecated `changes.settings` alias,
merging both before validation and application. A providerOptions-only change
MUST take effect; unknown keys and invalid option values MUST still fail the
whole request before any host write.

#### Scenario: Agent teams is changed with a providerOptions-only patch

- **WHEN** Paseo sends `session.configure` with `changes: { providerOptions: { agent_team: "on" } }`
- **THEN** the provider calls `agentTeams/setEnabled` with `enabled: true` and the next config reports `agent_team: "on"`

#### Scenario: Plan mode is toggled with a providerOptions-only patch

- **WHEN** Paseo sends `session.configure` with `changes: { providerOptions: { plan_mode: true } }`
- **THEN** the provider runs `/plan` and the config reports the Plan setting on and `mode: "plan"`

#### Scenario: Unknown providerOptions key

- **WHEN** a configure patch includes a key that is not one of the session-scoped options
- **THEN** the request is refused with `UNSUPPORTED_SETTING` and no host write is attempted

#### Scenario: A patch repeats the state the session already holds

- **WHEN** Paseo configures `plan_mode: true` while plan mode is already active
- **THEN** no `/plan` command is run and no host request is made

### Requirement: A null option value resets the option to its provider default

`session.configure` SHALL treat a `null` value for a session-scoped option as
Paseo's reset marker: `plan_mode` and `agent_team` return to DSH's default
(off), and `permission_preset` returns to the host catalog's `defaultPreset`.
The next `session.config` SHALL report the value the host now holds.

#### Scenario: Plan mode and Agent teams are reset with null

- **WHEN** Paseo sends `providerOptions: { plan_mode: null, agent_team: null }`
- **THEN** plan mode turns off, the config mode returns to the recorded preset, and the config reports `agent_team: "off"`

#### Scenario: Permission preset is reset with null

- **WHEN** Paseo sends `providerOptions: { permission_preset: null }`
- **THEN** the host permission preset is set to the catalog's default preset and the config reports that value

### Requirement: Plan mode is reported as the session's current mode while active

While DSH plan mode is active, the provider SHALL report `mode: "plan"` in
`session.config`; when it ends, the recorded preset is reported again. Exiting
plan mode by choosing the recorded preset SHALL NOT call `agentPresets/select`
(presets lock after the first turn) or fail with `PRESET_LOCKED`.

#### Scenario: Selecting Plan from the mode picker sticks

- **WHEN** Paseo configures `mode: "plan"` on an open session
- **THEN** `/plan` runs and `session.config.mode` is `"plan"` (with the Plan setting on), not the previous preset

#### Scenario: Leaving plan mode via the mode picker after the first turn

- **WHEN** plan mode is active on a session that already had its first turn and Paseo configures `mode: "standard"` (the recorded preset)
- **THEN** the provider runs `/plan off`, reports the setting off and `mode: "standard"`, and the request succeeds without a preset-lock error

#### Scenario: Switching to a different preset from plan mode before the first turn

- **WHEN** plan mode is active on a blank session and Paseo configures another valid preset
- **THEN** the preset is selected, plan mode is turned off, and the config reports that preset

#### Scenario: Toggling the Plan setting off restores the preset mode

- **WHEN** Paseo configures `plan_mode: false` while plan mode is active
- **THEN** `/plan off` runs and `session.config.mode` becomes the recorded agent preset
