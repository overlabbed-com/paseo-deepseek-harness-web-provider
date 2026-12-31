# Proposal

## Why

This repository already uses OpenSpec for every functional change, and its CI
runs only `typecheck`, `test` and mutation checks. Nothing requires a factory
pull request to carry an OpenSpec change, and nothing checks the factory branch
name, the issue link or the review flow. An agent can open a factory pull
request that skips the spec workflow and CI still passes.

This change writes the repo-side contract for maintenance by the cluster's
OpenHands software factory. It adds the OpenSpec CLI and a validation script,
the guidance in `AGENTS.md`, two CI jobs that enforce the contract, and a
durable capability that records the maintenance rules. The cluster side of the
factory stays outside this repository; this change sets the rules it must
satisfy when it opens a pull request here.

## What Changes

- Add `@fission-ai/openspec` `2.4.2` as a dev dependency and an npm script
  `test:openspec` that runs `openspec validate --all --strict` with telemetry
  off.
- Add `AGENTS.md` with the repository purpose, commands, OpenSpec workflow,
  factory run rules and factory labels.
- Add `scripts/check_factory_methodology.py`, a Python 3 standard-library check
  that requires a factory pull request (`factory/issue-<number>`) to change an
  OpenSpec artifact and either keep an active change or update a durable spec,
  and to name the OpenSpec change in its body.
- Extend `.github/workflows/test.yml` with an `openspec` job that runs
  `npm run test:openspec` and a `factory-methodology` job that runs the
  methodology script with the pull request base, head, ref and body passed as
  environment variables.
- Add the durable `software-factory-maintenance` capability to this change.
- Add an `## Automated maintenance` section to `README.md` that points to
  `AGENTS.md` and states the operator boundary.
- No provider runtime behavior, wire route, plugin manifest or provider seam
  changes. No branch-protection change.

## Capabilities

### New Capabilities

- `software-factory-maintenance`: the repo-side maintenance contract for
  factory-managed pull requests, OpenSpec evidence, CI gates, exact-head review,
  the watchdog merge gate, the operator-only production rollout boundary and
  the archive rule.

### Modified Capabilities

None.

## Impact

- `package.json` and `package-lock.json`: add the OpenSpec CLI dependency and
  the `test:openspec` script.
- `AGENTS.md` and `README.md`: contributor and factory guidance.
- `scripts/check_factory_methodology.py`: new methodology check with a
  built-in `--self-test`.
- `.github/workflows/test.yml`: add the `openspec` and `factory-methodology`
  jobs; keep `test` and `mutation` unchanged.
- `openspec/changes/add-openhands-maintenance-factory/`: this change, including
  the new capability delta.
- Rollback is a source revert; no runtime artifact or production system is
  touched by this change.
