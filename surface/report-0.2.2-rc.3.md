# DSH surface diff — null → 0.2.2-rc.3

Endpoints: +224 / −0 / ~0 · Events: +38 / −0 / ~0 · Packages: +39 / −0 · **Breaking (provider seams): 0**

## Notes

- Method/package counts are counted from what the release actually carries; they drift between releases and are never hardcoded.
- Baseline run: no previous snapshot existed, so every endpoint counts as added.
- The 0.2.2-rc.2 memory figure of 42 services / 223 endpoints predates this toolchain and was never reproducible; rc.3 counts above are the measured ground truth. The count drift between rc.2 and rc.3 is exactly why the watcher exists.

## Added endpoints


| package | detail |
|---|---|
| @deepseek-ai/dsh-action-cards | `actionCards/act` |
| @deepseek-ai/dsh-agent-preset-registry | `agentPresets/list` |
| @deepseek-ai/dsh-agent-preset-registry | `agentPresets/read` |
| @deepseek-ai/dsh-agent-preset-registry | `agentPresets/select` |
| @deepseek-ai/dsh-agent-team | `agentTeams/setEnabled` |
| @deepseek-ai/dsh-api-job-controller | `job/follow` |
| @deepseek-ai/dsh-api-job-controller | `job/kill` |
| @deepseek-ai/dsh-api-job-controller | `job/list` |
| @deepseek-ai/dsh-api-remote-access | `remoteAccess/follow` |
| @deepseek-ai/dsh-api-session-controller | `fileReferences/list` |
| @deepseek-ai/dsh-api-session-controller | `session/attachment` |
| @deepseek-ai/dsh-api-session-controller | `session/canOpenWorkspacePath` |
| @deepseek-ai/dsh-api-session-controller | `session/cancel` |
| @deepseek-ai/dsh-api-session-controller | `session/control` |
| @deepseek-ai/dsh-api-session-controller | `session/create` |
| @deepseek-ai/dsh-api-session-controller | `session/events` |
| @deepseek-ai/dsh-api-session-controller | `session/follow` |
| @deepseek-ai/dsh-api-session-controller | `session/fork` |
| @deepseek-ai/dsh-api-session-controller | `session/initializeDefaultModel` |
| @deepseek-ai/dsh-api-session-controller | `session/list` |
| @deepseek-ai/dsh-api-session-controller | `session/modelCatalog` |
| @deepseek-ai/dsh-api-session-controller | `session/observeEvent` |
| @deepseek-ai/dsh-api-session-controller | `session/observeProjections` |
| @deepseek-ai/dsh-api-session-controller | `session/observeState` |
| @deepseek-ai/dsh-api-session-controller | `session/openWorkspacePath` |
| @deepseek-ai/dsh-api-session-controller | `session/page` |
| @deepseek-ai/dsh-api-session-controller | `session/projections` |
| @deepseek-ai/dsh-api-session-controller | `session/prompt` |
| @deepseek-ai/dsh-api-session-controller | `session/rename` |
| @deepseek-ai/dsh-api-session-controller | `session/search` |
| @deepseek-ai/dsh-api-session-controller | `session/selectModel` |
| @deepseek-ai/dsh-api-session-controller | `session/state` |
| @deepseek-ai/dsh-api-session-controller | `session/updateQueue` |
| @deepseek-ai/dsh-api-session-controller | `session/wait` |
| @deepseek-ai/dsh-api-session-controller | `session/workspacePathApplications` |
| @deepseek-ai/dsh-api-session-controller | `skills/list` |
| @deepseek-ai/dsh-api-settings-controller | `credentials/describe` |
| @deepseek-ai/dsh-api-settings-controller | `credentials/set` |
| @deepseek-ai/dsh-api-settings-controller | `credentials/unset` |
| @deepseek-ai/dsh-api-settings-controller | `settings/describe` |
| @deepseek-ai/dsh-api-settings-controller | `settings/mutate` |
| @deepseek-ai/dsh-api-settings-controller | `settings/openSettingsDocument` |
| @deepseek-ai/dsh-api-settings-controller | `settings/replace` |
| @deepseek-ai/dsh-api-settings-controller | `settings/update` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/attach` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/close` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/create` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/environment` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/list` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/rename` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/retain` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/shells` |
| @deepseek-ai/dsh-api-terminal-controller | `terminal/watch` |
| @deepseek-ai/dsh-api-workspace-controller | `directoryPicker/createDirectory` |
| @deepseek-ai/dsh-api-workspace-controller | `directoryPicker/list` |
| @deepseek-ai/dsh-api-workspace-controller | `directoryPicker/pick` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/archiveSession` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/create` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/delete` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/follow` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/initializeDefault` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/insertBefore` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/insertSessionBefore` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/pinSession` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/rename` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/unarchiveSession` |
| @deepseek-ai/dsh-api-workspace-controller | `workspace/unpinSession` |
| @deepseek-ai/dsh-api-workspace-files | `workspaceFiles/changes` |
| @deepseek-ai/dsh-api-workspace-files | `workspaceFiles/list` |
| @deepseek-ai/dsh-api-workspace-files | `workspaceFiles/read` |
| @deepseek-ai/dsh-api-workspace-files | `workspaceFiles/readBytes` |
| @deepseek-ai/dsh-api-workspace-files | `workspaceFiles/search` |
| @deepseek-ai/dsh-api-workspace-files | `workspaceFiles/stat` |
| @deepseek-ai/dsh-client-file-upload | `fileUploads/upload` |
| @deepseek-ai/dsh-client-product-analytics | `productAnalytics/enabled` |
| @deepseek-ai/dsh-client-product-analytics | `productAnalytics/report` |
| @deepseek-ai/dsh-client-product-analytics | `productAnalytics/watchPolicy` |
| @deepseek-ai/dsh-client-ui-plugin-manager | `pluginRegistryProbe/fastest` |
| @deepseek-ai/dsh-client-ui-trajectory | `toolResults/watch` |
| @deepseek-ai/dsh-command-feedback | `sessionFeedback/record` |
| @deepseek-ai/dsh-commands | `commands/execute` |
| @deepseek-ai/dsh-commands | `commands/list` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/getClientCode` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/inventory` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/invoke` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/reportClientGuardFailure` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/reportRenderFailure` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/resolveInspectQuery` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/resolveRequestRun` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/runHostHalf` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/settleUserRun` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/stopFromPanel` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/syncInspectManifest` |
| @deepseek-ai/dsh-cordis-host-runner | `dynamicCordisRunner/undefineFromPanel` |
| @deepseek-ai/dsh-cua | `cuaAccess/applicationIcons` |
| @deepseek-ai/dsh-cua | `cuaAccess/applications` |
| @deepseek-ai/dsh-cua | `cuaAccess/enablePersistentPtc` |
| @deepseek-ai/dsh-cua | `cuaAccess/openSettings` |
| @deepseek-ai/dsh-cua | `cuaAccess/ptcConfiguration` |
| @deepseek-ai/dsh-cua | `cuaAccess/requestPermission` |
| @deepseek-ai/dsh-cua | `cuaAccess/retryApproval` |
| @deepseek-ai/dsh-cua | `cuaAccess/revoke` |
| @deepseek-ai/dsh-cua | `cuaAccess/systemStatus` |
| @deepseek-ai/dsh-deepseek-account | `account/cancelSignIn` |
| @deepseek-ai/dsh-deepseek-account | `account/getBalance` |
| @deepseek-ai/dsh-deepseek-account | `account/getNotificationContent` |
| @deepseek-ai/dsh-deepseek-account | `account/getNotifications` |
| @deepseek-ai/dsh-deepseek-account | `account/getProfile` |
| @deepseek-ai/dsh-deepseek-account | `account/getState` |
| @deepseek-ai/dsh-deepseek-account | `account/hasRunningAccountTasks` |
| @deepseek-ai/dsh-deepseek-account | `account/reportNotificationEvent` |
| @deepseek-ai/dsh-deepseek-account | `account/signOut` |
| @deepseek-ai/dsh-deepseek-account | `account/startSignIn` |
| @deepseek-ai/dsh-deepseek-account | `account/watch` |
| @deepseek-ai/dsh-deepseek-account | `account/watchExpiry` |
| @deepseek-ai/dsh-deepseek-chat-import | `deepseekChatImport/limits` |
| @deepseek-ai/dsh-experimental-api-speech-to-text | `speech/cancelPreparation` |
| @deepseek-ai/dsh-experimental-api-speech-to-text | `speech/catalog` |
| @deepseek-ai/dsh-experimental-api-speech-to-text | `speech/configure` |
| @deepseek-ai/dsh-experimental-api-speech-to-text | `speech/follow` |
| @deepseek-ai/dsh-experimental-api-speech-to-text | `speech/prepare` |
| @deepseek-ai/dsh-experimental-api-speech-to-text | `speech/transcribe` |
| @deepseek-ai/dsh-experimental-client-ui-cot-translation | `cotTranslation/limits` |
| @deepseek-ai/dsh-experimental-client-ui-cot-translation | `cotTranslation/translate` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/branches` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/cancelWorktree` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestChecks` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestCommits` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestDiff` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestReview` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestReviewWrite` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestStates` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestText` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/changeRequestViewed` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/continueInProject` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/diffBases` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/dismiss` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/follow` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/localCommits` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/localDiff` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/localText` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/markReady` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/merge` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/refresh` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/requestReviews` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/requestWorktree` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/rerunChecks` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/restoreWorktree` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/retryWorktree` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/reviewerCandidates` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/setFileViewed` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/stopCreation` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/submitReview` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/track` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/updateBranch` |
| @deepseek-ai/dsh-experimental-client-ui-forge | `forgePanel/worktreeCleanup` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/addSessions` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/audit` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/capabilities` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/create` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/identity` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/list` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/relay` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/setCapabilities` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/setRelay` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/stop` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/testPublish` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/testRelay` |
| @deepseek-ai/dsh-experimental-liveshare | `liveshareShares/updatePermissions` |
| @deepseek-ai/dsh-goal | `goals/clear` |
| @deepseek-ai/dsh-goal | `goals/complete` |
| @deepseek-ai/dsh-goal | `goals/create` |
| @deepseek-ai/dsh-goal | `goals/edit` |
| @deepseek-ai/dsh-goal | `goals/get` |
| @deepseek-ai/dsh-goal | `goals/pause` |
| @deepseek-ai/dsh-goal | `goals/resume` |
| @deepseek-ai/dsh-host-plugin-inventory | `pluginInventory/list` |
| @deepseek-ai/dsh-llm | `llm/discoverModels` |
| @deepseek-ai/dsh-llm | `llm/listConfigurableProviders` |
| @deepseek-ai/dsh-llm | `llm/listProviders` |
| @deepseek-ai/dsh-mcp-manager | `mcpManager/probe` |
| @deepseek-ai/dsh-mcp-manager | `mcpManager/restart` |
| @deepseek-ai/dsh-mcp-manager | `mcpManager/watch` |
| @deepseek-ai/dsh-message-feedback | `messageFeedback/delete` |
| @deepseek-ai/dsh-message-feedback | `messageFeedback/list` |
| @deepseek-ai/dsh-message-feedback | `messageFeedback/put` |
| @deepseek-ai/dsh-office-kit | `officeKit/generation` |
| @deepseek-ai/dsh-office-kit | `officeKit/render` |
| @deepseek-ai/dsh-permission-presets | `permissionPresets/catalog` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/cancelInstall` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/inspect` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/installBundle` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/listBundles` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/listPlugins` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/listVersionExemptions` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/listVersions` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/readBundleDetail` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/registries` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/removeBundle` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/setBundleEnabled` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/setPluginEnabled` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/setVersionExemption` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/updateBundle` |
| @deepseek-ai/dsh-plugin-manager | `pluginManager/waitForInstall` |
| @deepseek-ai/dsh-plugin-market | `pluginMarket/listIndexes` |
| @deepseek-ai/dsh-plugin-market | `pluginMarket/readEntryDetail` |
| @deepseek-ai/dsh-plugin-market | `pluginMarket/search` |
| @deepseek-ai/dsh-plugin-market | `pluginMarket/setIndexes` |
| @deepseek-ai/dsh-plugin-recommendations | `pluginRecommendations/describe` |
| @deepseek-ai/dsh-schedule | `schedule/catalog` |
| @deepseek-ai/dsh-schedule | `schedule/create` |
| @deepseek-ai/dsh-schedule | `schedule/deleteInactive` |
| @deepseek-ai/dsh-schedule | `schedule/deliveryLimits` |
| @deepseek-ai/dsh-schedule | `schedule/edit` |
| @deepseek-ai/dsh-schedule | `schedule/history` |
| @deepseek-ai/dsh-schedule | `schedule/list` |
| @deepseek-ai/dsh-schedule | `schedule/run` |
| @deepseek-ai/dsh-schedule | `schedule/view` |
| @deepseek-ai/dsh-session-reference | `sessionReferenceResolver/candidates` |
| @deepseek-ai/dsh-subagent | `subagents/interruptByUser` |
| @deepseek-ai/dsh-subagent | `subagents/prompt` |
| @deepseek-ai/dsh-user-questions | `userQuestions/answer` |
| @deepseek-ai/dsh-user-questions | `userQuestions/attachWait` |
| @deepseek-ai/dsh-web | `web/listProviders` |

## Removed endpoints

_none_

## Changed endpoints

_none_

## Events


| change | detail |
|---|---|
| + @deepseek-ai/dsh-agent-preset-registry | `agent-preset/selected` |
| + @deepseek-ai/dsh-api-session-controller | `api-session/activity` |
| + @deepseek-ai/dsh-api-session-controller | `api-session/added` |
| + @deepseek-ai/dsh-api-session-controller | `api-session/error` |
| + @deepseek-ai/dsh-api-session-controller | `api-session/removed` |
| + @deepseek-ai/dsh-api-session-controller | `api-session/status` |
| + @deepseek-ai/dsh-commands | `commands/change` |
| + @deepseek-ai/dsh-cordis-host-runner | `cordis/dynamic-package` |
| + @deepseek-ai/dsh-cordis-host-runner | `cordis/dynamic-retract` |
| + @deepseek-ai/dsh-cordis-host-runner | `cordis/inspect-query` |
| + @deepseek-ai/dsh-cordis-host-runner | `cordis/inspect-query-resolved` |
| + @deepseek-ai/dsh-cordis-host-runner | `cordis/request-run` |
| + @deepseek-ai/dsh-cordis-host-runner | `cordis/request-run-resolved` |
| + @deepseek-ai/dsh-deepseek-account | `deepseek-account/model-sign-in-required` |
| + @deepseek-ai/dsh-deepseek-account | `deepseek-account/session-expired` |
| + @deepseek-ai/dsh-deepseek-account | `deepseek-account/signed-out` |
| + @deepseek-ai/dsh-goal | `goal/activation-changed` |
| + @deepseek-ai/dsh-goal | `goal/changed` |
| + @deepseek-ai/dsh-llm | `llm/adapters-updated` |
| + @deepseek-ai/dsh-llm | `llm/models-updated` |
| + @deepseek-ai/dsh-llm | `llm/stream` |
| + @deepseek-ai/dsh-mcp-manager | `mcp-manager/status` |
| + @deepseek-ai/dsh-message-feedback | `feedback/committed` |
| + @deepseek-ai/dsh-permission-presets | `permission-presets/catalog-changed` |
| + @deepseek-ai/dsh-plugin-manager | `plugin-manager/changed` |
| + @deepseek-ai/dsh-plugin-manager | `plugin-manager/install-log` |
| + @deepseek-ai/dsh-plugin-manager | `plugin-manager/install-state` |
| + @deepseek-ai/dsh-plugin-manager | `plugin-manager/operation` |
| + @deepseek-ai/dsh-plugin-manager | `plugin-manager/update-state` |
| + @deepseek-ai/dsh-plugin-market | `plugin-market/changed` |
| + @deepseek-ai/dsh-schedule | `schedule/changed` |
| + @deepseek-ai/dsh-schedule | `schedule/resolve-agent` |
| + @deepseek-ai/dsh-subagent | `subagent/end` |
| + @deepseek-ai/dsh-subagent | `subagent/provider-added` |
| + @deepseek-ai/dsh-subagent | `subagent/provider-removed` |
| + @deepseek-ai/dsh-subagent | `subagent/start` |
| + @deepseek-ai/dsh-user-questions | `user-questions/request` |
| + @deepseek-ai/dsh-web | `web/providers-changed` |

## Breaking against provider seams

_none_
