# Spec Delta

## Purpose

Ensure every adopted DSH subagent child reports its true lifecycle status to Paseo, including children opened mid-turn or re-adopted from a settled snapshot, so finished work does not remain marked as running.

## ADDED Requirements

### Requirement: Settled snapshot children announce their terminal status

When the provider opens or re-adopts a subagent child whose follow snapshot carries settled `subagentTiming` or a closed `turnBoundary`, it SHALL emit a terminal child `session.turn` event after `session.opened` and before `session.ready`. A completed turn SHALL map to `completed`; a turn ended with `aborted` SHALL map to `canceled`; an error or other non-completed reason SHALL map to `failed`. The provider SHALL also adopt that snapshot timing for the parent's subagent card.

#### Scenario: Completed child re-adopted on parent reopen

- **WHEN** a parent Session is reopened and its snapshot re-adopts a child whose `subagentTiming.lastTurnCompleted` is `true`
- **THEN** the child emits `session.turn` with state `completed` after `session.opened`, and the parent's subagent card settles

#### Scenario: Canceled child from an aborted turn

- **WHEN** a settled child's last `turn/end` reason is `aborted` and its timing says the turn did not complete
- **THEN** the child emits `session.turn` with state `canceled`, not `running`

#### Scenario: Failed child turn

- **WHEN** a child's last turn ends with an error reason and its settled timing says the turn did not complete
- **THEN** the child emits `session.turn` with state `failed`, not `running`

### Requirement: Children opened mid-turn settle when the turn ends

When a child snapshot shows an active turn (`subagentTiming.active` or an open `turnBoundary`), the provider SHALL leave the child running and announce a terminal state when the live `turn/end` or settled `subagentTiming` projection arrives. A live `turn/end` SHALL settle the child even when the provider has no in-memory `currentTurn` for that turn.

#### Scenario: Child opened after its turn already started

- **WHEN** a child opens with an active turn and later receives a live `turn/end` with reason `completed`
- **THEN** the provider emits exactly one terminal child `session.turn` with state `completed`

#### Scenario: Live timing frame settles without a new turn start

- **WHEN** a child is running and its `subagentTiming` projection changes to settled with `lastTurnCompleted: true`
- **THEN** the provider emits one terminal child `session.turn` with state `completed`

#### Scenario: Duplicate turn end and timing frame

- **WHEN** both a live `turn/end` and a settled `subagentTiming` frame report the same outcome
- **THEN** the provider does not emit a second conflicting terminal state

#### Scenario: Reconnect snapshot supersedes a tracked turn

- **WHEN** a subagent has a started turn in memory, reconnects, and its newer snapshot shows a different latest outcome
- **THEN** the provider closes the stale turn id and records its usage before announcing the snapshot's outcome, and the snapshot outcome is the last state emitted

### Requirement: Lifecycle sync remains child-scoped

Lifecycle settlement SHALL apply only to mirrored subagent children. Ordinary top-level Sessions SHALL retain their existing turn event behavior, and the provider SHALL NOT issue `session/rename` or other new DSH requests to determine status.

#### Scenario: Ordinary Session turn ends

- **WHEN** a normal non-subagent Session receives a `turn/end`
- **THEN** its existing live turn handling is unchanged and no synthetic snapshot terminal event is introduced
