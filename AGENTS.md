# Agent and contributor guide

This repository holds the DeepSeek Harness (`dsh`) provider for Paseo. The
plugin lets Paseo drive a local DSH web host and shows DSH sessions, modes,
permission presets and models on Paseo's provider surface. The provider
identifier is `dsh-web` and the plugin identifier is `dsh-web-provider`.

The cluster runs an OpenHands software factory on this repository. Factory
agents and human contributors follow the same OpenSpec workflow and the same
checks.

## What this repository is

A Paseo provider plugin written in Node.js and TypeScript, plus the OpenSpec
specification under `openspec/`, CI in `.github/workflows/test.yml` and helper
scripts under `scripts/`. Read `openspec/config.yaml`, the durable specs under
`openspec/specs/` and the most recent archived changes under
`openspec/changes/archive/` before you plan a change. The OpenSpec skill guides
live under `.agents/skills/`.

## Commands to run

Run these from the repository root:

```bash
npm ci                   # install dependencies from package-lock.json
npm run typecheck        # TypeScript checks
npm test                 # unit suite against the fake host
npm run test:openspec    # validate every OpenSpec change and durable spec
```

`npm run test:openspec` runs `openspec validate --all --strict`. It exits 0
only when every change and every durable spec passes strict validation. Run it
before you ask for review.

## OpenSpec workflow for factory work

1. Read `openspec/config.yaml`, the durable specs under `openspec/specs/`, and
   the recent archived changes under `openspec/changes/archive/`.
2. Write the change first, under `openspec/changes/<short-slug>/`:
   `proposal.md`, `design.md`, `specs/<capability>/spec.md` and `tasks.md`.
   For a new capability, include a real `## Purpose` section in its delta
   `spec.md`; `openspec archive` writes a placeholder Purpose otherwise, and
   `npm run test:openspec` fails until the durable spec replaces it.
3. Implement the change and mark each finished task `[x]` in `tasks.md`.
4. Run `npm run test:openspec` and the other checks the change touches.
5. Archive the change with `npx openspec archive <slug> --yes` when CI
   verification is the acceptance. Archive moves the change under
   `openspec/changes/archive/` and updates the durable spec under
   `openspec/specs/`.
6. Leave the change unarchived when it needs a production rollout step. Record
   that step under `tasks.md` with a `Verify:` line. A Paseo plugin reload or a
   DSH runtime update on the Studio is an operator step; the cluster factory
   cannot perform it.

A factory pull request that changes code without an OpenSpec change fails the
`factory-methodology` CI check. A pull request that changes only durable specs
without a change artifact fails that check too.

## Factory run rules

- Work only in this repository, on a branch named `factory/issue-<number>`.
- Open a ready pull request with `Closes #<number>` in the body. Name the
  OpenSpec change and the verification evidence in the body.
- Add the `openhands-review` label when the pull request is ready for review,
  and add it again after each fix.
- Never push to `main`, never force-push, and never print tokens such as
  `GH_TOKEN`.
- Never touch another repository, production credentials or the Studio host.
- Keep the change inside the issue scope. Do not weaken CI checks, skip tests
  or relax an OpenSpec requirement to pass a check.

## Factory labels

The factory uses these labels on issues and pull requests:

- `factory-triage` — a new issue that waits for triage.
- `ready-for-dev` — a triaged issue that is ready for a factory agent.
- `openhands-review` — a pull request that is ready for review, or a fix that
  waits for re-review.
- `priority:low`, `priority:medium`, `priority:high` — issue priority.

## Plain writing

Write short, direct sentences in active voice. Use one term for one thing. State
what changed, why it matters and how you verified it. Put commands and exact
identifiers in code spans.
