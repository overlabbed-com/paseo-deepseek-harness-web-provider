# Tasks

## 1. Repo-side contract

- [x] 1.1 Add `@fission-ai/openspec` `2.4.2` to `devDependencies` and update `package-lock.json`; verify `npx openspec --version` prints `2.4.2`.
- [x] 1.2 Add the `test:openspec` script (`OPENSPEC_TELEMETRY=0 openspec validate --all --strict`) to `package.json`.
- [x] 1.3 Add `AGENTS.md` with the repository purpose, commands, OpenSpec workflow, factory run rules and factory labels.
- [x] 1.4 Add `scripts/check_factory_methodology.py` with the documented rule and the `--self-test` suite.
- [x] 1.5 Extend `.github/workflows/test.yml` with the `openspec` and `factory-methodology` jobs; keep `test` and `mutation` unchanged.
- [x] 1.6 Add the `## Automated maintenance` section to `README.md` with a link to `AGENTS.md`.
- [x] 1.7 Run `npm run test:openspec`, `npm run typecheck` and `npm test`; record the results in the pull request body.
- [x] 1.8 Run `python3 scripts/check_factory_methodology.py --self-test`; all 14 scenarios pass.
- [x] 1.9 Validate the change with `npx openspec validate add-openhands-maintenance-factory --strict`.
- [x] 1.10 Score the changed prose (`AGENTS.md`, `README.md`, `proposal.md`, `design.md`, `tasks.md` and the spec delta) against the plain-language bar of 80.

## 2. Cluster factory and pilot

- [x] 2.1 Connect the cluster OpenHands factory to this repository: create the `factory-triage`, `ready-for-dev`, `openhands-review`, `priority:low`, `priority:medium` and `priority:high` labels, and point the factory and watchdog at this repository.
  Verify: `gh label list` shows all six labels and a factory run targets `overlabbed-com/paseo-deepseek-harness-web-provider`.
  Evidence: on 2026-12-31 the six labels existed, `dsh-triage` was dispatched against this repository, and the target factory ran the pilot issue to a merged pull request.
- [x] 2.2 Run a pilot issue through the factory: triage, `ready-for-dev`, a `factory/issue-<number>` branch, an OpenSpec change, a ready pull request with `Closes #<number>`, `openhands-review`, exact-head review and the watchdog merge gate.
  Verify: the pilot pull request shows `test`, `mutation`, `openspec` and `factory-methodology` passing on the exact head commit, and the merge happens only after review on that head.
  Evidence: issue #21 received `ready-for-dev` and `priority:low`; PR #22 opened on `factory/issue-21` at head `5c6ac1ae9359` with `Closes #21`; all four checks passed; the reviewer approved that head and both `software-factory/*` statuses succeeded; watchdog run `11cacb26` merged it as `786a342d6ee7` at 21:49:19Z and issue #21 closed.
- [x] 2.3 Confirm the factory environment has no production credentials and performs no Paseo plugin reload, DSH runtime update or Studio deployment.
  Verify: the factory run environment has no Studio credentials and the pilot pull request changes only this repository.
  Evidence: PR #22 changed only `README.md` and `openspec/**`; the Canvas factory used only its eight role-scoped GitHub tokens and made no Paseo plugin reload, DSH runtime update or Studio deployment.
- [x] 2.4 Archive this change after the pilot confirms the contract: `npx openspec archive add-openhands-maintenance-factory --yes`.
  Verify: `openspec/specs/software-factory-maintenance/spec.md` exists, `openspec/changes/add-openhands-maintenance-factory/` is gone, and `npm run test:openspec` exits 0.
  Evidence: archived on 2026-12-31 as `openspec/changes/archive/2026-12-31-add-openhands-maintenance-factory/`; the durable spec exists and `npm run test:openspec` passes.
