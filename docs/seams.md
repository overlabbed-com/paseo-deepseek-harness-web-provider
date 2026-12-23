# The provider's seam surface

This provider sits between two contracts it does not own. Paseo sends it verbs;
it translates each one into a DSH wire seam and translates the answer back. A
seam is one of those translated edges, and this document is the map of all of
them: which exist, who defines each one, where the code sits, and which audit
covers it.

It exists because the numbers were being rediscovered every time. Paseo's own
API grew to 326 methods, and reporting that figure as "the seams" answers the
wrong question — those are the edges on the far side of the bridge. The near
side is this document.

## The three surfaces

| Surface | Direction | Count | Defined by |
| --- | --- | --- | --- |
| Paseo → provider | Paseo calls in | 31 verbs | Paseo for 13, this provider for 18 |
| provider → DSH | the provider calls out | 41 wire routes | DSH's descriptor table + the internal gateway events |
| provider → Paseo | the provider pushes back | events and frames | this provider |

## Surface 1 — the 31 verbs Paseo sends

`dispatch()` in `server/provider.ts` is the single entry point. Its `case` labels
are the complete set.

### Thirteen with a Paseo contract

Paseo's plugin SDK (software development kit) declares these in
`@getpaseo/plugin`, in the `ProviderInput` union of `dist/server/provider.d.ts`. A change on Paseo's side meets a compile
error here, which is the property worth having.

| Verb | What it carries |
| --- | --- |
| `catalog` | the model and mode list Paseo renders |
| `sessions` | list and search agent history |
| `session.open` | start an agent: config, persistence, replay choice |
| `session.prompt` | admit one prompt |
| `session.interrupt` | cancel the running turn |
| `session.close` | end it |
| `session.archive` | hide it |
| `session.unarchive` | show it again |
| `session.configure` | change model, mode, or effort mid-session |
| `session.permission` | answer a permission request |
| `session.revert` | rewind |
| `session.can_stop_runtime` | whether the daemon may stop this agent |
| `request.cancel` | stop work for a request Paseo stopped waiting for; this provider does not advertise the capability, so Paseo does not send it and the handler is a no-op |

### Eighteen with no contract

The nine `schedule.*` and the nine `terminal.*` verbs have no entry in that
union. The provider widens the type locally with restated shapes so the case
labels compile, and until this document existed nothing checked those shapes
against anything.

| Family | Verbs |
| --- | --- |
| `schedule.*` | `catalog`, `list`, `view`, `create`, `edit`, `run`, `history`, `deliveryLimits`, `deleteInactive` |
| `terminal.*` | `attach`, `close`, `create`, `environment`, `list`, `rename`, `retain`, `shells`, `watch` |

These eighteen are inert today, and the code says so in three places
(`server/provider.ts:842`, `:870`, `:892`): Paseo's `ProviderInput` union cannot
send them, and neither can this plugin's own client panel. They exist so the
verbs are ready the moment Paseo's union grows.

That makes the missing contract latent rather than active, which is worth
separating. When Paseo can send one, a renamed field will read as `undefined`,
the feature will half-work, and nothing will name the field. That is the same
silent-degradation shape that hid a broken model catalog for a day, one layer
closer to the user — it just has not had its first chance to happen.

The provider now owns a declared contract for all eighteen and validates each
one where it enters `dispatch()`, so a malformed payload fails with the verb and
the field named. The declaration and its conformance tests live in
`server/internal/inbound.ts`.

## Surface 2 — the 41 seams the provider sends to DSH

Thirty-three are request and response, opened with `wire.call`. Eight are
streams, opened with `wire.open`. `provider-seams.json` is the machine-readable
copy of this map and the seam gate reads it; regenerate it with
`node tools/surface/provider-seams.mjs` rather than editing it.

| Namespace | Seams | Owner |
| --- | --- | --- |
| `session` | 14 | `internal/session.ts`, `provider.ts` |
| `terminal` | 5 | `terminal-panel.ts`, `provider.ts` |
| `agentPresets` | 4 | `internal/session.ts`, `provider.ts` |
| `job` | 3 | `internal/jobs.ts` |
| `commands` | 2 | `internal/session.ts` |
| `permissionPresets` | 2 | `internal/session.ts` |
| `$events` (`$events`, `$events/result`) | 2 | `provider.ts` |
| `actionCards`, `agentTeams`, `fileUploads`, `goals`, `models`, `schedule`, `skills`, `subagents`, `workspace` | 1 each | as named in the JSON |

Streams: `session/follow`, `workspace/follow`, `job/follow`, `job/list`,
`session/observeProjections`, `terminal/attach`, `terminal/watch`, `$events`.

DSH 0.4.0-alpha.1 adoption: `agentPresets/label` (called by
`internal/session.ts` when a recorded preset is absent from the filtered
roster) and `session/resumeQueue` (called once when an adopted idle Session
still has queued or pending input) are listed in `provider-seams.json`.
Removed endpoints (`session/page`, `execHostOption/*` removed methods and the
old `forgePanel` worktree methods) are absent from the inventory.

The two `$`-prefixed names (`$events`, `$events/result`) are internal routes, not
typert host methods: they ride the gateway's own event channel and no DSH package
publishes a descriptor for them. The scanner (`tools/surface/lib/seams.mjs`)
matches `$`-prefixed route names too, so both are in `provider-seams.json`
(41 methods: 39 DSH methods plus these two internal routes) and a rename of
either is flagged like any other seam.

### One seam is a deliberate fallback

`session/modelCatalog` is called only after `models/catalog` fails, and the call
line carries a `seam-fallback:` label that the pre-upgrade seam gate reads. DSH
0.3.0-rc.1 moved the catalog to `models/catalog`. The older name appeared
in 0.2.2-rc.5's client bundle and no host mounted it, so the fallback is
defensive rather than a rollback guarantee.

## Surface 3 — what the provider pushes back to Paseo

Events are emitted through `emit()`. Stream frames are consumed through
`acceptFrame()` and the projection folds under `server/internal/folds/`. This
surface has no external contract document. Its shape comes from the Paseo
event types. That is why a release which renamed the action-card identity inside
a *frame* broke card buttons without changing any verb on Surface 1.

## Re-deriving the numbers

A map that cannot be re-measured rots. Each figure above comes from one command:

```sh
# Surface 1 — the verbs the provider handles. Count inside the switch body, not by
# indentation: an indentation-anchored pattern misses a case nested one level deeper,
# and `[a-zA-Z.]+` silently drops every verb with an underscore in it
# (`session.can_stop_runtime`). Both errors undercounted this table by one before.

# Surface 1 — how many of those have a Paseo type contract
#   read `export type ProviderInput` in node_modules/@getpaseo/plugin/dist/server/provider.d.ts
#   and count its `type: "…"` members

# Surface 2 — the seams the provider sends, by transport
grep -rhoE 'wire\.call\(\s*"[^"]+"' server/ --include="*.ts" | grep -v '\.test\.' | sort -u | wc -l
grep -rhoE 'wire\.open\(\s*"[^"]+"' server/ --include="*.ts" | grep -v '\.test\.' | sort -u | wc -l

# Surface 2 — the machine baseline the seam gate reads
node -e 'console.log(Object.keys(require("./provider-seams.json").methods).length)'
```

The two transport greps are line-based and miss a call whose method name sits on
the following line; the `wire.call(` and `wire.open(` forms both appear that way
in this codebase. Count with a multi-line matcher when the numbers matter, and
treat a grep total that disagrees with `provider-seams.json` as an artefact of
the instrument until proven otherwise.
