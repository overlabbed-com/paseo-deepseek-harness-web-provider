# Design

## Context

The `## Automated maintenance` section of `README.md` links to `AGENTS.md`,
names the `test`, `mutation`, `openspec` and `factory-methodology` checks,
describes the `openhands-review` label and states the operator rollout
boundary. It does not tell a reader who authors factory pull requests or why a
factory review appears as a `COMMENT` review instead of an approval. The
durable `software-factory-maintenance` spec records the README section's
contents, so the documentation and the spec change together.

## Goals / Non-Goals

**Goals:**

- Tell a contributor how to verify a factory pull request author with
  `gh pr view <number> --json author`.
- Explain why the factory reviewer posts a `COMMENT` review plus verdict
  instead of approving the pull request, and that exact-head review statuses
  and CI remain the merge gate.
- Keep the existing `AGENTS.md` link, label description and operator rollout
  boundary in the section.

**Non-Goals:**

- No provider runtime code, plugin manifest, package, lockfile or CI workflow
  changes.
- No tooling or automation to verify pull request authors.
- No branch protection, required status check or factory script changes.
- No production rollout.

## Decisions

- Document the author check and shared-account review behavior in the existing
  `## Automated maintenance` section. One section keeps the guidance where
  readers already look for the factory workflow.
- Record the behavior as a new requirement in the
  `software-factory-maintenance` capability, with scenarios for the author
  check and the `COMMENT` review verdict. The delta spec carries a real
  `## Purpose` section so `openspec archive` produces a durable spec that
  passes strict validation.
- Archive the change in the same pull request because acceptance is the CI
  result and no production rollout is required.

## Verification

- `npm run test:openspec` exits 0 on the final tree, after archiving.
- `npm run typecheck` exits 0.
- `npm test` passes.
- The diff touches only `README.md` and paths under `openspec/`.
