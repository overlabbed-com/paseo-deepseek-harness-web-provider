# Spec Delta

## Purpose

Lets Paseo show the installed DeepSeek Harness version, whether the official DSH Desktop release feed advertises a newer version for the selected channel, and where to get updates, without the provider installing or restarting anything itself. Supersession: implemented first as the visibility-only contract; `dsh-0-4-alpha-1-compatibility` supersedes the no-update clause by adding `installation.update` wired to the provider-owned runtime manager. In the combined delivery the visibility requirements remain in force and the update action is specified by `provider-runtime-upgrade`; do not archive this delta unchanged.

## ADDED Requirements

### Requirement: Installation contract visibility

The `dsh-web` provider SHALL register an `installation` block that exposes version inspection, update-availability checks, and official install/update links. In isolation this change omits `installation.update`; when implemented together with `dsh-0-4-alpha-1-compatibility`, that change supersedes the omission and adds `installation.update` (provider-owned runtime upgrade).

#### Scenario: Registered installation contract

- **WHEN** the Paseo daemon loads the `dsh-web` provider registration
- **THEN** the registration exposes `installation.inspect`, `installation.checkForUpdates`, `installation.installUrl`, and `installation.updateUrl`; in the combined implementation it also exposes `installation.update`

#### Scenario: Official update instructions and links

- **WHEN** Paseo renders the Installation section for an installed `dsh-web` provider
- **THEN** Paseo shows the inspected version, update availability, and the official update link from `updateUrl`; in the combined implementation Paseo also offers the provider-owned Update action

### Requirement: Version inspection reports the launched DSH version

`inspect` SHALL report the DeepSeek Harness version printed by the configured launch's `--version`, as the trimmed first non-empty line, and SHALL report `not_installed` only when the launch is absent or unresolved.

#### Scenario: Installed version

- **WHEN** the launch is resolved and `--version` prints `0.3.0-rc.4`
- **THEN** `inspect` returns `{status: "installed", version: "0.3.0-rc.4"}`

#### Scenario: Unresolved launch

- **WHEN** the daemon provides no launch or reports the launch as not resolved
- **THEN** `inspect` returns `{status: "not_installed"}` without running the command

#### Scenario: Failed version probe

- **WHEN** the resolved launch's `--version` exits non-zero, times out, or prints no version
- **THEN** `inspect` fails with an error that describes the probe failure and does not report `not_installed`

### Requirement: Update check compares against the vendor feed

For a DSH Desktop app-bundle launch, `checkForUpdates` SHALL fetch the official release feed for the active channel and compare its `version` with Paseo's supplied `installedVersion` using SemVer precedence, including prerelease identifiers.

#### Scenario: Newer prerelease available

- **WHEN** `installedVersion` is `0.3.0-rc.4` and the active feed advertises `0.3.0-rc.5`
- **THEN** `checkForUpdates` returns `{status: "available", versions: ["0.3.0-rc.5"]}`

#### Scenario: Current when equal or feed is not newer

- **WHEN** `installedVersion` is `0.3.0-rc.5` and the feed advertises `0.3.0-rc.5`, or `installedVersion` is `0.3.0` and the feed advertises `0.3.0-rc.5`
- **THEN** `checkForUpdates` returns `{status: "current"}`

#### Scenario: Prerelease identifiers use SemVer precedence

- **WHEN** `installedVersion` is `0.3.0-rc.4` and the feed advertises `0.3.0-rc.10`
- **THEN** `checkForUpdates` returns `{status: "available", versions: ["0.3.0-rc.10"]}`

#### Scenario: Release supersedes a prerelease

- **WHEN** `installedVersion` is `0.3.0-rc.5` and the feed advertises `0.3.0`
- **THEN** `checkForUpdates` returns `{status: "available", versions: ["0.3.0"]}`

### Requirement: Update check needs a comparable installed version

`checkForUpdates` SHALL compare the `installedVersion` Paseo supplies and SHALL NOT read the installed version again; when it is absent or not a valid SemVer version, the check SHALL return `unknown` with a message.

#### Scenario: Missing or unparseable installed version

- **WHEN** Paseo calls `checkForUpdates` without `installedVersion` or with a value such as `unknown`
- **THEN** `checkForUpdates` returns `{status: "unknown", message: ...}` without running `--version`

### Requirement: Active channel follows DSH Desktop settings

The update check SHALL select the channel recorded in DSH Desktop's settings: `stable` when the settings or channel are absent, `develop` when selected, and `nightly` only when the settings declare version `1` with `updates.channelUnlocked: true`; locked or legacy nightly resolves to `stable`.

#### Scenario: Default channel

- **WHEN** DSH Desktop settings are missing or contain no `updates.channel`
- **THEN** the check uses the `stable` feed

#### Scenario: Explicit channel

- **WHEN** DSH Desktop settings select `stable`, `develop`, or `nightly` with version `1` and `updates.channelUnlocked: true`
- **THEN** the check uses that channel's feed

#### Scenario: Locked or legacy nightly

- **WHEN** DSH Desktop settings select `nightly` without version `1` and `updates.channelUnlocked: true`
- **THEN** the check uses the `stable` feed

#### Scenario: Unreadable settings or unknown channel

- **WHEN** the DSH Desktop settings file is malformed or names a channel other than `stable`, `develop`, or `nightly`
- **THEN** the check returns `unknown` with a message and does not guess a channel

### Requirement: Desktop feed is gated to the app-bundle launch

`checkForUpdates` SHALL consult the DSH Desktop release feed only when the launch resolves to the provider's launcher and the DSH Desktop app bundle exists with its `Contents/Resources/app.asar`; otherwise it SHALL return `unknown` with a message.

#### Scenario: Desktop app-bundle launch

- **WHEN** the launch resolves to the provider's launcher and the DSH Desktop app bundle contains `Contents/Resources/app.asar`
- **THEN** the check reads the release feed for the platform, architecture, and active channel

#### Scenario: PATH or overridden launch

- **WHEN** the launch falls back to `dsh` on PATH, is overridden to another command, or the Desktop app bundle is absent
- **THEN** `checkForUpdates` returns `unknown` explaining that the vendor feed covers DSH Desktop only, without fetching a feed

### Requirement: Feed failures never claim current

When the release feed request fails, exceeds the check deadline, returns a non-success HTTP status, or contains no valid `version`, `checkForUpdates` SHALL return `unknown` with a diagnostic message and MUST NOT return `current` or `available`.

#### Scenario: Feed request fails

- **WHEN** the feed request errors, times out, or responds with a non-2xx status
- **THEN** `checkForUpdates` returns `unknown` with a message describing the failure

#### Scenario: Feed has no valid version

- **WHEN** the feed body is malformed or lacks a valid `version` value
- **THEN** `checkForUpdates` returns `unknown` with a message

### Requirement: Official install and update links

`installUrl` and `updateUrl` SHALL be HTTPS links to DeepSeek's official Harness download page, `https://deepseek.com/harness`.

#### Scenario: Official links advertised

- **WHEN** the provider registration is inspected
- **THEN** both `installUrl` and `updateUrl` equal `https://deepseek.com/harness`

### Requirement: Checks are read-only for DSH and the host

Installation inspection and update checks SHALL NOT download, install, extract, replace, or delete DSH files, SHALL NOT modify DSH settings, and SHALL NOT start, stop, or restart the DSH host or its sessions.

#### Scenario: Inspect and check leave the installation untouched

- **WHEN** Paseo calls `inspect` or `checkForUpdates`
- **THEN** the only command run is the launch's `--version` probe for inspection, the app bundle and settings are only read, no release package is downloaded or installed, and the running DSH host is untouched

### Requirement: Minimum Paseo version declared

The plugin manifest SHALL require Paseo 0.17.0 or newer, the first Paseo release that reads a provider's installation contract.

#### Scenario: Manifest declares compatible Paseo floor

- **WHEN** `paseo-plugin.json` is read
- **THEN** its `requirements.paseo` value is `>=0.17.0`
