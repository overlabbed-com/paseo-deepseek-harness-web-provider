# Spec Delta

## Purpose

Ensure every DSH subagent child that the provider adopts into Paseo arrives with a stable, human-readable task description and, when available, a supporting child name, so the Subagents track never treats a known child as still loading and never lets an auto-generated title hide distinct task labels.

## ADDED Requirements

### Requirement: Adopted subagent carries a display identity at open

When the provider opens a Session that mirrors a DSH subagent child, its `session.opened` event SHALL include a non-empty, trimmed `description` that identifies the child by its task. It SHALL also include `title` with the DSH child name when that name is usable and differs from the description. The provider SHALL use Paseo's provider-subagent contract: `description` names the row and `title` is the supporting child name, not a duplicate of the task.

#### Scenario: DSH child has a catalog task label and child name

- **WHEN** a DSH child opens with catalog `label: "Adversarial risk review of NOCA plan"`, catalog `name: "risk-adversary"`, and a null DSH session title
- **THEN** the child's `session.opened` event carries `description: "Adversarial risk review of NOCA plan"` and `title: "risk-adversary"`

#### Scenario: Auto-generated child title differs from the task label

- **WHEN** the child snapshot has a non-empty session title such as `"You are a sub thread"` while the catalog has a distinct task label such as `"Clone Palo-MCP and collect metadata"`
- **THEN** `description` is the catalog task label and `title` is the catalog child name; the auto-generated title does not replace the task label

#### Scenario: Forked child inherits a parent title

- **WHEN** an adopted child inherits its parent's session title but has its own catalog task label
- **THEN** `description` is the child's catalog task label, not the inherited parent title

#### Scenario: DSH child has a label but no name

- **WHEN** the catalog entry or child descriptor supplies a task label but no `name`
- **THEN** the child's `session.opened` event carries that label as `description` and omits `title`

#### Scenario: Child name equals the primary description

- **WHEN** the resolved primary description and the DSH child name are equal after trimming
- **THEN** only `description` is emitted, with no duplicate `title`

### Requirement: Display identity falls back in a fixed order

The provider SHALL try these primary-description sources in order: parent catalog `label`, child `subagent.label`, child snapshot `title`, catalog `name`, then child session identifier. It SHALL use the first usable source. The DSH child name is optional and may be a caller-supplied name such as `risk-adversary` or an auto-generated name such as `agent-1`; the provider SHALL not assume it is a human role title.

#### Scenario: Catalog label is missing but child descriptor has a label

- **WHEN** the catalog entry has no usable label, but the child snapshot's `subagent.label` is non-empty
- **THEN** `description` uses the child descriptor label

#### Scenario: Both durable labels are unavailable but a snapshot title exists

- **WHEN** the catalog label and child descriptor label are absent or unusable, and the child snapshot has a usable `title`
- **THEN** `description` uses that snapshot title

#### Scenario: Only a child name is available

- **WHEN** no task label or snapshot title is usable and the catalog `name` is present
- **THEN** `description` uses the child name and `title` is omitted

#### Scenario: Whitespace around a label or name

- **WHEN** a DSH label or name has leading or trailing whitespace
- **THEN** the emitted description and title are trimmed

#### Scenario: Older host omits the child descriptor projection

- **WHEN** the child snapshot has no `subagent` projection, but the parent catalog entry has a usable label
- **THEN** `description` uses the catalog label and the missing projection does not block naming

### Requirement: Unusable labels never leave a known child loading

A source SHALL count as usable only when trimming leaves a non-empty string other than `new agent` in any letter case, which Paseo treats as unnamed. When no human-readable source is usable, the provider SHALL emit the child session identifier as `description` and omit `title`.

#### Scenario: All human-readable fields are absent or blank

- **WHEN** the catalog label, child descriptor label, snapshot title, and child name are absent, blank, or only the placeholder `new agent`
- **THEN** `description` is the child session identifier, so the child opens as a named row instead of an indefinite loading row

### Requirement: Reopened and nested subagents keep their identity

The provider SHALL apply the same resolution when children are re-adopted from a parent snapshot's `subagentCatalog` on reopen and when a child adopts its own grandchildren. Naming SHALL NOT depend on a live catalog event, a parent timeline card, or in-memory state surviving a reopen.

#### Scenario: Parent session reopened

- **WHEN** Paseo reopens a parent Session and `subagentCatalog` restores its children
- **THEN** every reopened child's `session.opened` carries the same task description and child name it would receive from live adoption

#### Scenario: Nested grandchild

- **WHEN** a child adopts a grandchild from its own catalog with its own task label and child name
- **THEN** the grandchild's `session.opened` carries the grandchild's own description and child name under the child as its parent

### Requirement: Naming is presentation-only and does not mutate DSH

Resolving and emitting the display identity SHALL NOT issue `session/rename`, SHALL NOT create or modify DSH session events, and SHALL NOT change the naming behavior of ordinary non-subagent Sessions. The provider SHALL NOT wait for a later title event to make a known child displayable.

#### Scenario: Child opens with DSH metadata

- **WHEN** the provider adopts a child and resolves its display identity
- **THEN** the child's open flow adds no `session/rename` request and emits its identity before `session.ready`

#### Scenario: Ordinary Session opens

- **WHEN** a normal top-level Session opens
- **THEN** its existing title handling and title projection behavior are unchanged
