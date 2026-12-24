# Design

## Context

Paseo's plugin provider initializes a provider-subagent descriptor at `session.opened` with status `running` (`packages/server/src/server/agent/plugin-provider.ts:1911-1936` in Paseo 0.22.3). It updates the descriptor only from child `session.turn` events (`plugin-provider.ts:2205-2231`). A child that emits no `session.turn` stays `running`.

DSH's child projections already carry the lifecycle facts:

- `subagentTiming` carries `settledMs`, an optional `active: {since, through}` while a turn is open, and `lastTurnCompleted` after a closed turn.
- `turnBoundary` carries `openTurnStartSeq` and `lastTurn`.
- The child session log's last `turn/end` carries the reason kind; `aborted` maps to `canceled` in this provider, `completed` to `completed`, and every other failure reason to `failed`.

Before this fix, `server/internal/session.ts` ignored `subagentTiming` and `turnBoundary` in the follow snapshot, emitted no `session.turn` for a re-adopted child, and returned early from `acceptTurnEnd` whenever `currentTurn` was null. Opening a child after its turn had already started meant no live `turn/start` was paired with its later `turn/end`, so status remained `running` forever. The same omission left the parent's `sub_agent` card running after reopen.

Live verification in the isolated Paseo daemon with the updated provider showed 40 noca descriptors: 38 `completed`, 2 `canceled`, zero null names or descriptions. Before the change the main daemon reported all 40 `running` with null title and description.

## Goals / Non-Goals

**Goals:**

- Emit a terminal child `session.turn` for children already settled in the snapshot.
- Settle children opened mid-turn when their live turn ends or their timing projection settles.
- Adopt snapshot timing for the parent subagent card.
- Deduplicate announcements and keep ordinary sessions unchanged.

**Non-Goals:**

- Changing Paseo's provider-subagent status UI or wire protocol.
- Changing DSH turn events or persisting provider state.
- Replacing the parent timeline card's existing completion semantics for failed or canceled children.

## Decisions

### 1. Announce terminal state from snapshot timing and last turn end

During child `adoptSnapshot`, read `subagentTiming` and closed `turnBoundary`. If timing is active, leave the child running. If timing is settled, derive `completed` from `lastTurnCompleted: true` and derive `failed`/`canceled` from the last `turn/end` reason in snapshot records when `lastTurnCompleted` is false. If the snapshot lacks timing but has a closed turn boundary, inspect the last `turn/end`; assume completed only when no reason was recorded.

Emit `session.turn` after `session.opened` so Paseo attaches the child before applying the terminal state. Track `subagentAnnouncedState` to avoid duplicate terminal events from both a live turn end and its timing projection. Synthetic turn ids are child presentation inputs only; Paseo's child handler keys on state, not turn id.

### 2. Settle missed live turns and timing frames

`acceptTurnEnd` parses the reason into the same state mapping used by normal turns. If `currentTurn` is null for a live subagent child, emit the terminal state directly and record it for later timing frames. If a live `subagentTiming` frame reports completion, settle from it as a fallback; for a non-completed live timing frame, use the known turn-end state and wait rather than guessing `failed` before the reason arrives.

### 3. Adopt snapshot timing for the parent card

`adoptSubagentTiming` is shared by the follow snapshot baseline and live projection frames. It deduplicates the rendered timing fields before calling `subagentSettled` on the parent, so a re-adopted completed child completes the parent card without duplicate updates.

### 4. Tests

Fake-host fixtures model a child that starts running (default), a child opened mid-turn that later completes, a failed child, and a reopened completed child. Provider tests assert the terminal event on live completion, on reopen, on mid-turn settlement, and on failure; they also assert the child opens with the correct description and title. Existing ordinary-session tests remain the negative control.

### 5. Reconnect snapshots supersede stale tracked turns

On reconnect, the follow snapshot is authoritative. If a tracked `currentTurn` is superseded by a settled snapshot or a different active turn, the provider finishes that stale turn through `finishTurn` before announcing the snapshot state. That closes its Paseo turn id and records its usage row, while the snapshot's newer status is announced last and wins. One `subagentOpenTurnId` tracks the started event Paseo holds open so synthetic snapshot/timing starts and their terminal events share an id; `finishTurn` deduplicates a terminal state already announced.

### 6. Review fixes

An independent adversarial code review found four issues in the first implementation, all fixed before commit:

- **Reconnect ordering:** a stale tracked turn could emit an older outcome after the snapshot's terminal state. Fixed by settling/discarding the stale turn before announcing the snapshot state; added a reconnect test.
- **Stale failure reason:** a timing-only `lastTurnCompleted: false` could reuse an earlier turn's outcome. Fixed by clearing the stored live outcome on every turn start/active state and only using it after a live `turn/end`; added a projection-before-event test.
- **Test realism/coverage:** active fixture no longer carries `lastTurnCompleted`, settles deterministically on an explicit finish trigger, and asserts no premature terminal event or parent-card completion. Added aborted→canceled and reconnect tests.
- **Turn-id pairing:** synthetic active starts now share the terminal event's turn id; added a test, and a follow-up review caught and fixed a lost usage row when superseded turns are settled through `finishTurn`.

## Verification and Definition of Done

1. `npm run typecheck` and `npm test` pass (528 tests passed, 35 skipped; 39 files passed, 13 skipped).
2. Provider tests cover completed, canceled, failed, active mid-turn, duplicate settlement, reopen, and nested child scenarios.
3. Live isolated Paseo verification reads back 40 noca descriptors: 38 `completed`, 2 `canceled`, 0 `running`, and 0 null names/descriptions.
4. Main Paseo rollout uses the same plugin lifecycle steps as the title fix; no DSH migration or provider persistence format changes.

## Risks / Trade-offs

- **Boolean timing lacks a failure reason**: a settled snapshot with `lastTurnCompleted: false` maps to `failed` when records contain no `turn/end` reason. When records are present, aborted maps to canceled and error maps to failed.
- **Timing frame without turn end**: a live non-completed timing frame with no observed reason waits for the turn end rather than guessing. If both events are lost, the next snapshot or reconnect resolves it.
- **Parent card on canceled/failed children**: existing parent card behavior completes only on `lastTurnCompleted: true`; this change does not alter that behavior beyond adopting snapshot timing.
- **No upstream protocol change**: Paseo's provider-subagent status update contract remains the existing `session.turn` event.

## Verification notes

- `npm run typecheck`: passed.
- `npm test`: 528 passed, 35 skipped (39 files passed, 13 skipped).
- Isolated real daemon at `127.0.0.1:6791` loaded provider code `9e522b6-dirty` from the worktree plugin and imported noca DSH session `session-f29666a1-c214-4aab-b19f-da6ef04e4242`. `listProviderSubagents` returned 40 rows: 38 completed, 2 canceled, 0 null title, 0 null description.
