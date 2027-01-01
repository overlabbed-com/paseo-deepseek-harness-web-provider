# Proposal

## Why

The `## Automated maintenance` section of `README.md` explains that the
OpenHands software factory opens pull requests and a watchdog merges them. It
does not tell a contributor how to verify the factory pull request author, or
why a factory review can appear as a comment instead of an approval.

## What Changes

- Update the `## Automated maintenance` section of `README.md` to name
  `tmt-homelab-factory[bot]` as the author of factory pull requests and show
  `gh pr view <number> --json author` as the way to verify the author.
- Explain that the reviewer and pull request author share the same bot
  account, so the reviewer posts a `COMMENT` review with its verdict instead of
  approving its own pull request, and that exact-head review statuses and CI
  remain the merge gate.
- Add a `software-factory-maintenance` capability delta recording the
  documented identity check and review verdict rule.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `software-factory-maintenance`: document the factory pull request author and
  the shared-account review verdict behavior.

## Impact

- `README.md`: the `## Automated maintenance` section.
- `openspec/changes/document-factory-pr-identity/`: this change, archived with
  the durable `software-factory-maintenance` spec update.
- No provider runtime code, plugin manifest, packages, lockfile or CI changes.
  No production rollout is required.
