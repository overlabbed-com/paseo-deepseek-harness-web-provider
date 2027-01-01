# software-factory-maintenance Specification

## Purpose

Defines the repository-side contract for pull requests from the cluster's OpenHands software factory: branch and label rules, OpenSpec evidence and CI gates, exact-head review and the merge gate, the operator boundary and the archive rule.

## Requirements

### Requirement: Factory pull requests use a factory branch and link the issue

A factory-managed pull request SHALL come from a branch named `factory/issue-<number>`, open ready for review, and name its issue with `Closes #<number>` in the body. The body SHALL name the OpenSpec change and the verification evidence. The factory SHALL NOT push directly to `main`, force-push a branch, or touch another repository, production credentials or the Studio host.

#### Scenario: Factory branch and issue link

- **WHEN** a factory agent opens a pull request for issue 42
- **THEN** the branch is `factory/issue-42`, the pull request is ready for review, and the body contains `Closes #42` plus the OpenSpec change name and verification evidence

#### Scenario: Body names the OpenSpec change

- **WHEN** a factory pull request body omits `OpenSpec` and the change slug
- **THEN** `factory-methodology` exits 1 and asks for the OpenSpec change name in the body

#### Scenario: Direct main push is forbidden

- **WHEN** a factory agent considers pushing to `main` or force-pushing a branch
- **THEN** the factory rule forbids the push and the work stays on `factory/issue-<number>` to land through a ready pull request

#### Scenario: Another repository and production stay untouched

- **WHEN** a factory run works issue 42
- **THEN** it changes files only in this repository and reads no production credentials

### Requirement: Factory pull requests carry the factory labels

The factory SHALL track work with `factory-triage`, `ready-for-dev`, `openhands-review` and one priority label from `priority:low`, `priority:medium` or `priority:high`. A new issue SHALL carry `factory-triage`, a triaged issue ready for an agent SHALL carry `ready-for-dev`, and a pull request ready for review, or a fix after review, SHALL carry `openhands-review`.

#### Scenario: Issue moves from triage to development

- **WHEN** triage finishes for an issue
- **THEN** the issue carries `ready-for-dev` and one priority label from `priority:low`, `priority:medium` or `priority:high`

#### Scenario: Review label is applied and re-applied

- **WHEN** a factory pull request opens ready for review
- **THEN** it carries `openhands-review`, and after a fix pushes a new head the agent adds `openhands-review` again

#### Scenario: Agent guide names the labels

- **WHEN** a reader opens `AGENTS.md`
- **THEN** it lists `factory-triage`, `ready-for-dev`, `openhands-review` and the three priority labels

### Requirement: Factory pull requests require an OpenSpec change and the new CI gates

Every factory pull request SHALL change at least one path under `openspec/` and pass the `openspec` and `factory-methodology` jobs. The `openspec` job SHALL run `npm run test:openspec`, which runs `OPENSPEC_TELEMETRY=0 openspec validate --all --strict` with `@fission-ai/openspec` pinned to 2.4.2. The `factory-methodology` job SHALL run `scripts/check_factory_methodology.py` on the pull request diff. The factory SHALL NOT disable, skip or weaken either job.

#### Scenario: Code without an OpenSpec change fails

- **WHEN** a factory pull request changes code with no added or modified change artifact
- **THEN** `factory-methodology` exits 1 and names the missing OpenSpec artifact

#### Scenario: Strict validation passes

- **WHEN** a factory pull request adds a valid OpenSpec change and its durable spec update
- **THEN** `npm run test:openspec` exits 0 and the `openspec` job passes

#### Scenario: No gate is weakened

- **WHEN** a factory agent prepares a pull request
- **THEN** it leaves the `test`, `mutation`, `openspec` and `factory-methodology` checks enabled and unchanged

### Requirement: CI runs the OpenSpec and methodology checks for main-bound changes

The `test` workflow SHALL run `test`, `mutation`, `openspec` and `factory-methodology` jobs on pushes and pull requests to `main`. The `factory-methodology` job SHALL check out full history and pass `BASE_SHA`, `HEAD_SHA`, `HEAD_REF` and `PR_BODY` through environment variables, never direct `run:` interpolation. A non-factory head ref SHALL print a skip line and pass the methodology check while the `openspec` job still validates OpenSpec files.

#### Scenario: All four checks run on a pull request

- **WHEN** a pull request targets `main`
- **THEN** the workflow runs the `test`, `mutation`, `openspec` and `factory-methodology` jobs

#### Scenario: Non-factory pull request passes the methodology check

- **WHEN** a pull request comes from a branch that does not start with `factory/`
- **THEN** `factory-methodology` exits 0 with a skip line and the `openspec` job still runs

#### Scenario: GitHub expressions stay out of run lines

- **WHEN** a reader opens `.github/workflows/test.yml`
- **THEN** pull request values reach the methodology script through `env:` and no expression appears in a `run:` line

### Requirement: Exact-head review and the watchdog merge gate control factory merges

The factory SHALL review the exact pull request head commit and SHALL merge only when the head has not changed since review and the four GitHub Actions checks `test`, `mutation`, `openspec` and `factory-methodology` pass. A new push SHALL restart review and the check wait on the new head. This repository SHALL NOT change branch protection or required status checks for the factory; it keeps the protection the operator configured.

#### Scenario: Review attaches to the exact head

- **WHEN** the factory reviews a pull request
- **THEN** the review records the head commit it read, and the watchdog merges only while that commit is still the head

#### Scenario: A new push restarts review

- **WHEN** a fix pushes a new commit to a factory pull request
- **THEN** the watchdog waits for review and all four checks on the new head before it merges

#### Scenario: Branch protection stays as configured

- **WHEN** the factory contract is applied
- **THEN** no repository setting for branch protection or required status checks changes

### Requirement: Production rollout stays with the operator

The factory SHALL NOT reload the Paseo plugin, update the DSH runtime or deploy on the Studio host. A change that needs those steps SHALL stay unarchived and SHALL record the operator step in `tasks.md` with a `Verify:` line; the pull request body SHALL state what remains for the operator. The factory SHALL NOT read or change production credentials.

#### Scenario: Plugin reload or runtime update stays with the operator

- **WHEN** a change needs a Paseo plugin reload or a DSH runtime update on the Studio
- **THEN** the change stays unarchived and `tasks.md` lists the operator step with its verification

#### Scenario: The cluster factory performs no production step

- **WHEN** a factory run finishes a pull request
- **THEN** it has relaunched no Paseo plugin, updated no DSH runtime and changed no Studio deployment

### Requirement: Changes archive after their acceptance verifies

A change whose acceptance is CI verification SHALL be archived with `npx openspec archive <slug> --yes` after the checks pass. Archiving SHALL move the change under `openspec/changes/archive/` and update the durable spec under `openspec/specs/`. An archive of a change with spec deltas and no durable spec change SHALL fail `factory-methodology`. A change that needs an operator rollout SHALL stay active until the operator verifies it.

#### Scenario: CI-verified change archives in the pull request

- **WHEN** a factory change accepts on the CI result and the checks pass
- **THEN** the agent archives the change with `npx openspec archive <slug> --yes` and the durable spec under `openspec/specs/` changes in the same pull request

#### Scenario: Archive without a durable spec change fails

- **WHEN** a factory pull request moves a change with spec deltas under `openspec/changes/archive/` and changes no durable spec
- **THEN** `factory-methodology` exits 1 and names the missing durable spec change

#### Scenario: Rollout change stays active

- **WHEN** a change needs an operator rollout
- **THEN** it stays unarchived with the operator step in `tasks.md` until the operator verifies the rollout

### Requirement: AGENTS.md and README.md document the factory workflow

The repository SHALL keep `AGENTS.md` at its root with the repository purpose, the `npm ci`, `npm run typecheck`, `npm test` and `npm run test:openspec` commands, the OpenSpec workflow, the factory run rules, the factory labels and the operator rollout boundary. `README.md` SHALL link to `AGENTS.md` from an `## Automated maintenance` section that names the factory flow and the operator boundary.

#### Scenario: Agent reads the workflow and commands

- **WHEN** a factory agent opens `AGENTS.md`
- **THEN** it finds the four commands, the paths to read, the change file layout, the archive and unarchived rules and the factory branch, label and run rules

#### Scenario: README points at the guide

- **WHEN** a reader opens the `## Automated maintenance` section of `README.md`
- **THEN** the section links to `AGENTS.md`, names the factory labels and states that production rollout stays with the operator

### Requirement: README documents the factory pull request author

The `## Automated maintenance` section of `README.md` SHALL state that factory pull requests are authored by `tmt-homelab-factory[bot]` and SHALL show how to verify the author with `gh pr view <number> --json author`.

#### Scenario: Contributor verifies a factory pull request author

- **WHEN** a reader opens the `## Automated maintenance` section of `README.md`
- **THEN** the section names `tmt-homelab-factory[bot]` as the author of factory pull requests
- **AND** shows `gh pr view <number> --json author` as the verification command

### Requirement: README explains the factory review verdict

The `## Automated maintenance` section of `README.md` SHALL explain that the reviewer and pull request author share the same bot account, so the reviewer posts a `COMMENT` review with its verdict instead of approving its own pull request, and that exact-head review statuses and CI remain the merge gate. The section SHALL keep its link to `AGENTS.md`, its factory label description and its operator rollout boundary.

#### Scenario: Reviewer posts a comment verdict

- **WHEN** a reader checks how the factory review appears on a pull request
- **THEN** the section states that the reviewer and pull request author share the same bot account
- **AND** the reviewer posts a `COMMENT` review with its verdict instead of approving its own pull request
- **AND** exact-head review statuses and CI remain the merge gate

#### Scenario: Existing guidance stays in the section

- **WHEN** a reader opens the `## Automated maintenance` section of `README.md`
- **THEN** the section still links to `AGENTS.md`, names the factory labels and states that production rollout stays with the operator
