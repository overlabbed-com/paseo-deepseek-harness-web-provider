# Design

## Context

The provider's adopted surface baseline is DSH 0.4.1-alpha.1. The develop feed
for mac-arm64 offers 0.4.1-alpha.2 (`releaseDate` 2027-01-01T10:24:31.152Z).
The release archive is verified against the feed size and sha512 before its
`DeepSeek Harness.app/Contents/Resources/app.asar` is extracted for the surface
snapshot.

The resulting diff (`surface/report-0.4.1-alpha.2.md`) shows 54 packages, 337
methods, 469 parameters and 39 events, endpoints +2 / −0 / ~1, 0 reflection
gaps, 0 compatible seam changes and 1 breaking provider seam:

- `workspace/follow` adds `capabilities.sessionDelete` (boolean) and extends
  the `value` required list from 4 to 5 fields in both result variants.
- New endpoints are `workspace/deleteSession` and
  `workspaceFiles/writeBytes`.

## Goals / Non-Goals

**Goals:**

- Commit the 0.4.1-alpha.2 surface snapshot and diff report.
- Represent the new `workspace/follow` capability metadata in the frame
  contract while keeping compatibility with 0.4.1-alpha.1 hosts.
- Prove with regression tests that `capabilities.sessionDelete` true and false
  are accepted and `archivedSessionIds` is still parsed.
- Keep the seam inventory at 41 methods, 27 events and 29 references and update
  the dependent documentation.
- Record the Studio runtime activation and fresh-host verification as an
  operator task.

**Non-Goals:**

- Adding a provider consumer or production runtime behavior for
  `capabilities.sessionDelete`.
- Adopting `workspace/deleteSession` or `workspaceFiles/writeBytes`.
- Making `capabilities` a required field in `WORKSPACE_BASELINE_FRAME`.
- Archiving this OpenSpec change before the operator verification completes.
- Touching the Studio, activating a DSH runtime or reloading the plugin.

## Decisions

- **Keep `WORKSPACE_BASELINE_FRAME` loose.** The provider reads only
  `archivedSessionIds`; `capabilities` is modeled as an optional loose object
  so 0.4.1-alpha.1 baselines without it and 0.4.1-alpha.2 baselines with
  `sessionDelete` true or false both parse. No production runtime code changes.
- **Regenerate the seam inventory instead of editing it.** The provider call
  sites did not change, so `node tools/surface/provider-seams.mjs` must leave
  `provider-seams.json` at 41 methods, 27 events and 29 references. The new
  endpoints have no Paseo consumer and stay out of the inventory.
- **Document the gap instead of adopting it.** `docs/seams.md` names the new
  `workspace/follow` capability, the two unadopted endpoints and the unchanged
  counts. `server/provider.ts` keeps its gap comment current and README names
  DSH 0.4.1-alpha.2 as the tested version.
- **Leave the change active.** Activating DSH runtime 0.4.1-alpha.2 on the
  Studio and verifying the fresh host version and picker filtering is an
  operator step outside the factory boundary, recorded with a `Verify:` line in
  `tasks.md`.
