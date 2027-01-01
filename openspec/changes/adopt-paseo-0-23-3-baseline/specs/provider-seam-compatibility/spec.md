# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: Paseo 0.23.2 baseline and unchanged verbs`
- TO: `### Requirement: Paseo 0.23.3 baseline and unchanged verbs`

## MODIFIED Requirements

### Requirement: Paseo 0.23.3 baseline and unchanged verbs

The provider SHALL declare Paseo `>= 0.23.3` in its plugin manifest, build against `@getpaseo/plugin` `^0.23.3`, report `0.23.3` as its inbound contract version, and keep the same 13 `ProviderInput` verbs and capability list. It SHALL NOT add a provider verb.

#### Scenario: Manifest and package declare the baseline

- **WHEN** the provider declares its Paseo baseline
- **THEN** the plugin manifest requires Paseo `>= 0.23.3`, `package.json` requires `@getpaseo/plugin` `^0.23.3`, and the inbound contract version is `0.23.3`

#### Scenario: ProviderInput still has 13 verbs

- **WHEN** the provider declares its inbound verbs
- **THEN** they match the 13 verbs in Paseo's `ProviderInput` union, keep `request.cancel`, and add no new verb

#### Scenario: Capability list is unchanged

- **WHEN** the provider advertises its capabilities
- **THEN** the list stays the same, and the provider does not advertise the new Paseo surroundings as capabilities
