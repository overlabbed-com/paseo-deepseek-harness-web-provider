# Spec Delta

## Purpose

Define which host a `dsh-web` catalog request reads when the provider
connection already runs a host for open sessions.

## ADDED Requirements

### Requirement: Catalog requests reuse the connection's running host

When a catalog request arrives and this provider connection already runs a
live DSH host, the provider SHALL read the catalog from that host. It SHALL
start an optionless host only when the connection has no live host. A catalog
request after an option-bearing session opens SHALL NOT fail because the
request itself carries no provider options.

#### Scenario: Reload reopens a session before the catalog warm

- **WHEN** a session opened with `providerOptions: { isolate: false }` is live and the daemon requests the catalog
- **THEN** the catalog event returns the host's models and modes (including `plan`) without a `request.failed` reply

#### Scenario: No host is running yet

- **WHEN** the catalog is requested on a connection that has no live host
- **THEN** the provider starts its optionless host as before and returns its catalog
