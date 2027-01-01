## ADDED Requirements

### Requirement: DSH 0.4.1-alpha.2 surface snapshot

The repository SHALL commit the 0.4.1-alpha.1 baseline and 0.4.1-alpha.2 target surface snapshots and reports. The 0.4.1-alpha.2 report SHALL show 54 packages, 337 methods, 469 parameters, 39 events, endpoints +2 / −0 / ~1, 1 breaking provider seam (`workspace/follow`), 0 reflection gaps and 0 compatible seam changes.

#### Scenario: 0.4.1-alpha.2 diff summary

- **WHEN** the differ compares the 0.4.1-alpha.1 and 0.4.1-alpha.2 snapshots against `provider-seams.json`
- **THEN** the report shows 54 packages, 337 methods, 469 parameters, 39 events, endpoints +2 / −0 / ~1, 1 breaking provider seam (`workspace/follow`), 0 reflection gaps and 0 compatible seam changes

### Requirement: workspace/follow baseline capabilities stay optional

The provider SHALL keep `WORKSPACE_BASELINE_FRAME` loose so `value.capabilities` is optional and accepts `sessionDelete` true or false while `archivedSessionIds` stays load-bearing. It SHALL NOT add production runtime behavior for `capabilities.sessionDelete`.

#### Scenario: Baseline capabilities are accepted without becoming required

- **WHEN** a `workspace/follow` baseline carries `value.capabilities.sessionDelete` true or false, or omits `capabilities`
- **THEN** `WORKSPACE_BASELINE_FRAME` accepts it and parses `value.archivedSessionIds` while `capabilities` remains optional

#### Scenario: A 0.4.1-alpha.1 baseline still parses

- **WHEN** a `workspace/follow` baseline has only `archivedSessionIds` and no `capabilities`
- **THEN** `WORKSPACE_BASELINE_FRAME` accepts it and parses `value.archivedSessionIds`

### Requirement: Unadopted 0.4.1-alpha.2 endpoints stay out of the inventory

The provider SHALL NOT adopt `workspace/deleteSession` or `workspaceFiles/writeBytes`, and SHALL keep `provider-seams.json` at 41 methods, 27 events and 29 references. The docs SHALL name DSH 0.4.1-alpha.2 as the tested baseline and latest snapshot paths.

#### Scenario: New unadopted endpoints stay out of the inventory

- **WHEN** the provider regenerates `provider-seams.json` for 0.4.1-alpha.2
- **THEN** it remains at 41 methods, 27 events and 29 references, and `workspace/deleteSession` and `workspaceFiles/writeBytes` are absent from the inventory and provider call sites

#### Scenario: Docs and README name the adopted release

- **WHEN** a reader opens `docs/seams.md` or `README.md`
- **THEN** the baseline names DSH 0.4.1-alpha.2 and the latest snapshot paths are `surface/surface-0.4.1-alpha.2.json` and `surface/report-0.4.1-alpha.2.md`
