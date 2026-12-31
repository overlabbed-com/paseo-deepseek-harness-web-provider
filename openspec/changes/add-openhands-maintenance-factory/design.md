# Design

## Repo side and cluster side

The OpenHands factory has two halves. The cluster runs the agents, the review
loop, the watchdog and the issue labels. This repository owns the checks that
run on every pull request and the guidance agents read. This change builds only
the repository half. The workflow jobs, the methodology script, the OpenSpec
dependency, `AGENTS.md` and the README section are enough for the cluster
factory to plug in later without another repository change.

The repository already uses OpenSpec for its own changes. This change extends
that habit to factory work: a factory pull request must carry an OpenSpec
change, and CI must reject one that does not.

## The methodology check rule

`scripts/check_factory_methodology.py` runs on a pull request with four
environment variables from the workflow: `BASE_SHA`, `HEAD_SHA`, `HEAD_REF`
and `PR_BODY`. The workflow passes GitHub expressions through `env:`, never
directly in a `run:` line, so an issue or branch name cannot inject a shell
command.

The script applies this rule.

1. The script skips any head ref that does not start with `factory/` and exits
   0. Ordinary pull requests still pass the `openspec` job, which validates
   every change and durable spec.
2. A factory head ref must match `factory/issue-<number>`. A branch such as
   `factory/widget` fails.
3. The diff between the base and head commits must touch at least one path
   under `openspec/`. The script uses `git diff BASE...HEAD` and falls back to
   a two-dot diff when no merge base exists.
4. The pull request must add or modify a change artifact: a file under
   `openspec/changes/<slug>/` or under `openspec/changes/archive/<slug>/`.
   Deleted paths do not count, so moving a change into the archive cannot
   satisfy the active-change branch by itself.
5. The pull request must show OpenSpec evidence: an active change artifact
   under `openspec/changes/<slug>/`, or a durable spec change under
   `openspec/specs/<capability>/`. Archiving a change that has spec deltas also
   requires a durable spec change. Archiving a change with no spec deltas
   passes without one.
6. When the workflow provides `PR_BODY`, the body must mention `OpenSpec` or a
   change slug the pull request touches. An empty body fails. A local run that
   leaves `PR_BODY` unset skips this condition.

The script collects every missing condition and prints each one before it
exits 1. A green run prints the branch, the OpenSpec paths it found and the
body match, so a reader can check the verdict against the evidence.

The script uses the Python standard library so it runs on a bare runner before
`npm ci`. The repository already ships Python checks in `scripts/`, so this
keeps the gate in the same language as `mutation-check.py` and
`inbound-audit.py`.

## CI gates

`.github/workflows/test.yml` keeps the `test` and `mutation` jobs unchanged
and adds two jobs on the same push and pull-request triggers for `main`.

- `openspec` installs with `npm ci`, sets up Node 22 and runs
  `npm run test:openspec`. The script sets `OPENSPEC_TELEMETRY=0` and runs
  `openspec validate --all --strict`, so a warning fails the job.
- `factory-methodology` checks out the repository with `fetch-depth: 0`,
  because the diff needs the merge base, and runs the Python script with the
  pull request base, head, ref and body in environment variables.

The repository pins the OpenSpec CLI to `2.4.2`, not a caret range, so local
and CI validation apply the same strict rules.

The two jobs stay separate on purpose. `openspec` validates the spec content of
every pull request, factory or not. `factory-methodology` enforces the factory
process and skips itself for other branches.

## Review and merge gate

The factory reviews the exact head commit and records its findings under the
`openhands-review` label. It merges only when the head has not changed since
that review and the four checks `test`, `mutation`, `openspec` and
`factory-methodology` pass. The watchdog restarts review when a push changes
the head. This change does not touch branch protection or required status
checks; the repository keeps the settings the operator configured. The
contract records the four check names so the cluster watchdog can match them.

## Operator boundary

The cluster factory cannot reload the Paseo plugin, update the DSH runtime or
deploy on the Studio host. Those steps stay with the operator. A change that
needs one leaves its OpenSpec change unarchived and lists the operator step in
`tasks.md` with a `Verify:` line. The factory touches no production credentials
and no other repository.

## Archive rule

A change whose acceptance is the CI result goes into the archive in the same
pull request with `npx openspec archive <slug> --yes`. The archive command
moves the change under `openspec/changes/archive/` and updates the durable spec
under `openspec/specs/`. A change that needs a production rollout stays active
until the operator verifies the rollout. This change itself stays active until
the cluster factory pilot confirms the contract.

## What stays unchanged

- Provider runtime code, wire routes, `paseo-plugin.json`, `provider-seams.json`
  and `surface/` keep their current behavior.
- The `test` and `mutation` jobs keep their steps and triggers.
- Durable specs under `openspec/specs/` stay untouched until this change
  archives.
- Branch protection and required status checks stay as the operator set them.

## Verification

- `npm run test:openspec` exits 0 with all OpenSpec items passing strict
  validation.
- `python3 scripts/check_factory_methodology.py --self-test` passes every
  scenario: non-factory skip, factory pass with an active change, and failure
  with no OpenSpec path. The suite also covers bad branch names, archives with
  and without durable spec updates, archives with no spec deltas,
  durable-spec-only edits and the PR body conditions.
- `npm run typecheck` and `npm test` stay green.
