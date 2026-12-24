# Proposal

## Why

Paseo's provider-subagent descriptor starts a child as `running` when it receives `session.opened`, and updates that status only from the child's `session.turn` events. The provider replays historical `turn/start` events without sending `session.turn`, ignores a live `turn/end` when it has no in-memory `currentTurn`, and does not read the child's durable `subagentTiming` baseline on open. A child opened mid-turn or re-adopted from a completed snapshot therefore stays `running` in Paseo indefinitely.

Live evidence from the noca parent before this fix: Paseo `listProviderSubagents` returned 40 descriptors, all with `status: "running"`. The matching DSH child caches showed most turns completed and two canceled. The DSH projection carries the answer; Paseo never receives it.

## What Changes

- Announce the child's terminal lifecycle state immediately after `session.opened` when the follow snapshot already carries settled timing: completed, failed, or canceled.
- Keep a child opened with an active turn in `running`, then announce its terminal state when the live `turn/end` arrives, even when the provider has no in-memory `currentTurn`.
- Treat live `subagentTiming` projection frames as a fallback lifecycle transition and deduplicate state announcements so one turn emits one terminal event.
- Adopt the child's `subagentTiming` snapshot baseline for the parent's `sub_agent` tool-call card, so re-adopted completed children do not leave the parent card spinning either.
- Add fake-host fixtures and tests for completed reopen, active mid-turn, failed, and natural live completion; keep ordinary non-subagent Sessions unchanged.

## Capabilities

### New Capabilities

- `provider-subagent-lifecycle`: How the `dsh-web` provider maps a DSH child's durable turn timing and missed live turn endings onto Paseo `session.turn` lifecycle events.

### Modified Capabilities

None. No durable capability exists under `openspec/specs/` yet.

## Impact

- `server/internal/session.ts`: add snapshot turn timing and turn-boundary types, child lifecycle state tracking, snapshot timing adoption, missed `turn/end` handling, and live timing fallback.
- `test/fake-host.mjs`: model child `subagentTiming` baselines, turn boundaries, completed, active, and failed child outcomes.
- `server/provider.test.ts`: assert terminal events on live completion, reopen, active mid-turn, failed outcome, nested child.
- No DSH storage or wire-request changes. Rollback is a source revert; no migration is involved.
