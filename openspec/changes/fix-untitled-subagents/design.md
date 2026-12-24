# Design

## Context

The failure sits in the handoff between DSH 0.4.0-alpha.1 and Paseo 0.22.3, inside the `dsh-web` provider. I checked the facts below against the installed runtimes and the live projection cache on 2026-12-24 UTC (2026-12-23 Pacific).

### How Paseo decides what a subagent row says

Paseo 0.22.3's plugin provider turns a provider child's `session.opened` event into a provider-subagent descriptor with `title: opened.title ?? null` and `description: opened.description ?? null` (`packages/server/src/server/agent/plugin-provider.ts:1911-1936` at tag `v0.22.3`). The Subagents track sets the row label to `description ?? title`; a row whose label resolves empty gets `titleState: "loading"`, which renders the literal text `Loading...` (`packages/app/src/subagents/track-presentation.ts:43-64,153-165`; `packages/app/src/subagents/track.tsx:257-259`). The track comments say `description` is the task that distinguishes siblings, while `title` is provider-defined supporting detail that Paseo's own comments call the subagent type (`packages/app/src/subagents/select.ts:30-45`). We use that supporting slot for the DSH child name. The subagent panel tab uses the same order: description, then title, then the word `Subagent` (`packages/app/src/panels/tab-labels.ts:40-44`).

The screenshot shows `18 working` and 18 rows all reading `Loading...`. That is what this code emits when every provider child descriptor arrives with neither a non-empty `description` nor a non-empty `title`.

### What DSH actually sends

DSH 0.4.0-alpha.1 gives subagents durable creation labels but does not reliably give them a distinct session title:

- The title service folds every `session/title` event into the `title` projection, regardless of source (`~/.dsh/dsh-runtimes/dsh-web-host/0.4.0-alpha.1/app/dsh/node_modules/@deepseek-ai/dsh-session-title/src/index.ts:296-308`). That projection is therefore not proof of a user-chosen child name.
- The title service only schedules automatic titles for human-user-origin messages (`source.kind === "user"`). Its default `first-prompt` provider also excludes a non-seeded Session with `origin: "subagent"`; the optional `all-prompts` provider bypasses that origin clause but still rejects non-user messages (`dsh-session-title/src/index.ts:555-570`). Subagent tasks arrive as agent-source messages (`dsh-subagent/src/manager.ts:423-433`).
- In practice, child caches contain auto-generated or inherited titles. A live scan of 15,336 projection-cache files found 1,410 child sessions with a `subagent` identity; 952 had a non-empty `title`, and 951 of those differed from the child's own descriptor label. Example: child `0167b194…` has descriptor label `"Clone Palo-MCP and collect metadata"` and title `"You are a sub thread"`. Sibling groups frequently share one byte-identical title: parent `session-ede899ff…` has three children all titled `"You are on a Team"` with three distinct task labels. Our scan found 115 such sibling-title groups covering 363 children when a catalog label was available.
- `subagent_fork` copies the parent event prefix, including `session/title` (`dsh-subagent-fork-in-process/src/index.ts:32`; `dsh-session/src/fork.ts:21-29`), and the title projection has no inherited-event guard. Forked children can therefore inherit a parent title that says nothing about their task. This is source-derived; the fork-title inheritance itself was not observed in a live subagent child cache during the review.
- The parent catalog stores a child task `label` and an optional unique child `name` (`dsh-subagent/src/projection-types.ts:9-43`; `dsh-subagent/src/catalog.ts:120-140`). The `label` is the initial delegation's short description and durable enumeration label (`dsh-subagent/src/descriptor.ts:55-67`). The `name` is the model-facing address segment, unique among the creator's children; when callers omit it, DSH assigns `agent-1`, `agent-2` and so on (`dsh-subagent/src/names.ts:1-25,74-101`). It can be role-like when explicitly supplied (noca uses `risk-adversary`), but it is not always a human role and is absent on one-shot v0/v1 entries.
- The child's own `subagent` projection carries the durable descriptor label. Its wire view is `{mode, label, seq}` or `null` (`dsh-subagent/src/projection-types.ts:69-95`; `dsh-subagent/src/projection.ts:119-189`).
- DSH's own client resolves a child's display name as `title ?? child.label ?? childId` (`dsh-api-session-controller/src/client/sessions/service.ts:680-699`). That ordering explains why DSH's own list works, but copying it into Paseo would let the auto/inherited title override the task label.

Live evidence from the parent Session behind Paseo agent `82fb748d-8999-42ff-bc34-45afa467a70d` (the noca session): its stored persistence maps to DSH Session `session-f29666a1-c214-4aab-b19f-da6ef04e4242`. Its projection cache at `~/.dsh/storages/session_projcache/sessions/session-f29666a1-c214-4aab-b19f-da6ef04e4242.json` had 18 `subagentCatalog` entries during the initial read and 20 during a later read; all entries had non-empty `label` and `name` (for example `label: "Adversarial risk review of NOCA plan"`, `name: "risk-adversary"`). Every one of those child cache files has `title.val = null` and a non-empty `subagent.identity.label`. The count is live and must be derived at verification time, not hardcoded.

A read-only `listProviderSubagents("82fb748d-8999-42ff-bc34-45afa467a70d", { includeArchived: true })` call through the installed `@getpaseo/client` 0.22.3 against the local daemon returned 18 `dsh-web` descriptors on the first probe and 20 on the second. All had `title: null` and `description: null`. This is the exact Paseo input that produces the `Loading...` rows, so the failure is proven at the consumer boundary, not only inferred from source.

### What the provider currently does

- `server/provider.ts:866-927` receives the catalog entry, collapses `label = entry.label ?? entry.name`, calls `noteSubagent` for the parent timeline card, and passes only that collapsed label into the child's `SessionOptions.subagent`. It does not pass the raw task label and child name separately.
- `server/internal/session.ts:736-753` emits the child's `session.opened` with `title` only when `snapshot.projections.values.title` is a non-empty string. It never emits `description`, never reads the child's `subagent` identity projection, and never reads the catalog label/name it already holds. `SessionOptions.subagent.label` is unused elsewhere in the file.
- The snapshot type in `server/internal/session.ts` omits `subagent` from its projection values. The parent snapshot recovery loop at `server/internal/session.ts:2211-2221` and live catalog event handler at `server/internal/session.ts:2834-2850` both pass the catalog identifier (ID), `mode`, `label` and `name` into `adoptSubagent`. Both paths already have the data.
- The tests missed this gap. The fake host (`test/fake-host.mjs:1031-1056`) gives the child a catalog entry but never asserts or supplies a child title or description. `server/provider.test.ts:1663-1739` checks parent linkage and timeline flow but not child display fields, and its fixture covers only one label-equals-name child.

### Hypotheses checked

| Hypothesis | Verdict | Evidence |
|---|---|---|
| DSH eventually assigns child titles and the provider loses a race | Rejected | All noca child caches have `title.val = null`; DSH title scheduling requires a user-source message, and subagent tasks are agent-source. |
| DSH child `title` is a good primary name when present | Rejected | 952 titled child caches; 951 differ from the child descriptor label. Many are auto-generated prompt snippets or shared sibling titles such as `"You are on a Team"` across three distinct tasks. Fork seeding can copy a parent title. |
| DSH has no child name data | Rejected | All noca parent catalog entries have `label` and `name`; every child also has `subagent.identity.label`. |
| Paseo discards fields the provider sends | Rejected as root cause | Paseo maps `opened.title`/`opened.description` into the descriptor and displays them; a live `listProviderSubagents` read shows both fields are already null for all noca descriptors before the UI sees them. |
| The running provider code differs from what was inspected | Rejected as rescue | The configured plugin checkout is commit `bdb6d4b` (`~/.paseo/config.json` and `git -C ~/.paseo/plugins/dsh-web-provider/c5d78d1b-5f1f-4ad0-bf70-f9fb3ec53a3c/checkout rev-parse HEAD`). The `served-commit.txt` marker still names `c30504a`; both commits have the same child-open gap. Paseo daemon and CLI report 0.22.3. |
| Provider drops durable DSH labels when opening children | Confirmed | `server/internal/session.ts:736-753` emits only optional snapshot title; catalog label/name and child identity are not consulted. |

Unverified until implementation and deployment: the rendered Paseo UI after the provider fix, and that a reopened parent re-adopts all children with correct names. Those are explicit DoD checks below.

## Goals / Non-Goals

**Goals:**

- Every adopted DSH subagent child has a non-empty display name at `session.opened`, so Paseo's Subagents track never shows an indefinite `Loading...` for a known child.
- Use DSH's durable task label as the primary name so sibling rows stay distinct even when titles are auto-generated or inherited, and use the DSH child name as supporting detail.
- Preserve names through parent reopen and nested grandchildren, without DSH writes or extra wire calls.
- Add tests that fail on the current code and protect the precedence, raw wiring, and fallback order.

**Non-Goals:**

- Changing Paseo's `Loading...` display rule or its provider contract.
- Changing DSH's title generation or adding titles to DSH subagent sessions.
- Propagating manual DSH child renames as a priority over the task label. The provider's wire snapshot exposes only a folded title string with no trustworthy source marker; Paseo also has no mid-session title update for provider subagents. A manual rename will not override a distinct task label in Paseo.
- Live rename propagation after a child has opened. Already-open children will not change until their parent is reopened or re-adopted under the updated provider.
- Backfilling or rewriting DSH storage.

## Decisions

### 1. Resolve one display identity at child open, with task labels before titles

Add a small pure resolver used only in the subagent branch of `Session.open`, after the follow snapshot returns and before `session.opened` is emitted. It receives the raw catalog fields (`label`, `name`), the child snapshot (`projections.values.title`, `projections.values.subagent`), and the child ID, and returns `{ description: string; title?: string }`.

Primary display name precedence (first usable value wins):

1. Parent catalog entry `label` (the durable task description passed at adoption).
2. Child snapshot `subagent.label` (the child's own descriptor identity; fallback for old or incomplete catalog entries).
3. Child snapshot `title` (only when neither durable task label is available).
4. Parent catalog entry `name` (the DSH child name, which may be `agent-1` when auto-assigned).
5. The child session ID.

`description` is always this primary string. `title` is the catalog `name` when it is usable and differs from the primary description; otherwise it is omitted.

A value is usable when it is a string with a non-empty result after `trim()` and is not the placeholder `new agent` in any letter case. Paseo's `resolveRowLabel` rejects blank values and `new agent`; mirroring that rule is what makes "non-empty" actually mean "Paseo stops showing Loading...". If every human source is rejected, the child ID is the final fallback, matching DSH's own `title ?? child.label ?? childId` final safety net.

Why task labels outrank snapshot titles: Paseo shows `description` as the row's primary name and `title` as its subtitle. DSH's `title` projection folds any `session/title` event, including auto-generated prompt snippets and fork-inherited parent titles; live data shows 951 of 952 titled children differ from their descriptor label and sibling fan-outs share identical titles. Preferring `title` would make those rows indistinguishable. Mapping DSH `label` to `description` and `name` to `title` makes a fan-out read as its distinct tasks with the DSH child name as supporting detail.

Alternatives rejected: issuing `session/rename` for each child adds a wire mutation and DSH state changes for a presentation problem. Preferring snapshot `title` over the task label satisfies the loading-state bug but fails the main fan-out case in live data. Using only the catalog `name` would make siblings with auto-generated names indistinguishable.

### 2. Carry raw task label and child name through separate options

Extend `SessionOptions.subagent` with `catalogLabel?: string` (or a consistently renamed raw label field) and `name?: string`. Remove the ambiguity of the existing `label` option if the rename is cleaner. Pass `entry.label` and `entry.name` as separate raw values from `adoptSubagent` in `server/provider.ts`. Do not pass the collapsed `const label = entry.label ?? entry.name` into these options. That variable belongs to the parent timeline card, and reusing it would make a missing catalog label fall back to the child name before the child descriptor's own label. Keep the collapsed value for `noteSubagent` only.

Add `subagent?: { mode?: string; label?: string; seq?: number } | null` to `SnapshotProjections` in `server/internal/session.ts` to type the child's wire projection.

The resolver runs in the child branch of `Session.open` at `server/internal/session.ts:736-753`. `adoptSnapshot` continues after emission and keeps its existing title handling for ordinary Sessions. No new fetch, retry, or wait is added: catalog entries already reach adoption on live events and snapshot recovery, and the child snapshot is already awaited before `session.opened`.

### 3. Keep naming presentation-only

No `session/rename`, no new RPC, and no change to non-subagent `session.opened` branches. The resolver does not mutate `this.title` or DSH events; it returns strings for the event only. Rollback is a source revert and avoids a new failure mode during session open.

### 4. Model real DSH shapes and protect the wiring, not only the pure matrix

Update `test/fake-host.mjs` so the default spawned child's follow snapshot includes a `subagent` projection identity with `{mode: "continuable", label, seq}` while its `title` stays `null`, as the real host does. Keep the default catalog entry `label: "Researcher"`, `name: "researcher"`.

Add assertions in `server/provider.test.ts`:

- Default live adoption: `childOpened.description` is `"Researcher"` and `childOpened.title` is `"researcher"`. This assertion is the before/after control; before the fix both fields are absent.
- Parent reopen: the re-adopted child keeps the same `description` and `title`.
- Nested grandchild: the grandchild carries its own `description`/`title` and child parent linkage.
- Titled child whose auto or inherited title differs from the catalog label: catalog label is `description`, child name is `title`. This protects against a resolver that blindly prefers snapshot `title`.
- Catalog label missing or blank, catalog name present, child descriptor label different: descriptor label is `description`, child name is `title`. This protects the raw-options wiring against the existing `entry.label ?? entry.name` collapse.
- Child name only: `description` is the name and `title` is omitted. Whitespace and `new agent` candidates fall through to the next usable source.
- Invariant checks, not regression controls: no child `session/rename` and identity before `session.ready`; both pass on current code and guard the presentation-only boundary.

Add focused pure resolver unit tests covering the same precedence and fallback matrix. Keep the provider-level fixture cases above because pure tests alone would not catch the coalesced-label wiring defect.

## Verification and Definition of Done

Observable checks for the implementation:

1. `npm run typecheck` and `npm test` pass with the new tests; the default child `description`/`title` assertion fails if the new emission is removed. The titled-child and raw-label fixtures fail under the two rejected precedence/wiring bugs.
2. Unit tests establish the full precedence/fallback matrix and reject blank/placeholder values, proving the guarantee does not depend on one fixture.
3. Deploy the changed provider to the Paseo-served plugin checkout. Reload the plugin or restart the Paseo daemon through its normal plugin lifecycle. Read back the plugin log or loaded provider code to prove the new code is active. Do not rely on `served-commit.txt` alone; that marker was already stale before this work.
4. Close the noca agent runtime and reopen it from persisted history (or restart the daemon so provider `session.open` re-emits children). Derive the expected child count and labels from the noca parent catalog at check time (20 during this review, not a fixed 18). Read back Paseo's `listProviderSubagents` descriptors and verify every current child has non-empty `description` equal to its catalog task label and `title` equal to its usable catalog name when distinct; then verify the Subagents track shows zero `Loading...` rows.
5. Open a fresh multi-child DSH fan-out under the updated provider and verify distinct task labels, supporting child-name subtitles, and the same names after reopening the parent. Check the live provider event or descriptor readback for a newly adopted child.
6. Rollback: revert the provider commit, redeploy/reload the plugin, and reopen the parent. Paseo subagent descriptors are presentation state only; no DSH data migration is needed.

## Risks / Trade-offs

- **Manual child rename hidden by task label**: a user-chosen DSH session title does not win over a distinct task label in Paseo. The provider cannot reliably distinguish a user title from an auto-generated or inherited one on the wire. This preserves distinct sibling labels, which is the primary goal. If DSH later exposes a trustworthy source marker in the snapshot, revisit the precedence.
- **Stale already-open rows**: Paseo provider subagents have no mid-session title update hook, so already-open children do not rename live. Reopening the parent under the updated provider fixes them from durable DSH data.
- **Auto-generated child names**: DSH `name` can be `agent-1`, `agent-2` when callers omit names, and it is absent on one-shot v0/v1 entries. The spec treats it as supporting detail, not a role guarantee; the task label carries the row.
- **Opaque last-resort label**: if every human-readable field is missing, the row shows the child session ID instead of `Loading...`. That is intentionally honest and matches DSH's final fallback; it is not the common path.
- **Paseo placeholder coupling**: rejecting `new agent` mirrors Paseo 0.22.3's `resolveRowLabel`. If Paseo changes that placeholder rule, the provider still emits a usable non-empty label; only this extra readiness guard would become unnecessary.
- **No upstream changes**: Paseo's Loading fallback and DSH's title policy are left as-is. The provider remains the place that translates DSH identity into Paseo's provider-subagent fields.

### Adjacent lifecycle-status defect (implemented in companion change)

During the live probe, Paseo `listProviderSubagents` reported all 20 noca descriptors with `status: "running"` while DSH child caches showed most completed turns (`lastTurnCompleted: true`). The provider's replay path ignored historical `turn/start` and only settled a live `currentTurn`, while Paseo's plugin provider updates a provider subagent's status from child `session.turn` events. This is implemented and verified in the companion change `fix-stale-subagent-status`; it does not change the title mapping above.

## Adversarial review record

### First pass — 2026-12-24 UTC (2026-12-23 Pacific)

An independent architecture adversary reviewed the draft read-only. Verdict: not ready for implementation as written. Findings and resolutions:

1. **Blocker — snapshot title cannot outrank the task label.** DSH `title` folds auto-generated, fallback, and fork-inherited titles. Live cache evidence: 952 titled children, 951 differ from descriptor label; many sibling groups share one title. Resolved by reordering primary precedence to catalog label, child descriptor label, snapshot title, catalog name, child ID; added titled-child and fork-title scenarios and a titled-child provider fixture.
2. **Concern — raw label wiring.** The draft described reusing `SessionOptions.subagent.label`, but `provider.ts` currently collapses `entry.label ?? entry.name`, which breaks the descriptor-label fallback. Resolved by requiring separate raw catalog label/name options and a provider-level fixture with missing catalog label plus distinct descriptor label.
3. **Concern — child `name` is not always a role.** DSH `name` is the model-facing sibling name, optional and auto-assigned `agent-N` when omitted. Resolved by renaming the concept to DSH child/sibling name throughout, noting its limits, and limiting role-like examples to explicitly named delegations such as noca.
4. **Concern — rollout and drifting count.** The draft hardcoded 18 children and treated merging as live. The catalog had 20 entries during review, and the updated provider must be deployed, loaded, and the parent reopened. Resolved by ordered deployment/reload readback checks and deriving the expected count/labels from the live catalog at verification time.
5. **Suggestion — fixtures.** Added provider/fake-host cases for auto-titled, inherited-title, missing-label, name-only, whitespace/placeholder, and grandchild shapes; separated invariant checks from the before/after control.

Post-revision verification: the revised spec was sent back to the same adversary for a second pass; see below.

### Second pass — 2026-12-24 UTC (2026-12-23 Pacific)

The same adversary re-read the revised change. Verdict: **ready for implementation**. All five first-pass findings were confirmed resolved, including title precedence, raw label/name wiring, child-name semantics, rollout/count checks, and fixture/control coverage. One fixture wording suggestion remained: the fallback fixture must use an opaque non-empty string child identifier (for example a UUID-shaped string or a digits-only string literal), not a numeric value, because DSH and Paseo session IDs are strings. That correction is applied in task 1.4 and the design's DoD checks. The adversary also confirmed the adjacent status observation is accurate and correctly kept outside this title change's spec requirements, tasks and DoD.

## Implementation verification

- `npm run typecheck`: passed.
- `npm test`: 528 passed, 35 skipped across 39 passing test files (13 skipped).
- Isolated live Paseo daemon on `127.0.0.1:6791` loaded the worktree provider (`provider code: 9e522b6-dirty`). Importing the real noca DSH session produced 40 provider-subagent descriptors: zero null `title`, zero null `description`, 38 `completed`, 2 `canceled`. The paired lifecycle change is `fix-stale-subagent-status`.
- The main daemon plugin checkout is not reloaded yet because doing so would terminate the DSH host serving this session; deployment is recorded as task 3.6.
