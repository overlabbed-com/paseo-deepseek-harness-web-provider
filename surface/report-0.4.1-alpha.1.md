# DSH surface diff — 0.4.0-alpha.2 → 0.4.1-alpha.1

Endpoints: +3 / −3 / ~11 · Events: +0 / −0 / ~0 · Packages: +1 / −0 · **Breaking (provider seams): 0** · Reflection gaps: 1 · Compatible seam changes: 7 (5 seams)

**No structural break in a provider seam.** Reported separately below: 1 reflection gap and 7 compatible seam changes.

## Internal package versions (host packages)


| package | detail |
|---|---|
| + @deepseek-ai/dsh-deepseek-account-notifications | 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-action-cards | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-agent-preset-registry | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-agent-team | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-api-job-controller | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-api-remote-access | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-api-session-controller | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-api-settings-controller | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-api-terminal-controller | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-api-workspace-controller | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-api-workspace-files | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-app-cast | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-file-upload | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-hmr | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-product-analytics | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-remote-connection | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-connector-account | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-connectors | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-exec-host | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-office-frame-forwarding | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-plugin-manager | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-session-status | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-trajectory | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-client-ui-worktree | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-command-feedback | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-commands | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-cordis-host-runner | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-cua | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-deepseek-account | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-deepseek-chat-import | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-device-hub | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-experimental-api-speech-to-text | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-experimental-client-ui-cot-translation | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-experimental-client-ui-forge | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-experimental-liveshare | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-file-reference | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-frame-forwarding | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-goal | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-host-plugin-inventory | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-llm | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-mcp-manager | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-message-feedback | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-office-kit | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-permission-presets | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-plugin-manager | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-plugin-market | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-plugin-recommendations | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-read-aloud | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-schedule | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-session-auto-resume | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-session-reference | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-subagent | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-user-questions | 0.4.0-alpha.2 → 0.4.1-alpha.1 |
| ~ @deepseek-ai/dsh-web | 0.4.0-alpha.2 → 0.4.1-alpha.1 |

## Added endpoints


| package | detail |
|---|---|
| @deepseek-ai/dsh-deepseek-account-notifications | `accountNotifications/getNotificationContent` |
| @deepseek-ai/dsh-deepseek-account-notifications | `accountNotifications/getNotifications` |
| @deepseek-ai/dsh-deepseek-account-notifications | `accountNotifications/reportNotificationEvent` |

## Removed endpoints


| package | detail |
|---|---|
| @deepseek-ai/dsh-deepseek-account | `account/getNotificationContent` |
| @deepseek-ai/dsh-deepseek-account | `account/getNotifications` |
| @deepseek-ai/dsh-deepseek-account | `account/reportNotificationEvent` |

## Changed endpoints


| endpoint | detail |
|---|---|
| @deepseek-ai/dsh-agent-preset-registry `agentPresets/label` | `description`: "Read the display metadata for the preset a Session records." → "Read the display metadata for the Session's effective preset." |
| @deepseek-ai/dsh-agent-preset-registry `agentPresets/list` | `description`: "Read the selection roster." → "Read the selection roster, with built-ins first and each group in configured order."<br>`result.jsonSchema.additionalProperties`: true → undefined<br>`result.jsonSchema.properties`: {"presets":{"type":"array","items":{"type":"object","properties":{"id":{"type":"string","description":"Stable identifier; also the label's fallback."},"isDefault":{"type":"boolean","description":"Whether a session naming no preset composes this one."},"name":{"type":"string","description":"Display name the preset published."},"description":{"type":"string","description":"One sentence on what this preset is for."},"broken":{"type":"string","description":"Why this preset cannot compose a session; absent when it can."}},"required":["id","isDefault"],"additionalProperties":true},"description":"Every current declaration, including activation failures."}} → undefined<br>`result.jsonSchema.required`: ["presets"] → undefined<br>`result.jsonSchema.type`: "object" → undefined |
| @deepseek-ai/dsh-agent-preset-registry `agentPresets/select` | `description`: "Select a preset while no turn is running and none has started under the Session's recorded preset. A Session that records no preset stays selectable whatever turns its log holds. A Session whose log records the preset and whose Agent runs its current revision keeps its composition; nothing is logged or announced." → "Select a preset while no turn is running and none has started under the Session's recorded preset. A Session that records no preset stays selectable whatever turns its log holds. A Session whose log records the preset and whose Agent runs its current revision keeps its composition; nothing is logged or announced. A change binds the preset and emits `tools/change` before recording `agent-preset/selected` in the Session." |
| @deepseek-ai/dsh-api-session-controller `session/prompt` | `result.jsonSchema.properties.admitted`: undefined → {"type":"boolean","description":"True when the prompt bypassed the pending queue directly into step admission."} |
| @deepseek-ai/dsh-api-workspace-controller `workspace/checkResources` | `description`: "Report which of the given resources are unavailable on this Host now: a directory whose path does not resolve to an existing directory, by the rule a write applies to a new entry. The list need not be stored, so a caller can ask about the list a refused write named. The request names no Workspace, so the Host decides access on the `global` resource. The Host watches no directory: the answer describes the moment of the call." → "Report which of the given resources are unavailable on this Host now: a directory whose path does not resolve to an existing directory, by the rule a write applies to a new entry. The list need not be stored, so a caller can ask about the list a refused write named. The request names no Workspace, so the Host decides access on the `global` resource. The Host watches no directory: the answer describes the moment of the call. With an installation directory configured, the answer also names the checked directories inside it, so a surface can ask the person before it adds one."<br>`result.jsonSchema.properties.insideInstallationDirectory`: undefined → {"type":"array","items":{"type":"object","properties":{"kind":{"type":"string","const":"dir","description":"Discriminant of a directory among the kinds of {@link EnvironmentResource}."},"path":{"type":"string","description":"Physical absolute directory: the `fs.realpath` of the path given when the resource was added."}},"required":["kind","path"],"additionalProperties":true},"description":"The checked directories that are the Host's configured installation directory or below it, in the order they were given; omitted while the Host has no installation directory configured."} |
| @deepseek-ai/dsh-api-workspace-controller `workspace/create` | `description`: "Create or idempotently resolve one Workspace over an existing directory." → "Create or idempotently resolve one Workspace over an existing directory. A directory inside the configured installation directory that is not yet a Workspace is refused as `workspace/installation-directory` unless the request accepts it."<br>`parameters[0].jsonSchema.properties.acceptInstallationDirectory`: undefined → {"type":"boolean","description":"Create the Workspace although its directory is inside the Host's configured installation directory, instead of refusing the request as `workspace/installation-directory`."} |
| @deepseek-ai/dsh-api-workspace-controller `workspace/updateEnvironment` | `description`: "Replace the resources of one saved environment with a complete list, the main directory first. Each resource names its `kind`; a directory is the only kind. An unknown environment is refused as `workspace/environment-not-found`, and a list that is empty, repeats a directory, or names a new entry that is not an existing directory as `workspace/environment-resources-invalid`." → "Replace the resources of one saved environment with a complete list, the main directory first. Each resource names its `kind`; a directory is the only kind. An unknown environment is refused as `workspace/environment-not-found`, and a list that is empty, repeats a directory, or names a new entry that is not an existing directory as `workspace/environment-resources-invalid`. A list that adds a directory inside the configured installation directory is refused as `workspace/installation-directory` unless the request accepts it."<br>`parameters[0].jsonSchema.properties.acceptInstallationDirectory`: undefined → {"type":"boolean","description":"Store the list although it adds a directory inside the Host's configured installation directory, instead of refusing the request as `workspace/installation-directory`."} |
| @deepseek-ai/dsh-client-ui-office-frame-forwarding `officePreview/availability` | `description`: "Report whether documents of the connected workspace render natively on this Host." → "Report native preview support on this Host independently of where the file resides."<br>`result.jsonSchema.properties.local.description`: "True when a native Kit runtime, Desktop frame forwarding, and the workspace files share this Host." → "True when the Host supports native Kit preview and frame forwarding for local or remote files." |
| @deepseek-ai/dsh-client-ui-office-frame-forwarding `officePreview/open` | `description`: "Open a Session file, or reattach the document already bound to this view." → "Open a Session file, or reattach the document already bound to this view. Queue wait, file access, engine startup, and channel attachment share the Host's operation deadline."<br>`parameters[1].jsonSchema.properties.hostId`: undefined → {"type":"string","description":"Non-local execution host identifier; omit for the local filesystem."}<br>`parameters[1].jsonSchema.properties.path.description`: "Absolute path or path relative to the Session workspace root." → "Absolute file path on the addressed execution host (or the local filesystem)." |
| @deepseek-ai/dsh-office-kit `officeKit/render` | `description`: "Read and convert one Office file using the Session's ordinary filesystem authorization." → "Read and convert one Office file using the Session's authorized execution-host roots. Remote authorization and the admitted source read each have a timeout independent of conversion."<br>`parameters[1].jsonSchema.additionalProperties`: undefined → true<br>`parameters[1].jsonSchema.properties`: undefined → {"hostId":{"type":"string","description":"Non-local execution host identifier; omit for the local filesystem."},"path":{"type":"string","description":"Absolute path on `hostId` (or relative to `options.baseFile` for `readBytes`)."}}<br>`parameters[1].jsonSchema.required`: undefined → ["path"]<br>`parameters[1].jsonSchema.type`: "string" → "object"<br>`parameters[1].name`: "path" → "location"<br>`parameters[1].typeSymbol`: "@deepseek-ai/dsh-office-kit#officeKit/render:path" → "@deepseek-ai/dsh-api-workspace-files/types#WorkspaceLocation" |
| @deepseek-ai/dsh-permission-presets `permissionPresets/catalog` | `result.jsonSchema.properties.defaultOptions.description`: "Configured presets eligible as defaults for future sessions." → "Currently available presets eligible as defaults for future sessions."<br>`result.jsonSchema.properties.defaultOptions.items.properties.requiresConfirmation`: undefined → {"type":"boolean","const":true,"description":"Present on a preset that a user may select only after acknowledging its risk. A client without a warning to show for it does not offer the preset."}<br>`result.jsonSchema.properties.options.items.properties.requiresConfirmation`: undefined → {"type":"boolean","const":true,"description":"Present on a preset that a user may select only after acknowledging its risk. A client without a warning to show for it does not offer the preset."} |

## Events

_none_

## Breaking against provider seams

_none_

## Reflection gaps (provider seams, not breaking)


| endpoint | detail |
|---|---|
| @deepseek-ai/dsh-agent-preset-registry `agentPresets/list` | result.jsonSchema emptied while result.typeSymbol stayed `@deepseek-ai/dsh-agent-preset-registry/types#AgentPresetRoster` — lost paths: `result.jsonSchema.additionalProperties`, `result.jsonSchema.properties`, `result.jsonSchema.required`, `result.jsonSchema.type` |

## Compatible seam changes (not breaking)


| endpoint | detail |
|---|---|
| @deepseek-ai/dsh-agent-preset-registry `agentPresets/label` | description: `description` |
| @deepseek-ai/dsh-agent-preset-registry `agentPresets/list` | description: `description` |
| @deepseek-ai/dsh-agent-preset-registry `agentPresets/select` | description: `description` |
| @deepseek-ai/dsh-permission-presets `permissionPresets/catalog` | description: `result.jsonSchema.properties.defaultOptions.description`<br>optional-result-property: `result.jsonSchema.properties.defaultOptions.items.properties.requiresConfirmation`<br>optional-result-property: `result.jsonSchema.properties.options.items.properties.requiresConfirmation` |
| @deepseek-ai/dsh-api-session-controller `session/prompt` | optional-result-property: `result.jsonSchema.properties.admitted` |
