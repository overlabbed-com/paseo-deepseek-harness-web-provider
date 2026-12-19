# Deepseek Harness — a DeepSeek Harness provider for Paseo

Drive a local [DeepSeek Harness](https://github.com/deepseek-ai) (`dsh`) web
host from [Paseo](https://paseo.sh) as a native provider: your DSH sessions in
the Paseo picker, the host's own command list in the composer (`/goal`,
`/plan`, skills), agent presets as modes, permission presets, images, and the
host's live model catalog — over the same wire the DSH web UI speaks.

A community plugin from [overlabbed.com](https://overlabbed.com). Not affiliated
with or endorsed by DeepSeek.

## Requirements

- [Paseo](https://paseo.sh) `>= 0.13.0` (desktop, CLI, or Docker daemon)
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
