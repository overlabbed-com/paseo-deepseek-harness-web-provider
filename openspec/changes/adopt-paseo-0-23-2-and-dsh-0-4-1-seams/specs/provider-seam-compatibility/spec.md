# Spec Delta

## Purpose

Defines the declared Paseo and DSH baseline, the surface snapshot and diff classification, and the seam inventory that keeps provider compatibility claims truthful.

## ADDED Requirements

### Requirement: Paseo 0.23.2 baseline and unchanged verbs

The provider SHALL declare Paseo `>= 0.23.2` in its plugin manifest, build against `@getpaseo/plugin` `^0.23.2`, report `0.23.2` as its inbound contract version, and keep the same 13 `ProviderInput` verbs and capability list. It SHALL NOT add a provider verb.

#### Scenario: Manifest and package declare the baseline

- **WHEN** the plugin manifest, package manifest and inbound contract version are inspected
- **THEN** they require Paseo `>= 0.23.2`, `@getpaseo/plugin` `^0.23.2` and contract version `0.23.2`

#### Scenario: ProviderInput still has 13 verbs

- **WHEN** Paseo's `ProviderInput` union and the provider's inbound verb declaration are compared
- **THEN** both name the same 13 verbs, including `request.cancel`, and no new verb is added

#### Scenario: Capability list is unchanged

- **WHEN** the provider's advertised capability list is compared with the previous contract
- **THEN** it is unchanged, and the new Paseo surroundings are not advertised as provider capabilities

### Requirement: Surface snapshots and reports classify seam changes truthfully

The repository SHALL commit the 0.4.0-alpha.2 baseline and 0.4.1-alpha.1 target snapshots and reports. The differ SHALL treat description-only edits, optional result or parameter additions, and same-named endpoints moved to another package as compatible; an emptied result schema with an unchanged `result.typeSymbol` as a reflection gap; and removals, changed types or `required` list changes as breaking.

#### Scenario: 0.4.1 diff summary

- **WHEN** the 0.4.0-alpha.2 and 0.4.1-alpha.1 snapshots are diffed against the provider seams
- **THEN** the report shows 54 packages, 335 methods, 464 parameters, 39 events, endpoints +3 / −3 / 11 changed, 0 breaking provider seams, 1 reflection gap and 5 seams with compatible changes

#### Scenario: Reflection gap is not breaking

- **WHEN** a seam's `result.jsonSchema` goes from non-empty to empty while `result.typeSymbol` is unchanged
- **THEN** the differ reports a reflection gap and does not count the seam as breaking

#### Scenario: Optional addition is compatible

- **WHEN** a seam adds an optional result or parameter property that its enclosing `required` list does not name
- **THEN** the differ classifies the addition as compatible

#### Scenario: Description-only edit is compatible

- **WHEN** only a seam's description prose changes
- **THEN** the differ classifies the change as compatible

#### Scenario: Structural change stays breaking

- **WHEN** a seam removes a property, changes a parameter or result type, or changes a `required` list
- **THEN** the differ classifies the seam as breaking

#### Scenario: Moved endpoint is compared by name

- **WHEN** a same-named endpoint moves to another package
- **THEN** the differ compares the old and new shapes and treats an identical shape as a move rather than a break

### Requirement: Seam inventory covers hyphenated events and matches call sites

The seam scanner SHALL accept a hyphen in the first path segment so events and references such as `agent-preset/selected` and `user-questions/request` appear in `provider-seams.json`. The committed inventory SHALL contain only routes the provider calls, record no removed DSH route as active, and keep `docs/seams.md` counts consistent with the machine baseline.

#### Scenario: Hyphenated event is inventoried

- **WHEN** the provider consumes `agent-preset/selected` or `user-questions/request`
- **THEN** both appear in `provider-seams.json` with their calling source file

#### Scenario: Wire route count stays unchanged

- **WHEN** `provider-seams.json` is regenerated against the 0.4.1 call sites
- **THEN** it lists the same 41 wire routes and the new event and reference entries

#### Scenario: Docs agree with the machine baseline

- **WHEN** `docs/seams.md` counts are compared with `provider-seams.json` and the 0.4.1 report
- **THEN** the route, event and reference figures match and no removed route is presented as active

#### Scenario: Removed routes are absent

- **WHEN** the inventory is checked against the 0.4.1 surface
- **THEN** `session/page`, the removed `execHostOption/*` methods and the removed `forgePanel` worktree methods are not listed as active calls

### Requirement: Removed session/search is replaced by session/searchStream

The 0.4.0-alpha.2 baseline report SHALL record the removal of `session/search` and the addition of `session/searchStream`. The provider SHALL use `session/searchStream` for a picker query and SHALL fall back to title-substring matching only when the host reports no search index, lacks the method, or the stream fails, times out, or ends without a `done` frame.

#### Scenario: Baseline report records the removal

- **WHEN** `surface/report-0.4.0-alpha.2.md` is read
- **THEN** `session/search` is listed under removed endpoints and `session/searchStream` under added endpoints

#### Scenario: Streaming search returns the matches

- **WHEN** a picker query runs on a host with the search index available
- **THEN** the provider opens `session/searchStream`, collects the `matches` batches through the `done` frame, and maps visible session ids to their snippets

#### Scenario: Search failure still falls back

- **WHEN** the host reports `available: false`, lacks `session/searchStream`, or the stream fails or times out
- **THEN** the provider logs the degradation and filters listed rows by title substring

#### Scenario: The removed route is not called

- **WHEN** the provider's seam inventory and call sites are checked
- **THEN** `session/search` is absent and `session/searchStream` is present as the called route

### Requirement: Out-of-scope seams are not adopted

The provider SHALL NOT adopt workspace installation-directory flags, account notifications, office preview, live share, device hub, connectors, Paseo access/authentication hooks, lifecycle hooks, caller account/origin context, new client renderers, or any DSH route without a provider consumer. The seam inventory and docs SHALL name them as deliberately not adopted.

#### Scenario: Inventory excludes unconsumed DSH routes

- **WHEN** the provider's call sites and `provider-seams.json` are inspected
- **THEN** no `accountNotifications/*` route, workspace installation-directory flag or other unconsumed route is claimed

#### Scenario: Docs declare the exclusions

- **WHEN** `docs/seams.md` and the change design are read
- **THEN** the non-adopted Paseo and DSH seams are listed with the reason that this bridge has no consumer for them

#### Scenario: No upstream change

- **WHEN** the change diff is reviewed
- **THEN** no Paseo or DSH source file is modified and no new Paseo or DSH plugin is added
