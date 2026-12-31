# contributor-troubleshooting Specification

## Purpose

Defines the documented recovery guidance for contributors who run `npm run test:openspec` on a clean checkout before installing dependencies.

## Requirements

### Requirement: Troubleshooting explains the clean-checkout OpenSpec failure

The README troubleshooting section SHALL state that `npm run test:openspec` requires `npm ci` first, SHALL name the pinned `@fission-ai/openspec` `2.4.2` dependency that supplies the CLI, and SHALL show the recovery command `npm ci && npm run test:openspec`.

#### Scenario: Contributor reads the troubleshooting entry

- **WHEN** a reader opens the README troubleshooting section on a clean checkout
- **THEN** the entry states that `npm run test:openspec` requires `npm ci` first
- **AND** names the pinned `@fission-ai/openspec` `2.4.2` dependency
- **AND** shows the recovery command `npm ci && npm run test:openspec`

### Requirement: Troubleshooting points to the OpenSpec workflow

The README troubleshooting entry for `npm run test:openspec` SHALL point readers to `AGENTS.md` for the OpenSpec workflow.

#### Scenario: Contributor follows the workflow pointer

- **WHEN** a reader finishes the troubleshooting entry for `npm run test:openspec`
- **THEN** the entry tells the reader to use `AGENTS.md` for the OpenSpec workflow
