# Spec Delta

## Purpose

Lets the dsh-web provider own a verified DeepSeek Harness runtime that Paseo can update from DSH's official release feed without modifying the system Desktop app or interrupting running host sessions.

## ADDED Requirements

### Requirement: Provider-managed runtime precedence

The provider SHALL store managed runtimes under `<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/` and its launcher SHALL select, in order: an explicit `DSH_APP_BUNDLE` override, a valid provider-managed runtime named by the `current` version pointer, the installed Desktop app bundle, then `dsh` on PATH. `--version` and host boot SHALL resolve the same bundle.

#### Scenario: Valid managed pointer wins over the Desktop app

- **WHEN** the `current` pointer names an installed managed bundle while the Desktop app is also present
- **THEN** the launcher reports the managed bundle's plist version for `--version` and boots from that managed bundle

#### Scenario: Missing or invalid pointer falls back

- **WHEN** the pointer is absent, names a missing bundle, or fails bundle validation
- **THEN** the launcher falls back to the installed Desktop app or `dsh` on PATH without failing

#### Scenario: Explicit override wins

- **WHEN** `DSH_APP_BUNDLE` is set in the launch environment
- **THEN** the launcher uses that bundle for `--version` and boot regardless of the managed pointer

### Requirement: Pending channel and platform drive runtime updates

The update manager SHALL select the DSH release feed from the update channel in DSH Desktop settings (stable by default; develop when selected; nightly only when version 1 and unlocked; locked or legacy nightly resolves to stable) and from the host platform target. Provider-managed updates SHALL be supported for macOS arm64 and macOS x64; unsupported platforms SHALL fail with a clear message without changing state.

#### Scenario: Develop channel on macOS arm64

- **WHEN** DSH Desktop settings select develop and the daemon host is macOS arm64
- **THEN** the manager resolves the mac-arm64 develop feed

#### Scenario: Unsupported platform

- **WHEN** an update is requested on a platform without a supported managed launcher target
- **THEN** the update returns failed with a clear unsupported-platform message and writes nothing

#### Scenario: Malformed settings

- **WHEN** the DSH Desktop settings file is malformed or names an unknown channel
- **THEN** the update returns failed with a message and does not download or guess

### Requirement: Update version selection never downgrades

When the feed advertises a version newer than the active runtime under SemVer precedence, the update SHALL install that version. When the feed version is older than the active runtime, the update SHALL return succeeded with an already-current-or-newer message without downloading or changing the pointer.

#### Scenario: Feed advertises a newer version

- **WHEN** the active runtime is 0.3.0-rc.5 and the feed advertises 0.4.0-alpha.1
- **THEN** the update downloads, verifies and activates the provider-owned runtime for 0.4.0-alpha.1

#### Scenario: Feed is older than active

- **WHEN** the active runtime is 0.4.0-alpha.1 and the configured stable feed advertises 0.3.0-rc.5
- **THEN** the update returns succeeded with an already-current-or-newer message and leaves the active runtime unchanged

### Requirement: Equal feed versions adopt non-managed runtimes

When the feed version equals the active runtime version, the update SHALL return succeeded without downloading if that version is already the valid active provider-managed runtime; otherwise it SHALL install and activate a provider-owned copy of that equal version.

#### Scenario: Feed equals the active managed version

- **WHEN** the active provider-managed runtime is 0.4.0-alpha.1 and the feed advertises 0.4.0-alpha.1
- **THEN** the update returns succeeded without downloading or swapping pointers

#### Scenario: Feed equals the active Desktop version

- **WHEN** the active runtime is the Desktop app at 0.4.0-alpha.1, no provider-managed runtime is active, and the feed advertises 0.4.0-alpha.1
- **THEN** the update installs and activates a provider-owned copy of 0.4.0-alpha.1 without downgrading anything

### Requirement: Update requires the provider launcher

The provider SHALL run a managed update only when the configured launch resolves to the provider's own launcher. When the launch is an operator-overridden command or another command that cannot consume the managed pointer, the update SHALL fail with a clear message and change nothing.

#### Scenario: Operator-overridden command

- **WHEN** the configured launch is not the provider launcher and an update is requested
- **THEN** the update returns failed without downloading or installing

### Requirement: Artifact download is verified before use

The manager SHALL download only an HTTPS artifact URL from the official DSH feed. It SHALL verify the downloaded file's byte size and sha512 against the feed, streaming progress and honoring the caller's abort signal. A network error, non-2xx response, disallowed URL, size or checksum mismatch, or abort SHALL fail the update, remove partial files and leave the active pointer unchanged.

#### Scenario: Successful verified download

- **WHEN** the feed advertises a newer version with an HTTPS URL, size and sha512 that match the downloaded artifact
- **THEN** verification succeeds and extraction proceeds

#### Scenario: Checksum mismatch

- **WHEN** the downloaded bytes do not hash to the feed sha512
- **THEN** the update fails with a verification message, staging is cleaned, and the current pointer is unchanged

#### Scenario: Cancellation

- **WHEN** the Paseo update signal aborts during download or extraction
- **THEN** the manager stops work, cleans partial staging, and leaves the active runtime and pointer unchanged

### Requirement: Safe extraction and bundle validation

The manager SHALL reject archive entries with absolute paths or parent-directory traversal, extract into a fresh staging directory, and validate that the extracted `DeepSeek Harness.app` contains a plist version equal to the feed version and `Contents/Resources/app.asar` before activation. Invalid archives or bundles SHALL fail without touching the active runtime.

#### Scenario: Valid bundle

- **WHEN** the archive extracts to a bundle whose plist version matches the feed and contains `Contents/Resources/app.asar`
- **THEN** the bundle is eligible for atomic installation

#### Scenario: Path traversal entry

- **WHEN** the archive contains an absolute path or a `..` path segment
- **THEN** extraction is refused and the update fails

#### Scenario: Version mismatch in bundle

- **WHEN** the extracted plist version differs from the feed version
- **THEN** the update fails and the current pointer is unchanged

### Requirement: Atomic activation and rollback retention

After validation the manager SHALL move the bundle into `runtimes/<version>/DeepSeek Harness.app` atomically, then atomically replace the `current` pointer. On success it SHALL record the prior managed version as `previous` and retain current and previous versions for rollback; stale staging and versions older than those SHALL be cleaned. Activating a version already current and valid SHALL be idempotent. Rollback SHALL be possible by swapping the validated `current` and `previous` pointers.

#### Scenario: Successful activation retains previous

- **WHEN** a valid update replaces managed version A with B
- **THEN** B is current, A is previous, both directories remain, and a later launcher invocation uses B

#### Scenario: Reinstall of current version is idempotent

- **WHEN** the update targets a version already valid and current
- **THEN** no download or pointer change is needed and the update returns succeeded

#### Scenario: Rollback to previous

- **WHEN** an operator swaps the `current` and `previous` pointers
- **THEN** the next launcher invocation resolves and reports the previous validated runtime

### Requirement: One update at a time

The manager SHALL allow only one update operation at a time per provider home. A second concurrent request SHALL fail with an in-progress message without modifying the active runtime or staging of the running update.

#### Scenario: Concurrent update request

- **WHEN** an update is already running and another update request arrives
- **THEN** the second request returns failed with an in-progress message

### Requirement: Paseo installation update integration

Building on the `add-provider-installation` contract, the provider SHALL expose `installation.update`, report download, verification, extraction and activation progress, and return succeeded only after `current` names the validated new runtime. Its success message SHALL state that running sessions keep their current host while new host starts use the new runtime.

#### Scenario: Successful update through Paseo

- **WHEN** Paseo invokes `installation.update` and the managed runtime installs and activates
- **THEN** progress was reported, the result is succeeded with the new version and next-host-start message, and a subsequent inspect reports the new version

### Requirement: Updates do not disturb running hosts or system DSH

An update SHALL NOT stop or restart a running DSH host and SHALL NOT modify the system Desktop app, DSH settings, profiles or storages.

#### Scenario: Running host stays up

- **WHEN** a DSH host process is running while a managed update activates a new version
- **THEN** the running host and its sessions are not stopped or restarted, and the next host start uses the new runtime

#### Scenario: System DSH untouched

- **WHEN** a managed update completes or fails
- **THEN** `/Applications/DeepSeek Harness.app`, DSH profiles, settings and storages are unchanged by the update operation
