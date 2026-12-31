# provider-session-controls Specification

## Purpose

Defines how the provider reports session controls and committed options, how it resolves effective preset identity and labels, and how it records prompt admission.

## Requirements

### Requirement: Session config publishes controls and committed providerOptions

`session.config` SHALL report `controls` for Plan (toggle), Agent teams (select, when known) and Permissions (select, when the catalog offers options, with option descriptions and the host default as `defaultValue`), and SHALL publish committed values in `providerOptions`. It SHALL NOT emit the deprecated `settings` array.

#### Scenario: Config carries controls and committed values

- **WHEN** a session emits `session.config` after the permission catalog and team state are known
- **THEN** the config has `controls` for Plan, Agent teams and Permissions and `providerOptions` values for `plan_mode`, `agent_team` and `permission_preset`

#### Scenario: No deprecated settings emission

- **WHEN** any `session.config` event is emitted
- **THEN** it contains no `settings` property

#### Scenario: Permission control carries the host default and descriptions

- **WHEN** the host catalog reports a default preset and option descriptions
- **THEN** the Permissions control has that `defaultValue` and its choices carry the host descriptions

### Requirement: Both option channels remain accepted

The provider SHALL accept session option values from `settings` and `providerOptions` on open and configure, with `providerOptions` winning on the same key, and SHALL honor `null` reset markers: Plan and Agent teams reset off, and permission resets to the host catalog's `defaultPreset`.

#### Scenario: Older Paseo sends only settings

- **WHEN** an open or configure request carries options only in `settings`
- **THEN** the provider applies them exactly as from `providerOptions`

#### Scenario: Both channels carry the same key

- **WHEN** a configure patch carries `settings: { plan_mode: false }` and `providerOptions: { plan_mode: true }`
- **THEN** the provider applies `true`

#### Scenario: Null resets

- **WHEN** a configure patch sends `null` for `plan_mode`, `agent_team` or `permission_preset`
- **THEN** Plan and Agent teams reset off and the permission preset resets to the host catalog's `defaultPreset`

### Requirement: Built-in preset labels follow DSH 0.4.1

When the host publishes no name for a preset, the provider SHALL label `standard` as Legacy mode, `chat` as Chat mode, `ptc` as Agent Mode and `minimal` as Minimal mode, and any unknown id by its id. A host-published name and description SHALL win over the built-in map. `cordis` SHALL NOT be presented as a separate Creator mode.

#### Scenario: Built-ins without published names

- **WHEN** the roster offers `standard`, `chat`, `ptc` and `minimal` without names
- **THEN** their labels are Legacy mode, Chat mode, Agent Mode and Minimal mode

#### Scenario: Host name wins

- **WHEN** a roster entry publishes its own name and description
- **THEN** the mode uses the host name and description rather than the built-in label

#### Scenario: Cordis is an alias

- **WHEN** a Session records `cordis`
- **THEN** the label resolution does not create a separate Creator mode for it

### Requirement: Recorded preset absent from the offered roster reports effective identity

When a Session records a preset absent from the offered roster, the provider SHALL resolve display metadata from `agentPresets/list`'s `unavailable` map first and `agentPresets/label` second, report the returned effective id as current mode when it is offered, and fall back to the recorded id on older hosts or null answers. It SHALL NOT silently relabel the Session as the default preset.

#### Scenario: Legacy alias resolves to an offered preset

- **WHEN** a Session records `cordis` and the roster's `unavailable` map maps it to `standard`, which is offered
- **THEN** the provider reports `standard` as the current mode with the Legacy mode label

#### Scenario: Hidden entry with the same id

- **WHEN** a Session records an id present in `unavailable` without a different effective id
- **THEN** the provider reports that recorded id as current mode with the unavailable entry's label

#### Scenario: Label endpoint returns the effective preset

- **WHEN** the recorded preset is absent from the roster and `agentPresets/label` returns a different non-empty `id`, name and description
- **THEN** the mode uses the effective id and returned metadata

#### Scenario: Older host fallback

- **WHEN** `agentPresets/label` returns null or `gateway/method-unavailable`
- **THEN** the provider reports the recorded id as the mode with the id as its label and does not substitute the default preset

### Requirement: Host preset selection updates the reported mode

The provider SHALL follow the `agent-preset/selected` Session event and update the reported current preset when DSH changes it outside Paseo's own selection call. An unavailable selection SHALL resolve its label without failing; replay SHALL update state without emitting a config echo.

#### Scenario: Event selects an offered preset

- **WHEN** a live Session receives `agent-preset/selected` naming an offered preset
- **THEN** the provider updates the current preset and emits a config event with that mode

#### Scenario: Event selects a hidden or alias preset

- **WHEN** a live Session receives `agent-preset/selected` naming a preset absent from the offered roster
- **THEN** the provider resolves its label through the roster or label endpoint without failing the Session

#### Scenario: Replay of a selection event

- **WHEN** a replayed Session log contains `agent-preset/selected`
- **THEN** the provider records the preset without emitting a config echo during replay

### Requirement: Prompt admission is logged without changing the Paseo result

On a successful `session/prompt`, the provider SHALL read the optional `admitted` boolean and log it with the queue or steer mode (`true`, `false`, or `unreported` when absent or malformed). It SHALL keep emitting `session.prompt_result` as `turn` or `steer` and SHALL NOT invent a queued Paseo result.

#### Scenario: Prompt was admitted

- **WHEN** DSH answers `session/prompt` with `{ accepted: true, admitted: true }`
- **THEN** the provider logs `admitted=true` and emits `session.prompt_result` as `turn`

#### Scenario: Prompt was queued

- **WHEN** DSH answers `session/prompt` with `{ accepted: true, admitted: false }`
- **THEN** the provider logs `admitted=false` and still emits `session.prompt_result` as `turn`, with no queued result variant

#### Scenario: Admission absent or malformed

- **WHEN** the receipt omits `admitted` or carries a non-boolean value
- **THEN** the provider logs `admitted=unreported` and leaves the prompt result unchanged
