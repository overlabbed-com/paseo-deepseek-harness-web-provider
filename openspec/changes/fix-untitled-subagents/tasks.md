# Tasks

## 1. Provider display identity

- [x] 1.1 Extend `SessionOptions.subagent` in `server/internal/session.ts` with the catalog task label and child name as separate raw values (`catalogLabel?: string`, `name?: string`). Type the child snapshot's `subagent` projection in `SnapshotProjections` with `mode`, `label` and `seq`. In `server/provider.ts`, pass raw `entry.label` and `entry.name` from `adoptSubagent`. Keep the collapsed `entry.label ?? entry.name` only for the parent timeline card.
- [x] 1.2 Add a pure resolver, `resolveSubagentDisplayIdentity`, in `server/internal/session.ts`. Use this order: catalog task label, child descriptor label, snapshot title, catalog child name, child identifier. Trim each value and reject blank values and `new agent`. Return a non-empty `description` and, when distinct and usable, a child-name `title`.
- [x] 1.3 In the subagent branch of `Session.open`, emit `description` and optional `title` from the resolver instead of forwarding only the DSH `title` projection. Keep ordinary session naming, `session/rename` and all DSH wire calls unchanged.
- [x] 1.4 Update `test/fake-host.mjs` with realistic default child identity and fixture modes for a titled child, a missing-label child with descriptor label and name, a name-only child, an unlabeled one-shot child with an opaque UUID-shaped identifier, a mid-turn active child, a failed child, and a nested grandchild.

## 2. Tests and controls

- [x] 2.1 Extend the live-adoption subagent test in `server/provider.test.ts`. Assert `description: "Researcher"` and `title: "researcher"`. Label the no-`session/rename` and identity-before-`session.ready` assertions as invariant checks; make the description/title assertion the before/after regression control.
- [x] 2.2 Extend the parent-reopen test. Assert the re-adopted child keeps the same `description`, `title`, and terminal status.
- [x] 2.3 Add a nested grandchild provider test. Assert the grandchild's own `description`, `title`, parent linkage, and completion.
- [x] 2.4 Add provider-level fixture tests for the two wiring/precedence failures: titled-child precedence over auto titles, and missing catalog label plus descriptor label plus child name. Also cover name-only and child-identifier fallback.
- [x] 2.5 Add focused unit tests for the resolver's full precedence and fallback matrix, including duplicate-name omission in `server/internal/subagent-display.test.ts`.
- [x] 2.6 Run `npm run typecheck` and `npm test`. Record both commands and their results in the change verification notes.

## 3. Review, rollout and live verification

- [x] 3.1 Independent architecture adversary reviewed the spec in two passes and declared it ready; an independent code reviewer was engaged on the implementation diff.
- [x] 3.2 Load the updated provider in a real isolated Paseo daemon on `127.0.0.1:6791` using the worktree directory as the plugin. Read the plugin log back: `[dsh-web] provider code: 9e522b6-dirty`. The main daemon's `served-commit.txt` remains stale and is not trusted.
- [x] 3.3 Import the real noca DSH session into the isolated daemon and read `listProviderSubagents` back. All 40 current children have non-empty descriptions and titles; 38 are completed and 2 canceled. See `fix-stale-subagent-status` for lifecycle verification details.
- [x] 3.4 Exercise fresh multi-child and nested adoption through the real provider tests and fake-host fixtures; assert distinct task labels, child-name subtitles, nested identity, and reopen retention.
- [x] 3.5 Run `openspec validate fix-untitled-subagents --strict` and `openspec validate fix-stale-subagent-status --strict`; both pass.
- [ ] 3.6 Deploy the commit to the main Paseo daemon's managed plugin checkout and reload it at a safe point, so the currently open daemon process serves the new revision. Reloading now would terminate the DSH host running this session.

## Verification notes

- `npm run typecheck`: passed.
- `npm test`: 528 passed, 35 skipped; 39 test files passed, 13 skipped.
- Isolated live Paseo daemon (`/tmp/paseo-verify-home`, `127.0.0.1:6791`): plugin loaded from this worktree; imported DSH session `session-f29666a1-c214-4aab-b19f-da6ef04e4242` via durable handle; `listProviderSubagents` returned 40 descriptors with 0 null titles, 0 null descriptions, 38 completed, 2 canceled.
