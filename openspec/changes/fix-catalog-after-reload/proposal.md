# Proposal

## Why

After the plugin reload that deployed 906b9cb, Paseo reopened this session before
warming the provider catalog. The `catalog` request carries no provider
options, so the provider called `ensureHost({})` against a connection already
running an option-bearing host (the open session's `patch` option). That threw
`PROFILE_LOCKED` ("This connection already runs the DSH host for profile
\"web\" with different provider options"). The provider snapshot became
`status: error` with zero modes and zero models, and creating a new agent
failed with `Invalid mode 'standard' for provider 'dsh-web'. Available modes:
(none)`.

## What Changes

- A catalog request uses the connection's already-running host when it is
  alive. It only starts an optionless host when the connection has none.
- Add a regression test that opens an option-bearing session first, then
  requests the catalog and gets modes/models rather than a failed request.
- No other provider behavior changes.

## Capabilities

### New Capabilities

- `provider-catalog-refresh`: how a catalog request resolves the host it reads
  when the connection already runs one for open sessions.

### Modified Capabilities

None.

## Impact

- `server/provider.ts`: catalog dispatch host selection.
- `server/provider.test.ts`: regression control.
- No wire change, config change, dependency, or migration. Rollback is a source
  revert.
