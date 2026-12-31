# Design

## Context

The README troubleshooting section lists runtime diagnostics for the provider. It does not cover the repository's own OpenSpec check. `package.json` defines `test:openspec` as `OPENSPEC_TELEMETRY=0 openspec validate --all --strict`, and `@fission-ai/openspec` is a pinned `2.4.2` devDependency. The `openspec` binary lives under `node_modules/.bin`, so a clean checkout before `npm ci` fails before validation starts.

## Goals / Non-Goals

**Goals:**

- Make the clean-checkout failure and its recovery step discoverable from the README troubleshooting section.
- Keep the OpenSpec change small and archive it with a durable capability whose Purpose is authored.

**Non-Goals:**

- No change to `AGENTS.md`, `package.json`, the lockfile, CI workflows or provider runtime code.
- No new provider behavior or production rollout.

## Decisions

- Document the failure, the pinned dependency, the recovery command and the `AGENTS.md` pointer in one README troubleshooting bullet. One entry keeps the fix small and matches the existing bullet list style.
- Record the guidance in a new `contributor-troubleshooting` capability. The delta spec carries a real `## Purpose` section so `openspec archive` produces a durable spec that passes strict validation.
- Archive the change in the same pull request because the acceptance is the CI result and no production rollout is required.

## Verification

- `npm run test:openspec` exits 0 on the final tree, after archiving.
- `npm run typecheck` exits 0.
- `npm test` passes 648 tests; 3 launcher tests fail in this container because their minimal test PATH excludes `/usr/local/bin`, where this container's `node` and `python3` live. CI provides those interpreters in the minimal PATH.
- The diff touches only `README.md` and paths under `openspec/`.
