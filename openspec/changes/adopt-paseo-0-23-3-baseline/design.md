# Design

## Context

Paseo 0.23.3 is a newer stable release than the provider's adopted 0.23.2
baseline. The verified contract note says `@getpaseo/plugin` 0.23.3's
`dist/server/provider.d.ts` is byte-identical to 0.23.2: the same 13
`ProviderInput` verbs and the same capability enum. The provider therefore needs
a baseline refresh, not a behavior change.

## Goals / Non-Goals

**Goals:**

- Declare Paseo `>=0.23.3` and build against `@getpaseo/plugin` `^0.23.3`.
- Report `0.23.3` as the inbound contract version and boot-line version.
- Keep the seam inventory and docs consistent with the new baseline.
- Record the Studio plugin reload as an operator verification step.

**Non-Goals:**

- Changing provider behavior, verbs, capabilities or routes.
- Changing the 31/13/18 inbound counts.
- Archiving this change before the operator reload verification.
- Touching the Studio, production credentials or performing the plugin reload.

## Decisions

- **Keep the contract module unchanged except the version constant.** The
  `ProviderInput` union is unchanged, the 13 Paseo-declared verbs stay the same
  and the 18 provider-owned verbs stay untouched. `satisfies` against the SDK
  type still proves the declared union matches at compile time.
- **Regenerate the seam inventory instead of editing it.** Running
  `node tools/surface/provider-seams.mjs` against the unchanged call sites must
  leave `provider-seams.json` at 41 methods, 27 events and 29 references.
- **Leave the OpenSpec change active.** The production plugin reload on the
  Studio is outside the factory boundary; `tasks.md` carries the operator step
  with a `Verify:` line, and the change archives only after that verification.
