# Design

## Evidence

Measured on the main Paseo daemon after the 906b9cb plugin reload at
23:01 UTC (3:01 PM Pacific) on 2026-12-25.

- Log order: `provider code: 906b9cb`, then `session.open 4f6bd2f6` at
  23:01:31.402, then `models/catalog=error ... session/modelCatalog=error`,
  then `agentPresets/list=ok`.
- `paseo provider ls --json` showed `dsh-web` status `error`, modes empty;
  `providers.snapshot` for both the workspace and a scratch cwd returned
  `status: error`, message "This connection already runs the DSH host for
  profile \"web\" with different provider options; changing them needs a new
  agent connection".
- `agents.create` with `modeId: "standard"` failed: `Invalid mode 'standard'
  for provider 'dsh-web'. Available modes: (none)`.
- Before the reload, the same daemon returned the full mode list. The
  pre-reload log showed the normal path: the catalog warm resolved before the
  first session open; at 13:23 UTC that happened the other way round and the
  snapshot stayed healthy.

## Root cause

`ensureHost` keys a host by launch, profile and provider options. A `catalog`
request has no provider options, so its dispatch always calls
`ensureHost({})`. Once an option-bearing session is open on the same
connection (sessions.size > 0 and the host was started with the session's
`patch` option), that call calculates the optionless key, sees a different
running host and refuses with PROFILE_LOCKED. That error makes the provider
snapshot empty, which in turn blocks create-time mode validation.

The snapshot warm used to win the race before this reload; it did not this
time because the open session was re-established first. The fix removes the
race: the catalog reads from the host the connection already runs.

## Change

In the `catalog` branch of `dispatch`:

    const started = host !== undefined && host.alive ? host : await ensureHost({});

When there is no live host the old optionless warm path is unchanged. When
there is one, `loadCatalog(started)` reads the same host sessions use (the
catalog cache is already tied to it; a host replacement clears it).

## Verification

- New test: `serves the catalog from the running option-bearing host` opens
  with `providerOptions: { isolate: false }`, then sends `catalog`; it asserts
  a catalog event with models and the `plan` mode and no `request.failed`.
- Verified the test fails when the one-line change is reverted.
- `npm run typecheck`; `npm test` 542 passed, 35 skipped;
  `openspec validate fix-catalog-after-reload --strict`.

## Rollback

Revert the dispatch line and its test. No storage or wire state is involved.
