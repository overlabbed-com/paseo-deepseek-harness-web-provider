# Proposal

## Why

Paseo 0.23.3 is the newer stable release, while this provider still declares the
Paseo 0.23.2 baseline. The verified contract note for `@getpaseo/plugin` 0.23.3
says `dist/server/provider.d.ts` is byte-identical to 0.23.2: the same 13
`ProviderInput` verbs and the same capability enum. Adopting 0.23.3 keeps the
provider baseline truthful without changing provider behavior.

## What Changes

- Raise the `@getpaseo/plugin` dev dependency to `^0.23.3` and regenerate
  `package-lock.json`.
- Raise `paseo-plugin.json` `requirements.paseo` to `>=0.23.3`.
- Set `INBOUND_CONTRACT_PLUGIN_VERSION` to `"0.23.3"` and update the boot-line
  test while keeping the 31 handled, 13 Paseo-declared and 18 provider-owned
  verb counts unchanged.
- Update `README.md` and `docs/seams.md` to name the Paseo 0.23.3 /
  `@getpaseo/plugin` 0.23.3 baseline, and confirm `provider-seams.json` stays at
  41 methods, 27 events and 29 references.
- Update the `provider-seam-compatibility` spec for the 0.23.3 baseline.

## Capabilities

### Modified Capabilities

- `provider-seam-compatibility`: the declared Paseo and `@getpaseo/plugin`
  baseline moves from 0.23.2 to 0.23.3 with unchanged verbs, capabilities,
  routes and counts.

## Impact

- `package.json`, `package-lock.json`, `paseo-plugin.json`
- `server/internal/inbound.ts`, `server/internal/inbound.test.ts`
- `README.md`, `docs/seams.md`
- No provider behavior, verb, capability or route changes. The Paseo plugin
  reload on the Studio remains an operator step and the OpenSpec change stays
  unarchived until that verification completes.
