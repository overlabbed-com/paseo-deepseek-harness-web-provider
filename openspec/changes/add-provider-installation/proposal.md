# Proposal

> **Superseded in part:** `dsh-0-4-alpha-1-compatibility` builds on this visibility contract and adds `installation.update` wired to the provider-owned runtime manager. The visibility requirements here (`inspect`, `checkForUpdates`, official links) remain in force; the "do not declare `update`" clause is superseded by that change. Do not archive this change unchanged.

## Why

Paseo 0.17 and later render an **Installation** section in a provider's settings when the provider registers the optional `installation` contract. The built-in Claude provider uses it to show the installed Claude Code version, whether an update is available, and an Update button. The `dsh-web` provider registers no `installation`, so Paseo users cannot see which DeepSeek Harness (DSH) version is installed, whether a newer DSH Desktop release exists, or where to get it.

DSH Desktop updates itself through its own Electron updater; the `dsh` CLI has no headless update or upgrade command and exposes no external trigger for that updater. The provider can therefore make the installation visible and point at DSH's official download page, but it cannot honestly run an install on the user's behalf.

## What Changes

- Register an `installation` block on the `dsh-web` provider with:
  - `inspect`: report whether the configured launch is installed and the version it prints (`--version`), without changing how the host is launched.
  - `checkForUpdates`: compare the version Paseo inspected against the version published on DSH's official release feed, using the update channel selected in DSH Desktop. Only report Desktop-feed results for the DSH Desktop app-bundle launch; return `unknown` with a reason for PATH-installed `dsh` or when the feed cannot be read or understood.
  - `installUrl` and `updateUrl`: official DeepSeek Harness download/update pages.
- Do **not** declare `update`: Paseo will show official Update instructions instead of an Update button, and the provider will not download, verify, extract, replace, or restart DSH.
- Raise the `@getpaseo/plugin` dev dependency to a release that defines `ProviderInstallation` and state the minimum Paseo version that renders the section in `paseo-plugin.json`.
- Document the Installation section and its limits in the provider README.
- Add unit tests for version parsing, SemVer ordering including prereleases, channel selection, app-bundle gating, feed failures, and the registered contract shape.

## Capabilities

### New Capabilities

- `provider-installation`: How the `dsh-web` Paseo provider reports the installed DSH version, checks the official DSH release feed for a newer version on the selected channel, and links to official install/update instructions without installing anything itself.

### Modified Capabilities

None. No `openspec/specs/` capability exists yet.

## Impact

- `server/provider.ts`: add `installation` to `createDshWebProvider()`'s registration.
- New `server/internal/installation.ts` and `server/internal/installation.test.ts`: installation contract, feed/channel/version helpers, and their tests.
- `package.json` and `package-lock.json`: bump `@getpaseo/plugin` from `^0.16.0` to `^0.22.4`.
- `paseo-plugin.json`: raise the `paseo` requirement from `>=0.13.0` to `>=0.17.0`.
- `README.md`: describe what the Installation section shows and that DSH Desktop performs the actual update.
- No DSH wire routes are added, so `provider-seams.json`, session behavior, host launch, and launcher scripts are unchanged.
