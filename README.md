# Deepseek Harness — a DeepSeek Harness provider for Paseo

Drive a local [DeepSeek Harness](https://github.com/deepseek-ai) (`dsh`) web
host from [Paseo](https://paseo.sh) as a native provider: your DSH sessions in
the Paseo picker, the host's own command list in the composer (`/goal`,
`/plan`, skills), agent presets as modes, permission presets, images, and the
host's live model catalog — over the same wire the DSH web UI speaks.

A community plugin from [overlabbed.com](https://overlabbed.com). Not affiliated
with or endorsed by DeepSeek.

## Requirements

- [Paseo](https://paseo.sh) `>= 0.17.0` (desktop, CLI, or Docker daemon)
- The DeepSeek Harness CLI (`dsh`) on the daemon machine's PATH, with a DSH
  home (`~/.dsh`) and at least the `web` profile materialized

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
  channel means `stable`; `develop` is honored when selected; `nightly` is
  honored only when the settings declare `version: "1"` and
  `updates.channelUnlocked: true` (locked or legacy nightly resolves to
  `stable`). Malformed settings, an unknown channel, or a feed that cannot be
  read reports `unknown` with a message and never claims `current`. The feed is
  consulted only for app-bundle launches through the provider launcher (a
  valid provider-managed runtime or the installed Desktop app); a PATH `dsh`
  launch or an operator-overridden command reports `unknown` without fetching.
- **Official links** — `installUrl` and `updateUrl` both point to
  https://deepseek.com/harness, DeepSeek's official Harness page. DSH Desktop's
  own updater still updates the system Desktop app; the provider's Update
  action installs a separate provider-owned runtime.
- **Update action** — `installation.update` downloads the official macOS
  release artifact from the official `download.deepseek.com` feed, verifies
  its byte size and sha512 against the feed, rejects unsafe archive paths,
  extracts into an isolated staging directory, validates the extracted bundle's
  `Contents/Info.plist` version and required `Contents/Resources/app.asar` and
  `Contents/Resources/runtime`, and only then atomically activates the new
  version. Supported targets are macOS arm64 and x64; other platforms fail
  cleanly without writing anything. The result reports download, verification,
  extraction, validation and activation progress.

### Provider-owned runtime store and launcher precedence

Runtime files live under
`<PASEO_HOME>/plugin-data/dsh-web-provider/runtimes/` (default
`~/.paseo/plugin-data/dsh-web-provider/runtimes/`, never inside
`/Applications/DeepSeek Harness.app` or DSH's own runtime cache):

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
while it is set; remove the override to use the Update action. The stable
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
  those checks. Feed/channel settings are read from DSH Desktop's Electron
  user-data directory (`desktop/settings.json`).
- **No downgrade / equal-version adoption:** a feed older than the active
  runtime returns succeeded without downloading or changing pointers. A feed
  equal to the active version is a no-op only when that version is already the
  valid active provider-managed runtime; an equal Desktop or PATH runtime is
  downloaded and adopted into the provider-owned store.
- **Rollback:** swap the validated `current` and `previous` pointer files (both
  version directories remain after activation; older versions are pruned only
  after a successful swap). Deleting `runtimes/current` falls back to the
  installed Desktop app. Rollback to an older DSH release after it has migrated
  DSH storage requires the storage backups described in the DSH upgrades notes.
- **Stale lock:** if a process dies mid-update, `.update.lock` can remain.
  Confirm no update process is running, then delete `.update.lock` manually.
- **Disk usage and older live hosts:** each release archive is roughly 377 MB
  while staging exists (cleaned on every exit path); each activated version
  keeps its extracted app bundle, and the current and previous versions are
  retained, so plan for two extracted runtimes under the store. Versions older
  than current and previous are pruned after a successful activation; a host
  still running from an older pruned bundle can lose its runtime symlink
  target, so close hosts from versions older than the previous one before a
  second later update.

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
  restricted consumers can pin.
- **Images** — native image blocks with DSH's attachment limits enforced
  before send; file attachments staged through the host's upload flow.

## Provider options

Pass via the session config's `providerOptions`:

| Option | Default | Meaning |
|---|---|---|
| `profile` | `"web"` | Which DSH profile to boot. Any web-shaped profile works (proven live: `rescue`). |
| `patch` | auto | An extra patch-list overlay for the boot. |
| `isolate` | `"auto"` | Surface-aware isolation: the provider disables DSH's outward-facing rows unless the profile mounts a relay/remote transport (those rows are the transport there). |

## Troubleshooting

- `paseo provider diagnostic dsh-web` — resolves the `dsh` binary and version.
- `paseo plugin logs dsh-web-provider` — the daemon-side log, including the
  capability inventory each session open prints (every optional endpoint the
  host answered, so nothing degrades silently).
- The host's launch token rotates on every host restart; the provider boots
  its own host, so this only matters if you also drive the same profile from
  the DSH web UI.

## Development

```bash
npm ci                 # install dependencies
npm run typecheck      # TypeScript checks
npm test               # unit suite against the fake host
npm run test:live      # real dsh web host; set DSH_WEB_LIVE_HOME for a credentialed home
```

The provider ID is `dsh-web`; the plugin ID is `dsh-web-provider`.

## Scope

This provider drives a local DSH host. Sessions are created and stored by the
host; the provider maps them onto Paseo's surfaces and never rebuilds Paseo's
own UI planes (settings, credentials, plugin management).

## License

[MIT](LICENSE). The DeepSeek whale icon is from the DeepSeek Harness project
under MIT; see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
