# provider-plugin-data-layout Specification

## Purpose

Defines where the provider keeps its runtime, usage, identity and launcher state, and how that location reconciles with the tracked launcher's `PASEO_HOME` derivation.

## Requirements

### Requirement: Writable state follows Paseo's plugin data directory

When Paseo supplies a plugin data directory, the provider SHALL place the managed runtime store at `<dataDir>/runtimes`, usage logs at `<dataDir>/usage`, the served-commit file at `<dataDir>/served-commit.txt`, and the stable launcher stub at `<dataDir>/bin/dsh-web-host.sh`. When no directory is supplied, the provider SHALL fall back to `<PASEO_HOME>/plugin-data/dsh-web-provider`.

#### Scenario: Explicit data directory

- **WHEN** the provider loads with an explicit plugin data directory
- **THEN** the runtime store, usage logs, served-commit file and stable launcher stub are written under that directory

#### Scenario: No explicit directory

- **WHEN** the provider is constructed without a data directory, as in direct API or test use
- **THEN** the same paths resolve under `<PASEO_HOME>/plugin-data/dsh-web-provider`

#### Scenario: No writes into the plugin checkout

- **WHEN** the provider writes usage, identity or launcher state
- **THEN** those writes go under the selected data directory, not the plugin checkout

### Requirement: Runtime update and rollback resolve through the same directory

Active-runtime resolution, runtime update, update checks and managed-runtime rollback SHALL read and write `runtimes/current` and `runtimes/previous` under the same plugin data directory, so an installation update and the launcher target one store.

#### Scenario: Update activates under the explicit directory

- **WHEN** an installation update runs with an explicit plugin data directory
- **THEN** the downloaded runtime, `current` and `previous` pointers are written under that directory's `runtimes` folder

#### Scenario: Rollback under the explicit directory

- **WHEN** managed-runtime rollback runs with an explicit plugin data directory
- **THEN** it swaps the `current` and `previous` pointers in that directory and preserves both runtime folders

### Requirement: Launcher and data directory agree under the documented layout

The tracked launcher and stable stub SHALL continue to resolve the managed runtime root from `PASEO_HOME`, independent of the plugin process. Under the documented Paseo layout (`dataDir = <PASEO_HOME>/plugin-data/dsh-web-provider`) the explicit `dataDir` and `PASEO_HOME`-derived paths SHALL resolve to the same launcher stub and runtime root, and a stub installed for an explicit `dataDir` SHALL resolve the configured checkout at exec time.

#### Scenario: Explicit and convention paths name the same stub

- **WHEN** an explicit data directory equals `<PASEO_HOME>/plugin-data/dsh-web-provider`
- **THEN** the stable launcher path computed from the explicit directory equals the path computed from `PASEO_HOME` alone

#### Scenario: Explicit and convention paths name the same runtime root

- **WHEN** an explicit data directory equals `<PASEO_HOME>/plugin-data/dsh-web-provider`
- **THEN** the runtime root computed from it equals the runtime root computed from `PASEO_HOME` alone

#### Scenario: Stub installed under explicit directory resolves the checkout

- **WHEN** the stable stub is installed for an explicit data directory and run with a configured managed checkout
- **THEN** the stub execs that checkout's launcher

### Requirement: The launcher remains standalone

Installing the stable launcher under a plugin data directory SHALL NOT make the launcher depend on the plugin process or on a runtime plugin-data setting. It SHALL resolve `PASEO_HOME` from its environment or `$HOME/.paseo`, read the configured checkout, and fall back to `dsh` on PATH as before.

#### Scenario: Stub resolves without the plugin process

- **WHEN** the stable stub runs while no plugin process is alive
- **THEN** it derives `PASEO_HOME`, reads the configured checkout and execs its launcher

#### Scenario: No checkout falls back to dsh

- **WHEN** the stub cannot resolve a configured checkout
- **THEN** it execs `dsh` from PATH and fails with a clear message when neither exists

#### Scenario: Version probe answers from the managed pointer

- **WHEN** the tracked launcher is probed with `--version` and a valid `runtimes/current` pointer exists under `PASEO_HOME`
- **THEN** both `--version` and boot resolve the same managed app bundle
