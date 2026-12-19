# DSH surface diff — 0.3.0-rc.2 → 0.3.0-rc.3

Endpoints: +2 / −0 / ~1 · Events: +0 / −0 / ~0 · Packages: +0 / −0 · **Breaking (provider seams): 0**

## Notes

- Method/package counts are counted from what the release actually carries; they drift between releases and are never hardcoded.
- Compared against committed snapshot 0.3.0-rc.2.
- The 0.2.2-rc.2 memory figure of 42 services / 223 endpoints predates this toolchain and was never reproducible; rc.3 counts above are the measured ground truth. The count drift between rc.2 and rc.3 is exactly why the watcher exists.

## Internal package versions (host packages)


| package | detail |
|---|---|
| + @deepseek-ai/dsh-action-cards | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-agent-preset-registry | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-agent-team | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-api-job-controller | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-api-remote-access | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-api-session-controller | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-api-settings-controller | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-api-terminal-controller | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-api-workspace-controller | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-api-workspace-files | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-app-cast | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-file-upload | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-hmr | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-product-analytics | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-remote-connection | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-ui-connector-account | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-ui-connectors | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-ui-exec-host | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-ui-office-frame-forwarding | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-ui-plugin-manager | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-ui-session-status | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-client-ui-trajectory | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-command-feedback | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-commands | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-cordis-host-runner | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-cua | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-deepseek-account | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-deepseek-chat-import | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-device-hub | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-experimental-api-speech-to-text | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-experimental-client-ui-cot-translation | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-experimental-client-ui-forge | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-experimental-liveshare | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-file-reference | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-frame-forwarding | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-goal | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-host-plugin-inventory | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-llm | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-mcp-manager | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-message-feedback | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-office-kit | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-permission-presets | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-plugin-manager | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-plugin-market | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-plugin-recommendations | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-read-aloud | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-schedule | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-session-auto-resume | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-session-reference | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-subagent | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-user-questions | 0.3.0-rc.3 |
| + @deepseek-ai/dsh-web | 0.3.0-rc.3 |

## Added endpoints


| package | detail |
|---|---|
| @deepseek-ai/dsh-user-questions | `userQuestions/holdTimeout` |
| @deepseek-ai/dsh-user-questions | `userQuestions/watchTimeout` |

## Removed endpoints

_none_

## Changed endpoints


| endpoint | detail |
|---|---|
| @deepseek-ai/dsh-app-cast `appCast/events` | `result.jsonSchema.items`: {"type":"object","properties":{"id":{"type":"string"},"active":{"type":"boolean"},"status":{"type":"string","enum":["failed","starting","streaming"]},"window":{"type":"object","properties":{"appName":{"type":"string","description":"Application name from the CUA authorization that admitted the operation."},"title":{"type":"string","description":"Window title that the helper reads when capture starts."},"width":{"type":"number"},"height":{"type":"number"}},"required":["appName","title","width","height"],"additionalProperties":true},"media":{"type":"object","properties":{"rx":{"type":"string","description":"Desktop frame-forwarding receive channel carrying the capture."}},"required":["rx"],"additionalProperties":true},"failure":{"type":"object","properties":{"code":{"type":"string","enum":["screen-recording-required","capture-unavailable","capture-failed"]},"detail":{"type":"string","description":"Credential-free native diagnostic."}},"required":["code"],"additionalProperties":true}},"required":["id","active","status"],"additionalProperties":true} → undefined<br>`result.jsonSchema.type`: "array" → undefined |

## Events

_none_

## Breaking against provider seams

_none_
