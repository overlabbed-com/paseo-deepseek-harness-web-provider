# Proposal

## Why

DSH 0.4.1-alpha.2 is newer than the provider's adopted surface baseline
0.4.1-alpha.1. The provider follows the DSH develop channel, so prereleases are
in scope. The 0.4.1-alpha.2 surface diff keeps the same package, method, event
and provider seam counts but reports one structurally changed provider seam:
`workspace/follow` adds a required `capabilities.sessionDelete` boolean and
extends its required list in both result variants. Adopting the release keeps
the provider's surface baseline, frame contract, seam documentation and tests
truthful without adding a provider consumer.

## What Changes

- Extract and commit `surface/surface-0.4.1-alpha.2.json` and
  `surface/report-0.4.1-alpha.2.md` against the 0.4.1-alpha.1 baseline from the
  verified develop feed archive.
- Accept the 0.4.1-alpha.2 `workspace/follow` baseline shape in
  `WORKSPACE_BASELINE_FRAME` with `capabilities` optional and loose, while the
  provider keeps reading only `archivedSessionIds`.
- Add a `frames.test.ts` regression accepting baselines with
  `capabilities.sessionDelete` true and false and keeping `archivedSessionIds`
  load-bearing, plus a check that a 0.4.1-alpha.1 baseline without
  `capabilities` still parses.
- Regenerate `provider-seams.json` and confirm it stays at 41 methods, 27 events
  and 29 references. Do not adopt `workspace/deleteSession` or
  `workspaceFiles/writeBytes`.
- Update `docs/seams.md`, the `README.md` tested DSH version and the
  `server/provider.ts` gap comment to name DSH 0.4.1-alpha.2.
- Record the Studio runtime activation as an operator verification task in
  `tasks.md` and leave this OpenSpec change unarchived.

## Capabilities

### Modified Capabilities

- `provider-seam-compatibility`: the DSH surface baseline moves from
  0.4.1-alpha.1 to 0.4.1-alpha.2, records the `workspace/follow`
  `capabilities.sessionDelete` change and keeps the seam inventory counts
  unchanged.

## Impact

- `surface/surface-0.4.1-alpha.2.json`, `surface/report-0.4.1-alpha.2.md`
- `server/internal/frames.ts`, `server/internal/frames.test.ts`
- `server/provider.ts` (gap comment only), `docs/seams.md`, `README.md`
- No production runtime behavior change, no new provider consumer, no route
  added to `provider-seams.json`, and no Studio or DSH runtime activation by
  the factory. The OpenSpec change stays unarchived until the operator
  verification completes.
