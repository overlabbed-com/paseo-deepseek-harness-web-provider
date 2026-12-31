# provider-permission-acknowledgement Specification

## Purpose

Defines how the dsh-web provider requires an explicit risk acknowledgement, through Paseo's native permission prompt, before applying a DSH permission preset that removes safeguards. The prompt does not hold Paseo's configure request open: the provider settles configure first, then applies the preset after Allow.

## Requirements

### Requirement: Risky permission presets raise one Paseo permission request and settle configure

The provider SHALL gate a live change to a permission preset marked `requiresConfirmation: true` by the host catalog, or named `auto` or `danger-full-access`, behind a Paseo permission request. The request SHALL be `kind: "mode"`, carry a unique `dsh-permission-ack-` id, offer allow and cancel actions, name the preset in `metadata.permissionPreset`, and precede any `permissionPresets/set` call. The provider SHALL settle configure without writing while the card is open.

#### Scenario: Host flags a preset

- **WHEN** the permission catalog marks `auto` with `requiresConfirmation: true` and Paseo configures the session to `auto`
- **THEN** the provider emits a `session.permission` request with `kind: "mode"` and allow/cancel actions, completes the configure request without sending `permissionPresets/set`, and reports the current preset until the answer

#### Scenario: Known risky built-in without the host flag

- **WHEN** the permission catalog omits `requiresConfirmation` for `danger-full-access` and Paseo configures the session to `danger-full-access`
- **THEN** the provider raises the permission request, settles the configure without writing, and reports the current preset until the answer

#### Scenario: Configure settles before the answer

- **WHEN** Paseo configures a gated preset and the user has not answered the card
- **THEN** the provider completes the configure request, reports the current preset in `session.config`, and sends no `permissionPresets/set`

#### Scenario: Ordinary preset

- **WHEN** Paseo configures a session to a preset that is neither flagged nor in the known risky set, such as `read-only`
- **THEN** the provider applies `permissionPresets/set` directly, completes the configure, and raises no permission request

### Requirement: Gated changes do not stack or prompt for a no-op

While one risk acknowledgement is pending for a session, a second gated permission change SHALL fail with a controlled error and SHALL NOT raise another request or write. Selecting a gated preset that is already the session's effective permission SHALL NOT raise a request or repeat the DSH write.

#### Scenario: Second gated change while a prompt is open

- **WHEN** a second configure request selects a gated preset while the first acknowledgement is unanswered
- **THEN** the second request fails with `PERMISSION_ACKNOWLEDGEMENT_PENDING`, only one permission request exists, and no write occurs

#### Scenario: Gated preset already in effect

- **WHEN** Paseo configures the gated preset that the session already runs
- **THEN** the provider raises no permission request, calls no `permissionPresets/set`, and completes the configure

### Requirement: Allow applies only after a fresh catalog check

After Allow, the provider SHALL re-read `permissionPresets/catalog` and call `permissionPresets/set` only if the preset is still offered. An allowed preset SHALL apply after the configure has settled and publish the new config with `session.config`. If the host withdrew the preset, no write SHALL occur and a warning `session.notice` SHALL say the preset was not applied.

#### Scenario: Allowed preset is still offered

- **WHEN** the user allows the permission request for a preset the catalog still offers
- **THEN** the provider calls `permissionPresets/set` once, publishes `session.config` reporting the preset, and resolves the permission request

#### Scenario: Preset withdrawn before Allow

- **WHEN** the catalog no longer offers the preset when the user allows the request
- **THEN** no `permissionPresets/set` is sent, the current preset stays, and a warning `session.notice` says the preset was not applied

### Requirement: Declined, cleared or closed acknowledgement applies nothing

When the acknowledgement is denied, cancelled, cleared, interrupted, or dropped by a failed or canceled turn or session close, the provider SHALL resolve the request and leave the preset unchanged without calling `permissionPresets/set`. A late Allow SHALL NOT apply. A clear prompt arriving before a queued configure raises its card SHALL fail that configure declined, with no card or write.

#### Scenario: User declines the prompt

- **WHEN** the user denies or cancels the permission request
- **THEN** the request resolves, no `permissionPresets/set` is sent, and the current preset is unchanged

#### Scenario: Steering prompt clears pending permissions

- **WHEN** a prompt carrying `clearPendingPermissions: true` arrives while an acknowledgement is pending
- **THEN** the provider resolves the permission request, no write occurs, and a later allow cannot apply the preset

#### Scenario: Steering prompt clears before the card is raised

- **WHEN** a prompt carrying `clearPendingPermissions: true` arrives while a gated configure is queued before it raises its permission card
- **THEN** the configure fails declined without raising a permission request, and no write occurs

#### Scenario: Paseo interrupts or a turn fails while the prompt is pending

- **WHEN** Paseo interrupts the session or a turn ends failed or canceled while an acknowledgement is pending
- **THEN** the provider resolves the pending request, no write occurs, and a later allow cannot apply the preset

#### Scenario: Session closes with a pending request

- **WHEN** the session closes or its host fails while an acknowledgement is pending
- **THEN** the pending request is resolved, no write occurs, and a later allow cannot apply the preset

### Requirement: Stored gated options are skipped with a warning notice

On opening a session, a stored create-time permission preset that requires acknowledgement SHALL NOT be applied and SHALL NOT raise a permission request. The provider SHALL instead emit a warning `session.notice` stating that the stored permission preset was not applied and that the user can select it in Paseo to confirm it; the host snapshot's current preset SHALL stand. An ordinary stored preset SHALL still apply.

#### Scenario: Stored gated preset on open

- **WHEN** an open request carries `auto` or `danger-full-access` in its stored options
- **THEN** no permission request is raised, no `permissionPresets/set` is sent, a warning notice explains the skip, and the current preset is unchanged

#### Scenario: Stored ordinary preset on open

- **WHEN** an open request carries an ungated preset such as `read-only`
- **THEN** the provider applies it normally and emits no warning notice

### Requirement: Warning copy ports DSH 0.4.1 and covers other flagged presets

For `auto` and `danger-full-access`, the permission request SHALL carry the static English warning copy ported from DSH 0.4.1 (title, risk and cost description, allow and cancel labels), using DSH's current-session wording where it exists. Any other host-flagged preset SHALL use its host name and description plus a generic sandbox-and-approval risk sentence, falling back to the preset id when the name is blank. The copy SHALL be plain text with no Markdown links or HTML.

#### Scenario: Auto warning

- **WHEN** the provider builds the request for `auto`
- **THEN** the title is `Enable Auto permission (experimental)?`, the description carries the model-review, no-confirmation, not-foolproof and token-cost warnings plus a note that Auto settings remain in DSH, and the allow label names Auto with Cancel as the deny label

#### Scenario: Full access warning

- **WHEN** the provider builds the request for `danger-full-access`
- **THEN** the title is `Enable Full access?`, the description is DSH's current-session wording that with Full access enabled all model commands run without confirmation, and the labels name Full access and Cancel

#### Scenario: Other flagged preset

- **WHEN** the host flags a preset such as `Team Lead` with a description, or flags a preset with no description or blank name
- **THEN** the title names the preset (or its id), the host description is kept when present, and the generic sandbox-and-approval risk sentence is included

#### Scenario: Plain-text copy

- **WHEN** the provider builds a request for any gated preset
- **THEN** the title and description contain no Markdown links, HTML tags or URLs
