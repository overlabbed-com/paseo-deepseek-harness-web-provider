# provider-instance-configuration Specification

## Purpose

Defines the Paseo provider instance settings, launch defaults and credential isolation for choosing a DSH home, a default profile and an outward-row isolation policy.

## Requirements

### Requirement: Instance settings expose DSH home, default profile and isolation

The provider SHALL declare three instance settings fields: `dshHome` (optional text; blank means the daemon's ambient home), `defaultProfile` (text, default `web`) and `isolation` (select with `auto`, `on` and `off`, default `auto`). The schema SHALL reject an empty or path-separator profile name and unknown isolation values, and SHALL normalize a blank `dshHome` to unset.

#### Scenario: Defaults

- **WHEN** an instance settings object is empty
- **THEN** the default profile resolves to `web` and isolation resolves to `auto`, with no `dshHome` value

#### Scenario: Blank home is ambient

- **WHEN** `dshHome` is empty or whitespace
- **THEN** the normalized settings treat the home as unset

#### Scenario: Unsafe profile name

- **WHEN** `defaultProfile` is empty or contains a path separator or dot segment such as `main/sub` or `..`
- **THEN** the schema rejects it with a message describing the profile-name rule

#### Scenario: Unknown isolation

- **WHEN** `isolation` is not `auto`, `on` or `off`
- **THEN** the schema rejects it

### Requirement: Instance resolution validates the home and exports launch variables

The provider's instance resolver SHALL expand a leading `~` against the daemon home, reject relative and non-directory homes, and return `PASEO_DSH_PROFILE` and `PASEO_DSH_ISOLATE` plus `DSH_HOME` for a configured home. It SHALL NOT create, write or delete the home, and the provider SHALL declare no prepare, cleanup or sign-in hooks. An unset or blank home SHALL leave `DSH_HOME` and `unsetEnv` absent.

#### Scenario: Existing custom home

- **WHEN** an instance names an existing absolute directory as `dshHome` with profile and isolation set
- **THEN** the resolved launch carries `DSH_HOME` plus `PASEO_DSH_PROFILE` and `PASEO_DSH_ISOLATE`

#### Scenario: Ambient home

- **WHEN** an instance names no DSH home
- **THEN** the resolved launch carries the two `PASEO_DSH_*` defaults but no `DSH_HOME` and no `unsetEnv`

#### Scenario: Invalid home

- **WHEN** `dshHome` is relative, contains `~user`, does not exist, or is not a directory
- **THEN** resolution fails with a message naming the home rule or the path problem

#### Scenario: No managed home lifecycle

- **WHEN** the provider registration is inspected
- **THEN** it declares `instanceSettings` and `resolveInstance`, and declares no `prepareInstance`, `cleanupInstance` or `signInCommand`

### Requirement: A custom DSH home isolates ambient credentials

For a configured DSH home, the resolved launch SHALL remove the daemon's ambient `DEEPSEEK_API_KEY` through `unsetEnv`. An ambient home SHALL leave the daemon environment and its credential lookup untouched. The resolver SHALL NOT read or merge the instance's explicit environment; Paseo layers it afterwards, so an explicit instance `DEEPSEEK_API_KEY` still wins.

#### Scenario: Custom home removes ambient key

- **WHEN** an instance selects an existing custom home while the daemon has `DEEPSEEK_API_KEY` set
- **THEN** the resolved launch sets `unsetEnv: ["DEEPSEEK_API_KEY"]`

#### Scenario: Explicit instance environment wins

- **WHEN** the instance context carries an explicit `DEEPSEEK_API_KEY`, `DSH_HOME` or `PASEO_DSH_PROFILE`
- **THEN** the resolver's returned env omits those explicit values and Paseo layers the explicit environment afterwards

#### Scenario: Ambient home keeps the key

- **WHEN** an instance selects the ambient home
- **THEN** the resolved launch carries no `unsetEnv`

### Requirement: Instance defaults flow into host launches and yield to session options

The provider SHALL read `PASEO_DSH_PROFILE` and `PASEO_DSH_ISOLATE` from the launch environment and merge them under each session's `providerOptions` for host boot and session open. A per-session `profile` or `isolate` option SHALL override the instance default. Invalid env values SHALL be ignored so the built-in `web` and `auto` defaults apply.

#### Scenario: Instance defaults boot the host

- **WHEN** the launch environment carries `PASEO_DSH_PROFILE: rescue` and `PASEO_DSH_ISOLATE: off` and the catalog warm-boots the host
- **THEN** the host starts with `--profile rescue` and without an isolation patch

#### Scenario: Session option overrides the instance default

- **WHEN** the instance default profile is `rescue` and a session opens with `providerOptions.profile: web`
- **THEN** the session's host launch uses `web` while the earlier host launch used `rescue`

#### Scenario: Malformed env is ignored

- **WHEN** `PASEO_DSH_PROFILE` or `PASEO_DSH_ISOLATE` carries an unsafe profile name, an unknown isolation value, or no value
- **THEN** the provider falls back to `web` and `auto` without failing the session
