# Tasks

## 1. Paseo 0.23.3 baseline

- [x] 1.1 Raise `@getpaseo/plugin` to `^0.23.3` in `package.json`, regenerate `package-lock.json`, and verify `npm ls @getpaseo/plugin` reports `0.23.3`.
- [x] 1.2 Raise `requirements.paseo` in `paseo-plugin.json` from `>=0.23.2` to `>=0.23.3`.
- [x] 1.3 Set `INBOUND_CONTRACT_PLUGIN_VERSION` in `server/internal/inbound.ts` to `"0.23.3"` and update its comment; update the boot line in `server/internal/inbound.test.ts` while keeping the 31 handled, 13 Paseo-declared and 18 provider-owned verb counts unchanged.
- [x] 1.4 Update `README.md` and `docs/seams.md` to name the Paseo 0.23.3 / `@getpaseo/plugin` 0.23.3 baseline, regenerate `provider-seams.json` with `node tools/surface/provider-seams.mjs`, and confirm 41 methods, 27 events and 29 references.
- [x] 1.5 Run `npm ci`, `npm run test:openspec`, `npm run typecheck` and `npm test`; all four exit 0.

## 2. Operator rollout verification

- [ ] 2.1 Reload the Paseo plugin on the Studio after the pull request merges.
  Verify: `paseo plugin ls` shows `dsh-web-provider` available or running, `code/served-commit.txt` under the plugin data directory names the merged commit, and the plugin boot line reports the inbound contract written against `@getpaseo/plugin 0.23.3` with no drift warning.
- [ ] 2.2 Archive this OpenSpec change after the operator verification completes.
