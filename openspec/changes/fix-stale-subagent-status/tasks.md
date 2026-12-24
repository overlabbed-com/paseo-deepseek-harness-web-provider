# Tasks

## 1. Lifecycle status settlement

- [x] 1.1 Add snapshot `subagentTiming` and `turnBoundary` types in `server/internal/session.ts`, plus child lifecycle tracking fields.
- [x] 1.2 Refactor `acceptTurnEnd` outcome parsing and announce terminal state from snapshot timing and last turn end when a child is already settled.
- [x] 1.3 Settle a live `turn/end` for a subagent child even when `currentTurn` is null; deduplicate against live `subagentTiming` frames.
- [x] 1.4 Adopt snapshot `subagentTiming` through the same path used by live frames so the parent subagent card settles on reopen.

## 2. Tests

- [x] 2.1 Extend `test/fake-host.mjs` with child `subagent` identities, `subagentTiming` baselines, turn boundaries, and active, failed, nested, and titled child fixtures.
- [x] 2.2 Add provider assertions for live completion, parent reopen, mid-turn completion, failed child outcome, and nested grandchild status.
- [x] 2.3 Run `npm run typecheck` and `npm test`.

## 3. Verification

- [x] 3.1 Verify the isolated Paseo daemon with the real noca DSH session reports 38 completed and 2 canceled descriptors with real names.
- [ ] 3.2 Deploy to the main Paseo daemon using the normal plugin lifecycle when safe, or leave the handoff command if reload would interrupt this session.
