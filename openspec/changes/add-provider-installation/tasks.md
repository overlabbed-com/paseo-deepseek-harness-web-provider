# Tasks

## 1. Compatibility and dependencies

- [x] 1.1 Bump `@getpaseo/plugin` from `^0.16.0` to `^0.22.4` in `package.json` and refresh `package-lock.json` with `npm install --package-lock-only`; verify with `npm ls @getpaseo/plugin` (resolves within `^0.22.4`) and by reading its `dist/server/provider.d.ts` for `ProviderInstallation`
- [x] 1.2 Raise `requirements.paseo` in `paseo-plugin.json` from `>=0.13.0` to `>=0.17.0`; verify the file parses as JSON and reports `>=0.17.0`

## 2. Installation contract module

- [x] 2.1 Create `server/internal/installation.ts` with strict SemVer parsing and precedence, and cover `0.3.0-rc.4 < 0.3.0-rc.5 < 0.3.0-rc.10 < 0.3.0`, equality, and invalid input in `server/internal/installation.test.ts`; verify with `npx vitest run server/internal/installation.test.ts`
- [x] 2.2 Implement DSH Desktop channel resolution (missing settings or channel → `stable`, explicit `stable`/`develop`, unlocked `nightly`, locked or legacy `nightly` → `stable`, malformed settings or unknown channel → `unknown` with message) with temporary settings fixtures covering every branch on macOS and Windows paths; verify with the installation unit tests
- [x] 2.3 Implement app-bundle and launcher gating plus feed target/filename mapping (`mac-arm64`, `mac-x64`, `win-x64`, `win-arm64`; `<channel>-mac.yml` on macOS, `<channel>.yml` on Windows) with tests for each URL, PATH/bare `dsh` and overridden-command launches, missing `Contents/Resources/app.asar`, and unsupported platforms; verify non-Desktop launches return `unknown` without fetching
- [x] 2.4 Implement `checkForUpdates`: compare the supplied `installedVersion` without re-running `--version`; fetch the selected feed with caller signal plus 10-second timeout; parse and validate the top-level `version:` line; return `available` with `[feedVersion]` only when newer, `current` when equal or older, and `unknown` with a message for absent/invalid versions, network/HTTP/timeout failures, or malformed/missing feed versions; add tests for each branch, no credentials/device headers, and no download of release packages; verify with the installation unit tests
- [x] 2.5 Implement `inspect`: return `not_installed` when the launch is absent or unresolved without running a command; otherwise run the launch with `--version` (args preserved, `launch.env`, caller signal, 10-second timeout) and return the trimmed first non-empty stdout line as the installed version; fail with a descriptive error on non-zero exit, timeout, or empty output; add tests with temporary executable scripts or injected runners for each branch; verify with the installation unit tests
- [x] 2.6 Export `createDshInstallation` returning a `ProviderInstallation` with `installUrl` and `updateUrl` both `https://deepseek.com/harness`, `inspect`, `checkForUpdates`, and no `update`; add tests asserting the contract shape and that no update operation exists; verify with the installation unit tests

## 3. Provider registration and documentation

- [x] 3.1 Add `installation: createDshInstallation()` to `createDshWebProvider()` in `server/provider.ts` and add a registration test asserting `inspect`, `checkForUpdates`, both official links, and the absence of `update`; verify with `npx vitest run server/provider.test.ts` and `npm run typecheck`
- [x] 3.2 Document the Installation section in `README.md`: installed DSH version, update availability sourced from the DSH Desktop channel feed, the official download/update link, that DSH Desktop performs the actual update, and that an updated app is picked up on the next host start (existing sessions keep the current host until Paseo's idle cleanup or restart); verify the README matches the shipped URLs and has no claim that Paseo installs the update

## 4. Integration checks

- [x] 4.1 Run `npm run typecheck` and `npm test`; verify both exit 0 and all tests pass with no network or real-app-bundle dependency in the automated suite
- [x] 4.2 Run a read-only live smoke check on the Studio: compare `scripts/dsh-web-host.sh --version` with `inspect`'s answer, call `checkForUpdates` against the real stable feed, and verify the result matches SemVer comparison of the two versions (or a readable `unknown`); confirm no DSH files or settings were modified
- [x] 4.3 Run `openspec validate add-provider-installation --strict` and verify it passes

## Workflow follow-up

- Archive the change after implementation and verification are complete.


## Supersession note

Tasks 2.6 and 3.1 were implemented first with the visibility-only contract (no `installation.update`). `dsh-0-4-alpha-1-compatibility` task 4.5 then superseded that clause: `createDshInstallation` now exposes `update` wired to the provider-owned runtime manager, the provider registration carries it, and the tests assert the combined contract. The visibility contract (`inspect`, `checkForUpdates`, official links) remains as implemented. Do not archive this change unchanged: fold it with the superseding requirement.
