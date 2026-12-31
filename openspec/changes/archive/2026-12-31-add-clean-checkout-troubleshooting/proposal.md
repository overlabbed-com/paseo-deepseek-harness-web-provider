# Proposal

## Why

`npm run test:openspec` runs the pinned `@fission-ai/openspec` `2.4.2` CLI from `node_modules/.bin`. On a clean checkout before `npm ci`, the command fails with `openspec: not found` (or a shell `command not found`), and a contributor has to guess the recovery step. The README troubleshooting section does not explain the dependency on `npm ci` or point to the OpenSpec workflow.

## What Changes

- Add a troubleshooting entry to `README.md` stating that `npm run test:openspec` requires `npm ci` first, naming the pinned `@fission-ai/openspec` `2.4.2` dependency, showing the recovery command `npm ci && npm run test:openspec`, and pointing readers to `AGENTS.md` for the OpenSpec workflow.
- Add the `contributor-troubleshooting` capability delta with a Purpose section so the archived durable spec passes strict validation.

## Capabilities

### New Capabilities

- `contributor-troubleshooting`: the documented recovery guidance for running `npm run test:openspec` on a clean checkout.

### Modified Capabilities

None.

## Impact

- `README.md`: one troubleshooting entry.
- `openspec/changes/add-clean-checkout-troubleshooting/`: this change, archived with the durable `contributor-troubleshooting` spec.
- No provider runtime code, plugin manifest, packages, lockfile or CI changes. No production rollout is required.
