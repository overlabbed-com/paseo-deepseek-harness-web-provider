# provider-seam-compatibility Specification

## Purpose

Defines the declared Paseo and DSH baseline, the surface snapshot and diff classification, and the seam inventory that keeps provider compatibility claims truthful.

## Requirements

### Requirement: Paseo 0.23.2 baseline and unchanged verbs

The provider SHALL declare Paseo `>= 0.23.2` in its plugin manifest, build against `@getpaseo/plugin` `^0.23.2`, report `0.23.2` as its inbound contract version, and keep the same 13 `ProviderInput` verbs and capability list. It SHALL NOT add a provider verb.

#### Scenario: Manifest and package declare the baseline

- **WHEN** the provider declares its Paseo baseline
- **THEN** the plugin manifest requires Paseo `>= 0.23.2`, `package.json` requires `@getpaseo/plugin` `^0.23.2`, and the inbound contract version is `0.23.2`

#### Scenario: ProviderInput still has 13 verbs

- **WHEN** the provider declares its inbound verbs
- **THEN** they match the 13 verbs in Paseo's `ProviderInput` union, keep `request.cancel`, and add no new verb

#### Scenario: Capability list is unchanged

- **WHEN** the provider advertises its capabilities
- **THEN** the list stays the same, and the provider does not advertise the new Paseo surroundings as capabilities

### Requirement: Surface snapshots and reports classify seam changes truthfully

The repository SHALL commit the 0.4.0-alpha.2 baseline and 0.4.1-alpha.1 target snapshots and reports. The differ SHALL treat description-only edits, optional result or parameter additions, and same-named endpoints moved to another package as compatible. It SHALL report an emptied result schema with an unchanged `result.typeSymbol` as a reflection gap. It SHALL treat removals, changed types or `required` list changes as breaking.

#### Scenario: 0.4.1 diff summary

- **WHEN** the differ compares the 0.4.0-alpha.2 and 0.4.1-alpha.1 snapshots against the provider seams
- **THEN** the report shows 54 packages, 335 methods, 464 parameters, 39 events, endpoints +3 / −3 / 11 changed, 0 breaking provider seams, 1 reflection gap and 5 seams with compatible changes

#### Scenario: Reflection gap is not breaking

- **WHEN** a seam's `result.jsonSchema` goes from non-empty to empty while `result.typeSymbol` stays unchanged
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

- **WHEN** the provider regenerates `provider-seams.json` against the 0.4.1 call sites
- **THEN** it lists the same 41 wire routes and the new event and reference entries

#### Scenario: Docs agree with the machine baseline

- **WHEN** the provider compares `docs/seams.md` counts with `provider-seams.json` and the 0.4.1 report
- **THEN** the route, event and reference figures match and the docs do not present a removed route as active

#### Scenario: Removed routes are absent

- **WHEN** the provider matches the inventory against the 0.4.1 surface
- **THEN** the inventory does not list `session/page`, the removed `execHostOption/*` methods or the removed `forgePanel` worktree methods as active calls

### Requirement: Removed session/search is replaced by session/searchStream

The 0.4.0-alpha.2 baseline report SHALL record the removal of `session/search` and the addition of `session/searchStream`. The provider SHALL use `session/searchStream` for a picker query and SHALL fall back to title-substring matching only when the host reports no search index or lacks the method. It SHALL also fall back when the stream fails, times out, or ends without a `done` frame.

#### Scenario: Baseline report records the removal

- **WHEN** a reader opens `surface/report-0.4.0-alpha.2.md`
- **THEN** the report lists `session/search` under removed endpoints and `session/searchStream` under added endpoints

#### Scenario: Streaming search returns the matches

- **WHEN** a picker query runs on a host with the search index available
- **THEN** the provider opens `session/searchStream`, collects the `matches` batches through the `done` frame, and maps visible session ids to their snippets

#### Scenario: Search failure still falls back

- **WHEN** the host reports `available: false`, lacks `session/searchStream`, or the stream fails or times out
- **THEN** the provider logs the degradation and filters listed rows by title substring

#### Scenario: The removed route is not called

- **WHEN** the seam scanner checks the provider's seam inventory and call sites
- **THEN** `session/search` stays absent and `session/searchStream` appears as the called route

### Requirement: Out-of-scope seams are not adopted

The provider SHALL NOT adopt workspace installation-directory flags, account notifications, office preview, live share, device hub, connectors, Paseo access/authentication hooks, lifecycle hooks, caller account/origin context or new client renderers. It SHALL NOT adopt any DSH route without a provider consumer. The seam inventory and docs SHALL name them as deliberately not adopted.

#### Scenario: Inventory excludes unconsumed DSH routes

- **WHEN** the provider's call sites and `provider-seams.json` declare its routes
- **THEN** the provider claims no `accountNotifications/*` route, workspace installation-directory flag or other unconsumed route

#### Scenario: Docs declare the exclusions

- **WHEN** a reader compares `docs/seams.md` and the change design
- **THEN** the docs list the non-adopted Paseo and DSH seams with the reason that this bridge has no consumer for them

#### Scenario: No upstream change

- **WHEN** a reviewer reads the change diff
- **THEN** no Paseo or DSH source file changes and the change adds no new Paseo or DSH plugin
