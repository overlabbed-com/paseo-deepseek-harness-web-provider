# Spec Delta

## Purpose

Keeps the dsh-web provider correct when the DeepSeek Harness host adds, changes or removes wire endpoints, payload fields and Session events between DSH releases.

## ADDED Requirements

### Requirement: Pending inbox resumes when an existing Session opens

When the provider opens or adopts an existing ordinary DSH Session whose session state reports an idle Agent with a non-empty pending queue or pending input, the provider SHALL request `session/resumeQueue` once so the pending input is consumed in original order. It SHALL NOT call while a turn is active or the inbox is empty.

#### Scenario: Idle Session with pending input

- **WHEN** Paseo opens or adopts a Session, and `session/state` reports no active turn with a non-empty `queue` or `pendingInput`
- **THEN** the provider calls `session/resumeQueue` once for that Session

#### Scenario: Active or empty Session

- **WHEN** Paseo opens or adopts a Session whose turn is active or whose queue and pending input are empty
- **THEN** the provider does not call `session/resumeQueue`

#### Scenario: Older host without resumeQueue

- **WHEN** `session/resumeQueue` returns `gateway/method-unavailable`
- **THEN** the Session still opens normally and the missing endpoint is recorded without surfacing an error

### Requirement: Recorded preset labels fall back to agentPresets/label

When a Session records a preset id that is not present in the provider's filtered preset roster, the provider SHALL request `agentPresets/label` and use the returned name and description to describe that recorded preset. It SHALL NOT silently relabel the Session as the default preset.

#### Scenario: Recorded preset absent from roster

- **WHEN** a Session's recorded preset is missing from the filtered preset list and `agentPresets/label` returns `{id, name, description}`
- **THEN** the Session config exposes a mode with the recorded id and returned display name, and reports that recorded id as the current mode

#### Scenario: Label unavailable

- **WHEN** `agentPresets/label` returns `null` or `gateway/method-unavailable`
- **THEN** the provider uses the recorded preset id as the fallback label and still reports it as the current mode

### Requirement: Job rows preserve additive fields

The provider SHALL accept job rows containing the additive `attached` and `description` fields from `job/list` and `job/follow`. When a seeded job card has a non-empty `description`, the provider SHALL use it as the card heading; otherwise it SHALL use `label`.

#### Scenario: Job row with description

- **WHEN** a job row arrives with `description` set to a non-empty string
- **THEN** the seeded job card heading is that description

#### Scenario: Job row without description

- **WHEN** a job row arrives without `description` or with an empty description
- **THEN** the seeded job card heading falls back to `label` and the row is not dropped because `attached` is present

### Requirement: Schedule targets preserve workspaceId

The provider SHALL forward schedule request payloads unchanged, including a `target.create.workspaceId` field, and SHALL document that in DSH 0.4.0-alpha.1 `target.create.cwd` creates a Session belonging to no workspace.

#### Scenario: Schedule create with workspaceId

- **WHEN** a schedule-create request contains `target.create.workspaceId`
- **THEN** the provider sends that exact workspaceId to `schedule/create`

#### Scenario: Schedule create with cwd remains opaque

- **WHEN** a schedule-create request contains `target.create.cwd`
- **THEN** the provider forwards the cwd unchanged and does not claim workspace membership for the created Session

### Requirement: Changed workspace and fork seams remain compatible

The provider SHALL keep working against DSH 0.4.0-alpha.1 shapes: it SHALL read `archivedSessionIds` from the `workspace/follow` baseline even when the baseline also carries `environments`, ignore unknown workspace increment frames, and send `session/fork` without the removed `origin` parameter.

#### Scenario: Workspace baseline with environments

- **WHEN** the `workspace/follow` baseline includes `environments` alongside `archivedSessionIds`
- **THEN** the provider extracts the same archived session ids and ignores the extra field and any `environment` or `environmentRemoved` frames

#### Scenario: Session fork request

- **WHEN** the provider forks a DSH Session
- **THEN** the `session/fork` request contains `sessionId` and `atSeq` and does not contain `origin`

### Requirement: Unknown Session events do not break replay

The provider SHALL ignore Session event types it does not map, including the DSH 0.4.0-alpha.1 `environment/change` event, without failing replay or live follow processing.

#### Scenario: History contains environment/change

- **WHEN** a Session snapshot or event stream includes an `environment/change` event
- **THEN** the provider skips that event and continues projecting later events

### Requirement: Provider seam inventory matches the target DSH surface

The provider's declared DSH seam inventory SHALL match the routes it calls and the DSH 0.4.0-alpha.1 surface. It SHALL contain no route removed from that release and SHALL list newly adopted routes.

#### Scenario: Removed endpoints absent

- **WHEN** the seam inventory and provider call sites are checked against the 0.4.0-alpha.1 surface
- **THEN** no removed endpoint such as `session/page`, `execHostOption/state` or removed `forgePanel` worktree methods is present

#### Scenario: Adopted endpoints listed

- **WHEN** `agentPresets/label` and `session/resumeQueue` are adopted
- **THEN** both routes appear in the seam inventory with the source files that call them
