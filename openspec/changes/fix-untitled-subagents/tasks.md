# Tasks

## 1. Provider display identity

- [ ] 1.1 Extend `SessionOptions.subagent` in `server/internal/session.ts` with the catalog task label and child name as separate raw values (for example `catalogLabel?: string` and `name?: string`). Type the child snapshot's `subagent` projection in `SnapshotProjections` with `mode`, `label` and `seq`. In `server/provider.ts`, pass raw `entry.label` and `entry.name` from `adoptSubagent`. Keep the collapsed `entry.label ?? entry.name` only for the parent timeline card.
- [ ] 1.2 Add a pure resolver for subagent display identity in `server/internal/session.ts` or a small sibling module. Use this order: catalog task label, child descriptor label, snapshot title, catalog child name, child identifier. Trim each value and reject blank values and `new agent`. Return a non-empty `description` and, when distinct and usable, a child-name `title`.
- [ ] 1.3 In the subagent branch of `Session.open` at `server/internal/session.ts:736-753`, emit `description` and optional `title` from the resolver. Do not forward only the DSH `title` projection. Keep ordinary session naming, `session/rename` and all DSH wire calls unchanged.
- [ ] 1.4 Update `test/fake-host.mjs` so the default spawned child snapshot carries a `subagent` projection identity with the catalog label while its `title` stays null. Add fixture modes for a titled child whose title differs from its catalog label, a child with missing catalog label but a descriptor label and child name, and a name-only child. Add an unlabeled `one-shot` child whose fallback is an opaque non-empty string identifier (for example a UUID-shaped string or a digits-only string literal), and assert `description` equals that string with `title` omitted. Keep non-string defensive checks in pure resolver tests, not in the fake host. Keep the default child shaped like real DSH 0.4.0-alpha.1.

## 2. Tests and controls

- [ ] 2.1 Extend the live-adoption subagent test in `server/provider.test.ts`. Assert `description: "Researcher"` and `title: "researcher"`. Label the no-`session/rename` and identity-before-`session.ready` assertions as invariant checks; name the description/title assertion as the before/after regression control.
- [ ] 2.2 Extend the parent-reopen test. Assert the re-adopted child keeps the same `description` and `title`.
- [ ] 2.3 Add a nested grandchild provider test. Assert the grandchild's own `description` and `title` and its parent linkage to the child.
- [ ] 2.4 Add provider-level fixture tests for the two wiring/precedence failures: (a) a non-null child auto or inherited title that differs from the catalog label still yields the catalog label as `description` and the child name as `title`; (b) a missing or blank catalog label with a present child name and a different child descriptor label yields the descriptor label as `description` and the child name as `title`. Also cover name-only, whitespace and `new agent` fallthrough, and child-identifier fallback.
- [ ] 2.5 Add focused unit tests for the resolver's full precedence and fallback matrix, including duplicate-name omission. Confirm the default child `description`/`title` assertion fails when the new emission is removed, and confirm the titled-child and missing-label fixtures fail under the rejected title-first or collapsed-label implementations.
- [ ] 2.6 Run `npm run typecheck` and `npm test`. Record both commands and their results in the change verification notes.

## 3. Review, rollout and live verification

- [ ] 3.1 Ask an independent adversarial reviewer to read the revised change, the implementation diff and the fake-host tests. Resolve the findings in the artifacts and diff before merge.
- [ ] 3.2 Deploy the changed provider to the Paseo-served plugin checkout. Reload the plugin or restart Paseo through its normal plugin lifecycle. Read the plugin log or loaded provider code back to prove the new code is active; do not trust the stale `served-commit.txt` marker alone.
- [ ] 3.3 Close the noca agent runtime and reopen it from persisted history, or restart the daemon so provider `session.open` re-emits the children. Derive the expected count and labels from the noca parent catalog at check time instead of hardcoding 18. Verify every current Paseo provider-subagent descriptor has a non-empty `description` equal to its catalog task label and `title` equal to its usable catalog child name when distinct. Verify the Subagents track shows zero `Loading...` rows.
- [ ] 3.4 Open a fresh multi-child DSH fan-out under the updated provider. Verify distinct task labels, child-name subtitles, and the same names after reopening the parent. Check the provider event or descriptor readback for a newly adopted child.
- [ ] 3.5 Run `openspec validate fix-untitled-subagents --strict`. Confirm the only unchecked tasks are live rollout checks, or check all tasks after rollout.
