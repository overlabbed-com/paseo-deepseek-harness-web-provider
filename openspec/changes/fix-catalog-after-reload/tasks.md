# Tasks

- [x] 1.1 In `server/provider.ts` `catalog` dispatch, use the connection's live host when present; call `ensureHost({})` only when none exists.
- [x] 1.2 Add the regression test opening an option-bearing session (`isolate: false`) then requesting the catalog; assert models, `plan` mode and no `request.failed`. Confirm it fails with the line reverted.
- [x] 1.3 Run `npm run typecheck` and `npm test` (542 passed, 35 skipped).
- [x] 1.4 Validate with `openspec validate fix-catalog-after-reload --strict`.
- [ ] 1.5 Commit, land through PR, update the managed checkout and reload; read the served commit and catalog back.
