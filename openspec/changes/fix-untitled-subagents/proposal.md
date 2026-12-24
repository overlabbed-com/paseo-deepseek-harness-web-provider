# Proposal

## Why

Every DSH subagent in Paseo's Subagents track appears as `Loading...` instead of its task name. The screenshot that prompted this work shows the track pill `18 working` with 18 rows all reading `Loading...`. Paseo has no missing data from DSH: the parent session carries labeled child entries, and each child carries its own durable creation label. The provider drops both when it announces the child to Paseo, and normal DSH subagent sessions have no reliable display title to fall back on. Even when a title is present, live caches show it is often an auto-generated prompt snippet or an inherited parent title shared by several siblings.

This is a complete display failure for DSH subagent fan-outs, not a cosmetic edge case. Paseo identifies each row by its task description and uses the DSH child name as supporting detail. Without those fields, users cannot tell the children apart or pick one to inspect.

## What Changes

- Derive each adopted DSH subagent child's display identity when it opens, using the durable task label first: the parent catalog's `label`, then the child's own descriptor `label`, then a snapshot session title, then the catalog child name, and finally the child ID.
- Emit that identity on the child's `session.opened` event in the fields Paseo displays: the primary task label goes in `description`, and the DSH child name goes in `title` when it is usable and differs from the primary label.
- Carry the catalog task label and child name as separate raw fields into the child Session so a missing task label can fall back to the child descriptor or snapshot title before using the child name.
- Preserve the same naming on parent reopen and for nested grandchildren.
- Extend the provider tests and fake DSH host so they model real DSH shapes: a null-title child, a catalog task label and child name, a child `subagent` descriptor projection, and titled children whose title must not override a distinct task label.
- Leave Paseo and DSH source unchanged. This is a provider-side mapping fix.

## Capabilities

### New Capabilities

- `provider-subagent-identity`: How the `dsh-web` provider names an adopted DSH subagent child in the `session.opened` event, across live adoption, parent reopen, nested children, titled children, and incomplete DSH metadata.

### Modified Capabilities

None. No durable capability exists under `openspec/specs/` yet.

## Impact

- `server/provider.ts`: pass the catalog task label and child name as separate raw fields when creating a child Session; keep the existing collapsed label for the parent timeline card only.
- `server/internal/session.ts`: extend the snapshot projection and subagent options types, add the display-identity resolver, and emit `description` and optional `title` on child `session.opened`.
- `test/fake-host.mjs`: make the subagent fixtures carry the real DSH child descriptor projection, no synthetic child title on the common path, and variants for titled, unnamed, and unlabeled children.
- `server/provider.test.ts` and focused unit tests: cover the field mapping, fallback order, raw wiring, titled-child precedence, reopen, nested children, and the no-rename contract.
- No DSH storage, profile, Paseo configuration, or wire request changes. Rollback is a source revert; no data migration is involved.
