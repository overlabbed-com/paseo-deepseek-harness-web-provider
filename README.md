# Deepseek Harness — a DeepSeek Harness provider for Paseo

Drive a local [DeepSeek Harness](https://github.com/deepseek-ai) (`dsh`) web
host from [Paseo](https://paseo.sh) as a native provider. Your DSH sessions
appear in the Paseo picker. The host's own command list runs in the composer
(`/goal`, `/plan`, skills), agent presets appear as modes, and you can select
permission presets, send images and use the live model catalog. All of it
rides the same wire the DSH web UI speaks.

A community plugin from [overlabbed.com](https://overlabbed.com). Not affiliated
with or endorsed by DeepSeek.

## Requirements

- [Paseo](https://paseo.sh) `>= 0.23.3` (desktop, CLI, or Docker daemon)
- The DeepSeek Harness CLI (`dsh`) on the daemon machine's PATH, with a DSH
  home (`~/.dsh`) and at least the `web` profile materialized. Tested against
  DSH 0.4.1-alpha.1; the provider-owned runtime updates through the official
  release feed.

The provider boots its own `dsh web` host as a daemon subprocess — it does not
attach to one you started yourself. Run `paseo provider diagnostic dsh-web` to
check the launch, or read the plugin's logs (`paseo plugin logs dsh-web-provider`).

## Install

Install directly from this repository:

```bash
paseo plugin install git:overlabbed-com/paseo-deepseek-harness-web-provider
```

Or from a local clone:

```bash
git clone https://github.com/overlabbed-com/paseo-deepseek-harness-web-provider.git
paseo plugin install ./paseo-deepseek-harness-web-provider
```

Enable **Settings → Plugins** on the daemon you install into; the provider
registers as **Deepseek Harness**.

## Installation and updates

The provider registers Paseo's **Installation** section for `dsh-web`:

- **Installed version** — `inspect` runs the configured launch with
  `--version` and reports the printed version. It reports `not_installed` only
  when the launch is absent or unresolved, and fails with a descriptive error
  when a resolved executable cannot answer `--version`.
- **Update availability** — `checkForUpdates` reads the official DSH release
  feed for the active DSH Desktop channel. Missing settings or an omitted
  channel means `stable`. The provider honors `develop` when selected. It
  honors `nightly` only when the settings declare `version: "1"` and
  `updates.channelUnlocked: true`; locked or legacy nightly resolves to
  `stable`. The provider reports `unknown` with a message on malformed
  settings, an unknown channel, or an unreadable feed, and never claims
  `current`. It consults the feed only for app-bundle launches through the
  provider launcher (a valid provider-managed runtime or the installed Desktop
  app). A PATH `dsh` launch or an operator-overridden command reports `unknown`
  without fetching.
- **Official links** — `installUrl` and `updateUrl` both point to
  https://deepseek.com/harness, DeepSeek's official Harness page. DSH Desktop's
  own updater still updates the system Desktop app; the provider's Update
  action installs a separate provider-owned runtime.
- **Update action** — `installation.update` downloads the official macOS
  release artifact from the official `download.deepseek.com` feed. It verifies
  the artifact's byte size and sha512 against the feed, rejects unsafe archive
  paths, and extracts into an isolated staging directory. It validates the
  extracted bundle's `Contents/Info.plist` version and the required
  `Contents/Resources/app.asar` and `Contents/Resources/runtime`, then
  atomically activates the new version. Supported targets are macOS arm64 and
  x64; other platforms fail cleanly without writing anything. The result
  reports download, verification, extraction, validation and activation
  progress.

### Provider-owned runtime store and launcher precedence

Runtime files live under
`<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/` (default
`~/.paseo/plugin-data/dsh-web-provider/runtimes/`, never inside
`/Applications/DeepSeek Harness.app` or DSH's own runtime cache):

Paseo 0.23.3 supplies this directory to the plugin as its explicit plugin data
directory; the provider uses that value for the runtime store, usage logs,
served-commit file and stable launcher. It passes the value to host and
version-probe launches as `DSH_WEB_PLUGIN_DATA_DIR`; the tracked launcher
prefers that variable and falls back to the `PASEO_HOME` convention.

- `runtimes/<version>/DeepSeek Harness.app` — one installed version.
- `runtimes/current` — plain text file naming the active managed version.
- `runtimes/previous` — the prior managed version retained for rollback.
- `runtimes/.update.lock` — exclusive update lock.
- `runtimes/.staging-<version>-<uuid>/` — temporary download/extract staging,
  removed on success, failure or cancellation.

Both `scripts/dsh-web-host.sh --version` and host boot select the bundle in
this order:

1. an explicit `DSH_APP_BUNDLE` environment override;
2. a valid provider-managed runtime named by `runtimes/current` (the pointer
   must be a safe SemVer version name and the bundle must contain
   `Contents/Info.plist` and `Contents/Resources/app.asar`);
3. the installed `/Applications/DeepSeek Harness.app`;
4. `dsh` on PATH.

An absent or invalid managed pointer falls through with a warning on stderr
and never fails the launch. An explicit `DSH_APP_BUNDLE` override always wins
over the managed pointer, so provider-owned updates fail with a clear message
while it remains; remove the override to use the Update action. The stable
launcher stub exports `PASEO_HOME` so non-default homes resolve the same
runtime store.

### Running hosts, trust boundary, rollback and troubleshooting

- **Running hosts are never stopped or restarted by an update.** Sessions on
  a running DSH host keep that host; new host starts use the newly activated
  runtime. An update never modifies `/Applications/DeepSeek Harness.app`, DSH
  profiles, DSH settings or DSH storages.
- **Trust boundary:** the manager trusts HTTPS `download.deepseek.com` plus
  the feed's sha512 and size and the extracted bundle's plist version and
  required files. It does not perform Apple code-signature verification beyond
  those checks. The provider reads feed and channel settings from DSH Desktop's Electron
  user-data directory (`desktop/settings.json`).
- **No downgrade / equal-version adoption:** a feed older than the active
  runtime returns succeeded without downloading or changing pointers. When the
  feed equals the active version, the manager does nothing only if that version
  already runs as the valid active provider-managed runtime. An equal Desktop
  or PATH runtime triggers a download and adoption into the provider-owned
  store.
- **Rollback:** swap the validated `current` and `previous` pointer files. Both
  version directories remain after activation, and the manager prunes older
  versions only after a successful swap. Deleting `runtimes/current` falls back
  to the installed Desktop app. Rollback to an older DSH release after it has
  migrated DSH storage requires the storage backups described in the DSH
  upgrades notes.
- **Stale lock:** if a process dies mid-update, `.update.lock` can remain.
  Confirm no update process is running, then delete `.update.lock` manually.
- **Disk usage and older live hosts:** each release archive is roughly 377
  megabytes while staging exists; the manager cleans staging on every exit
  path. Each activated version keeps its extracted app bundle, and the manager
  retains the current and previous versions, so plan for two extracted runtimes
  under the store. After a successful activation, the manager prunes versions
  older than current and previous. A host still running from an older pruned
  bundle can lose its runtime symlink target, so close hosts from versions
  older than the previous one before a second later update.

## What you get

- **Native DSH sessions in Paseo** — open, resume, list, search, archive;
  subagent runs surface as subsessions; token usage comes from DSH's own
  accounting.
- **The host's command plane** — `/goal` with pause/resume/complete,
  `/plan` as a mode and a toggle, skills as composer commands, schedules
  (nine verbs), background jobs with a Stop affordance, deliverables,
  feedback, file rename, and the terminal wire.
- **Modes from the host** — DSH agent presets appear as Paseo modes
  (locked after the first turn, as DSH composes them), plus a Plan mode
  restricted consumers can pin. DSH 0.4.1's built-in names fill gaps where the
  host publishes no name (Legacy mode, Chat mode, Agent Mode, Minimal mode),
  and a recorded legacy alias reports the preset DSH actually runs.
- **Risk-gated permission presets** — DSH presets that require an explicit
  risk acknowledgement (DSH 0.4.1 marks `auto`, and its own UI also protects
  `danger-full-access`) are still selectable. Selecting one raises Paseo's
  permission card with DSH's warning text; the configure request settles
  without a DSH write, so a message send or agent close does not wait behind
  the card. The provider applies the preset only after Allow and then publishes
  the new config. Cancel leaves the current preset unchanged, and a late Allow
  never applies. The provider does not apply a stored gated preset from an
  older session on open; select it in Paseo to get the prompt.
- **Images** — native image blocks with DSH's attachment limits enforced
  before send; file attachments staged through the host's upload flow.

## Provider instances

Paseo 0.23.3 lets you configure a provider as more than one named instance.
Each DSH instance can point at a different DSH home or default profile:

| Setting | Default | Meaning |
|---|---|---|
| DSH home | ambient `~/.dsh` | An existing DSH home on the daemon machine. It holds DSH credentials, profiles and sessions; the provider never creates or deletes it. Leave empty to use the daemon's ambient home. |
| Default profile | `web` | DSH profile booted for new sessions. A per-session `profile` option overrides it. |
| Outward-row isolation | Auto-detect | `Isolate` disables DSH's outward-facing rows; `Leave profile unchanged` disables isolation. Auto-detect keeps a relay/remote-transport profile working. |

The provider does not manage DSH sign-in: sign in through DSH Desktop for the
home you point an instance at. When an instance sets a custom DSH home, the
provider removes the daemon's ambient `DEEPSEEK_API_KEY` from that instance's
launch. The chosen home's credential store then governs it; an environment
value the user sets explicitly for the instance still wins.

## Permission acknowledgement

DSH's permission catalog marks some presets as requiring a risk
acknowledgement. The provider turns that into Paseo's agent permission prompt
(`kind: "mode"`), with explicit allow and cancel actions. The configure request
settles as soon as the card is raised, without a DSH write, so a message send
or agent close does not wait behind the card. Nothing is written until the
user allows it.

- Allowing applies the preset once and publishes the new config so Paseo shows
  the effective value. DSH's permission catalog is re-read when Allow arrives,
  so the provider cannot apply a preset the host withdraws on a stale approval;
  a withdrawn preset leaves the current value in place and posts a warning
  notice.
- Cancelling (or clearing pending permissions when a new prompt supersedes
  them, an interrupt, a failed turn, or session close) resolves the card and
  leaves the current preset in place. A late Allow never applies.
- Selecting a second gated preset while a card is still open is refused with
  no second card. Selecting the preset already in effect raises no prompt and
  writes nothing.
- The warning text for Auto and Full access is DSH 0.4.1's English copy. DSH's
  interactive reviewer controls and "don't remind me" preference stay in DSH;
  Paseo has no equivalent and always asks.
- Paseo's own tool policy and permission hooks still decide whether a request
  uses the prompt, an auto-allow or an auto-deny; the provider does not bypass
  them.

## Provider options

Pass via the session config's `providerOptions`:

| Option | Default | Meaning |
|---|---|---|
| `profile` | `"web"` | Which DSH profile to boot. Any web-shaped profile works (proven live: `rescue`). |
| `patch` | auto | An extra patch-list overlay for the boot. |
| `isolate` | `"auto"` | Surface-aware isolation: the provider disables DSH's outward-facing rows unless the profile mounts a relay/remote transport (those rows are the transport there). |

These per-session values override the defaults of the provider instance the
session belongs to.

## Session controls

Paseo renders the provider's session controls from `session.config.controls`
and reads their committed values from `providerOptions`: a Plan toggle, an
Agent teams select, and a Permissions select carrying DSH's preset names and
descriptions. The provider no longer emits the deprecated `settings` array,
but still accepts it from older callers. A permission preset that DSH marks
for risk acknowledgement is routed through the permission prompt described
above; the provider settles the change without writing and applies the setting
after Allow.

## Troubleshooting

- `paseo provider diagnostic dsh-web` — resolves the `dsh` binary and version.
- `paseo plugin logs dsh-web-provider` — the daemon-side log, including the
  capability inventory each session open prints (every optional endpoint the
  host answered, so nothing degrades silently).
- The host's launch token rotates on every host restart; the provider boots
  its own host, so this only matters if you also drive the same profile from
  the DSH web UI.
- `npm run test:openspec` requires `npm ci` first. The script runs the pinned
  `@fission-ai/openspec` `2.4.2` CLI from `node_modules/.bin`; on a clean
  checkout before `npm ci` it fails with `openspec: not found` (or a shell
  `command not found`). Recover with `npm ci && npm run test:openspec`. See
  [AGENTS.md](AGENTS.md) for the OpenSpec workflow.

## Development

```bash
npm ci                 # install dependencies
npm run typecheck      # TypeScript checks
npm test               # unit suite against the fake host
npm run test:live      # real dsh web host; set DSH_WEB_LIVE_HOME for a credentialed home
```

The provider identifier is `dsh-web`; the plugin identifier is
`dsh-web-provider`.

## Automated maintenance

This repository accepts maintenance pull requests from the cluster's OpenHands
software factory. The factory picks up labeled issues and works on a
`factory/issue-<number>` branch. Factory pull requests are authored by
`tmt-homelab-factory[bot]`. Verify the author of a pull request with:

```bash
gh pr view <number> --json author
```

Each ready pull request must carry an OpenSpec change and pass the `test`,
`mutation`, `openspec` and `factory-methodology` checks. The reviewer and the
pull request author share the same bot account, so the reviewer posts a
`COMMENT` review with its verdict instead of approving its own pull request.
The exact-head review statuses and CI remain the merge gate. The
`openhands-review` label tracks review, and a watchdog merges the pull request
only when the checks pass on the exact head commit.

Factory agents and human contributors follow [AGENTS.md](AGENTS.md) for the
OpenSpec workflow, the allowed commands and the rules for a factory run. The
factory never reloads the Paseo plugin, updates the DSH runtime or deploys to
the Studio host. Those production steps stay with the operator, and a change
that needs one stays unarchived with the operator step recorded in `tasks.md`.

## Scope

This provider drives a local DSH host. The host creates and stores sessions;
the provider maps them onto Paseo's surfaces and never rebuilds Paseo's own UI
planes (settings, credentials, plugin management).

## License

Released under the Massachusetts Institute of Technology (MIT) License; see
[LICENSE](LICENSE). The DeepSeek whale icon is from the DeepSeek Harness
project under MIT; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
