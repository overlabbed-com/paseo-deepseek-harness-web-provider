# Tasks

## 1. Documentation and OpenSpec change

- [x] 1.1 Add the clean-checkout troubleshooting entry to `README.md` with the `npm ci` requirement, the pinned `@fission-ai/openspec` `2.4.2` dependency, the recovery command `npm ci && npm run test:openspec` and the `AGENTS.md` pointer.
- [x] 1.2 Add the `contributor-troubleshooting` capability delta with a real `## Purpose` section so the archived durable spec passes strict validation.
- [x] 1.3 Run `npm run test:openspec`, `npm run typecheck` and `npm test`; record the results.
- [x] 1.4 Archive the change with `npx openspec archive add-clean-checkout-troubleshooting --yes` and verify `npm run test:openspec` exits 0 on the resulting tree.
