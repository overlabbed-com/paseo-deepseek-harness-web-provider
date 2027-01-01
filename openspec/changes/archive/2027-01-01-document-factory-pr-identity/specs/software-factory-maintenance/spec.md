# Spec Delta

## Purpose

Defines the repository-side contract for pull requests from the cluster's OpenHands software factory: branch and label rules, OpenSpec evidence and CI gates, exact-head review and the merge gate, the operator boundary, the archive rule, and the documented pull request identity check.

## ADDED Requirements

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
