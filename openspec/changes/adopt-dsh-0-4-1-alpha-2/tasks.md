# Tasks

## 1. Surface snapshot and seam inventory

- [x] 1.1 Fetch the mac-arm64 develop feed `https://download.deepseek.com/dsh-desk/feeds/mac-arm64/develop-mac.yml`, select the 0.4.1-alpha.2 entry, download its archive URL and verify the size (376937493 bytes) and sha512 against the feed. Keep the archive out of git.
- [x] 1.2 Extract `DeepSeek Harness.app/Contents/Resources/app.asar` and generate `surface/surface-0.4.1-alpha.2.json` with `node tools/surface/extract-surface.mjs --asar <app.asar> --version 0.4.1-alpha.2 --release-date 2027-01-01T10:24:31.152Z --out surface/surface-0.4.1-alpha.2.json`; verify the 54 packages, 337 methods, 469 parameters and 39 events.
- [x] 1.3 Generate `surface/report-0.4.1-alpha.2.md` with `node tools/surface/diff-surface.mjs surface/surface-0.4.1-alpha.1.json surface/surface-0.4.1-alpha.2.json --seams provider-seams.json --out surface/report-0.4.1-alpha.2.md`; verify endpoints +2 / −0 / ~1, 1 breaking provider seam (`workspace/follow`), 0 reflection gaps and 0 compatible seam changes.
- [x] 1.4 Regenerate `provider-seams.json` with `node tools/surface/provider-seams.mjs` and confirm it remains at 41 methods, 27 events and 29 references, with neither `workspace/deleteSession` nor `workspaceFiles/writeBytes` present.

## 2. Frame compatibility and documentation

- [x] 2.1 Update `WORKSPACE_BASELINE_FRAME` in `server/internal/frames.ts` to accept optional loose `capabilities.sessionDelete` metadata while keeping `capabilities` optional and `archivedSessionIds` load-bearing, with no production runtime behavior change.
- [x] 2.2 Add a `server/internal/frames.test.ts` regression accepting the 0.4.1-alpha.2 baseline with `capabilities.sessionDelete` true and false while `archivedSessionIds` is still parsed, and keeping a 0.4.1-alpha.1 baseline without `capabilities` valid.
- [x] 2.3 Update `docs/seams.md` baseline and snapshot paths plus the 0.4.1-alpha.2 adoption notes, `README.md` tested DSH version and the `server/provider.ts` gap comment.
- [x] 2.4 Run `npm ci`, `npm run test:openspec`, `npm run typecheck` and `npm test`; all four exit 0.

## 3. Operator rollout verification

- [ ] 3.1 Activate DSH runtime 0.4.1-alpha.2 on the Studio and verify the fresh host reports version 0.4.1-alpha.2 and picker filtering still hides archived sessions while reading `workspace/follow` baselines with `capabilities.sessionDelete` true or false.
  Verify: a fresh DSH host on the Studio reports `0.4.1-alpha.2`, the provider's picker hides archived sessions from a baseline carrying `capabilities.sessionDelete`, and the host logs show the provider reading `archivedSessionIds` without a baseline frame warning.
- [ ] 3.2 Archive this OpenSpec change after the operator verification completes.
