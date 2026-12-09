# Run NanoClaw with Photon

This template ships NanoClaw with the **Photon 2.0** multi-channel stream adapter preinstalled (`imessage`, `whatsapp_business`, `telegram`, `sms`, and `email`). NanoClaw opens one outbound Socket.IO connection to Photon (`https://api.photon.codes`) and runs each agent session in an isolated local Docker container. You need no public URL, tunnel, or Mac relay.

This guide is the whole Photon setup. The rest of the repository's README describes upstream NanoClaw (its own Quick Start, Slack, the `channels` branch and the NanoClaw account); none of that is needed here.

## Prerequisites

- **macOS, Linux, or Windows (WSL2)**, about 4 GB of RAM, and git
- **This checkout.** Run everything below from your copy of this template. Upstream NanoClaw does not include the Photon 2.0 adapter.
- **[Docker](https://docs.docker.com/get-docker/)** (Docker Desktop, or Docker Engine on Linux) installed, running and reachable by your user
- **[Node.js](https://nodejs.org/en/download)** 22.23.4+ (or 24.22.1+, 26.12.1+) and **pnpm 10+**

Setup never downloads and runs an installer script. If Node or Docker is missing, `nanoclaw.sh` stops and tells you where to get it. On a Mac with Homebrew it first shows the exact `brew install` commands and asks before running them; anything but "y" stops setup. On Linux the only package it offers to install is the optional `jq`: it shows the exact command (for example `sudo apt-get install -y -qq jq`) and runs it only after you answer "y". Anything but "y" skips `jq`.

## 1. Configure `.env`

From the root of this checkout, create `.env` from `.env.example` and add the values from your project in the [Photon Beta dashboard](https://app.beta.photon.codes):

```bash
cp .env.example .env
```

| Variable | Required | Description |
| --- | --- | --- |
| `PHOTON_PROJECT_ID` | Yes | Your Photon 2.0 project ID (`pho_prj_...`). |
| `PHOTON_API_KEY` | Yes | Project API key (`pho_sk_...`) with `project:read` and `project:write`. |
| `PHOTON_ALLOWED_USERS` | Yes | Comma-separated handles of the owners allowed to message your agent: E.164 phone numbers (`+14155550100`), email addresses (`you@example.com`), or `telegram:<user_id>`. Each handle gets owner access. Messages from anyone else are dropped, so with no handles the agent answers nobody, and `photon-v2-setup.ts` stops with an error. |
| `PHOTON_PLATFORMS` | No | Comma-separated channels NanoClaw handles: any of `imessage`, `sms`, `whatsapp_business`, `telegram`, `email`. Defaults to all five. |
| `PHOTON_API_ORIGIN` | No | Photon API origin (defaults to `https://api.photon.codes`). |
| `ANTHROPIC_API_KEY` | No | Anthropic API key if you don't sign in with a Claude subscription during `nanoclaw.sh`. |

The `PHOTON_ALLOWED_USERS` value Photon prefills holds only your phone numbers. For Telegram or Email, add `telegram:<user_id>` or your address. To find a handle you don't know, send one message from it, find the dropped sender in `logs/nanoclaw.log`, add it, then run `wire` and `restart.sh` (see [Change `.env` later](#change-env-later)).

Each owner handle is wired on every enabled channel it can arrive on. SMS caller ID and email `From:` addresses can be spoofed, so set `PHOTON_PLATFORMS` to the channels you actually use.

## 2. Install, verify Photon 2.0, and start NanoClaw

```bash
pnpm install --frozen-lockfile
pnpm run build

# Verify your Photon 2.0 project credentials and inspect active lines / opt-in status
pnpm exec tsx scripts/photon-v2-setup.ts verify

# Run NanoClaw's local container and credential gateway setup (keeps your .env values)
bash nanoclaw.sh
```

`nanoclaw.sh` is an interactive wizard. If the Photon values are not in `.env` yet, it stops and points you back here. What it does on your machine:

- **Checks prerequisites.** If Node, Docker or `jq` is missing on a Mac with Homebrew, it prints the exact commands (`brew install node@22`, `brew install --cask docker`, `brew install jq`) and runs them only after you answer "y". Saying no stops setup if Node or Docker is missing; a missing `jq` alone is skipped, since only some skills need it. Anywhere else a missing Node or Docker stops setup with what to install. On Linux, if `jq` is missing, it prints the exact package-manager command (`sudo apt-get install -y -qq jq`, or the `dnf`, `yum`, `zypper`, `pacman` or `apk` equivalent; without `sudo` when you run as root) and runs it only after you answer "y"; if `apt-get` can't find `jq`, it runs `apt-get update -qq` once and retries. On an Arch system that has never synced its package lists it asks instead whether to run the full system upgrade (`pacman -Syu`) that installing `jq` needs. Only after a "y" may it ask for your sudo password for `jq`. Later steps may also ask for your sudo password to start Docker or to add you to the `docker` group. Setup installs no other package: if the service can't reach Docker and `setfacl` is missing, it prints `sudo apt-get install -y acl` for you to run.
- **Installs dependencies** with `pnpm install --frozen-lockfile`, and pnpm itself through corepack or npm if it is missing.
- **Builds the agent image locally** from `container/Dockerfile`, on a base image pinned by digest. No prebuilt image is pulled, and no NanoClaw account is needed.
- **Starts the OneCLI credential gateway**, which keeps your model credential out of the agent containers. That is two Docker containers (`onecli` and `postgres`, images pinned by digest in `.claude/skills/add-onecli/assets/docker-compose.yml`) with their settings in `~/.onecli`, listening on ports 10254 and 10255 of `127.0.0.1` (macOS, WSL) or the Docker bridge address (Linux). It also installs the `onecli` CLI into `/usr/local/bin` or `~/.local/bin`, from its GitHub release at a pinned version checked against a pinned SHA-256, and adds `~/.local/bin` to your `PATH` in `~/.bashrc` and `~/.zshrc`. The wizard's Advanced screen offers Iron Proxy instead; it is built from a pinned commit on base images pinned by digest.
- **Commits the gateway skill into this checkout.** Setup applies the gateway as a skill and records the files it adds as a local git commit (`setup: apply add-onecli`), made with your git identity (`user.name` / `user.email`). Nothing is pushed. Set `NANOCLAW_SETUP_COMMIT=0` to leave those files uncommitted instead.
- **Asks how to sign in to your model provider** and stores that credential in the gateway. Signing in with a Claude subscription needs the [Claude Code CLI](https://code.claude.com/docs/en/setup) installed first; pasting a token or an API key does not.
- **Writes** a mount allowlist to `~/.config/nanoclaw/mount-allowlist.json` and links the `ncl` command into `~/.local/bin`.
- **Installs and starts a background service** (a launchd agent on macOS, a systemd user unit on Linux) that runs NanoClaw from this checkout and keeps it running across logins. See [Without a systemd user session](#without-a-systemd-user-session) for servers, WSL and containers.
- **Connects Photon.** With the Photon values in `.env` the wizard skips its channel picker, and the service wires every handle in `PHOTON_ALLOWED_USERS` as an owner when it starts.
- **Sends no telemetry unless you opt in.** See [What leaves your machine](#what-leaves-your-machine).

If a wizard step fails and you have Claude Code installed (or picked Codex or OpenCode), setup can hand the step to it to diagnose, then retry from where it broke.

NanoClaw now runs as that background service, so do not start it with `pnpm start` as well: that would run a second host.

### Without a systemd user session

Some Linux servers, WSL without systemd, and containers have no systemd user session. There setup writes `start-nanoclaw.sh` into this checkout and starts the host with it in the background (PID in `nanoclaw.pid`, logs in `logs/`). That host **does not survive a reboot**. After one, start it again from this checkout:

```bash
./start-nanoclaw.sh
```

To stop it: `kill "$(cat nanoclaw.pid)"`. `bash setup/lib/restart.sh` restarts it the same way.

## 3. Send your first message

- **iMessage (shared line)**: Photon assigns an agent number to each paired phone or Apple ID email. List that paired handle in `PHOTON_ALLOWED_USERS`, then send **one iMessage** from it to the assigned number to complete opt-in; NanoClaw marks it read, shows typing, and replies in the same thread.
- **iMessage (dedicated line), SMS, WhatsApp Business, Telegram, Email**: Message your project's number, Telegram bot, or verified email domain from a handle listed in `PHOTON_ALLOWED_USERS`. NanoClaw checkpoints its Photon stream cursor in `data/photon-v2-state.json` and resumes automatically across restarts.

## Change `.env` later

After you change `.env`, wire your `PHOTON_ALLOWED_USERS` handles and restart the host:

```bash
pnpm exec tsx scripts/photon-v2-setup.ts wire
bash setup/lib/restart.sh
```

`bash nanoclaw.sh --uninstall` removes the service, this checkout's containers and its data.

Already running an upstream NanoClaw v2 install? Run `/add-photon` inside Claude Code to install this same Photon 2.0 adapter as a self-contained NanoClaw skill.

## What leaves your machine

NanoClaw needs no account and sends no telemetry by default. Setup and uninstall diagnostics are opt-in: `NANOCLAW_DIAGNOSTICS=1 bash nanoclaw.sh` sends which steps ran, how long they took, whether they passed, the error message when one fails (it can include a name you typed), the choices you make and your setup environment (OS, WSL, Node version, whether setup runs as root, and RAM when it is low) to PostHog under a random per-install id. Agent containers run Claude Code with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, so it sends no usage metrics or error reports of its own.

Your messages go to Photon and to your model provider; nothing else receives them. On the default path (fresh agent, Claude, OneCLI), setup and the running host contact only these hosts:

| Host | When | Why |
| --- | --- | --- |
| `api.photon.codes` (or `PHOTON_API_ORIGIN`) | Always | `photon-v2-setup.ts verify` / `wire`, then the host's message stream |
| `registry.npmjs.org` | Install and image build | pnpm and corepack on the host; bun, pnpm, npm, CLI tools and the agent-runner dependencies in the image build |
| Docker Hub (`registry-1.docker.io`, `auth.docker.io` and its CDN) | Image build, gateway start | Base images pinned by digest: `node` for the agent image, `postgres` for the gateway |
| `deb.debian.org` | Image build | apt packages in `container/Dockerfile` |
| `ghcr.io` and its blob CDN | Gateway start | The OneCLI image, pinned by digest |
| `github.com`, `release-assets.githubusercontent.com` | Gateway install | The OneCLI CLI release tarball, checked against a pinned SHA-256 |
| `api.anthropic.com` | Sign-in check and every agent turn | Your model provider, through the gateway (or the provider you pick instead) |
| Anthropic sign-in hosts | Subscription sign-in only | Through your own `claude setup-token` |
| Homebrew hosts | macOS, only after you answer "y" | `brew install node@22` / `brew install --cask docker` / `brew install jq` |
| Your distro's package mirrors | Linux, only when `jq` is missing and you answer "y" to the exact command shown (on a never-synced Arch, to the `pacman -Syu` question) | Installing `jq` (and, on that Arch, the system upgrade) |

Nothing on this path contacts NanoClaw's portal, account service, template library or image registry. Those appear only if you turn on an upstream perk yourself; see the README's [Accounts and what leaves your machine](../README.md#accounts-and-what-leaves-your-machine).

## Migrating from NanoClaw v1?

Run it from this checkout, kept in a separate folder from your v1 install (likely `~/nanoclaw`), and point the script at v1:

```bash
NANOCLAW_V1_PATH=~/nanoclaw bash migrate-v2.sh
```

`migrate-v2.sh` finds your v1 install (sibling directory, or `NANOCLAW_V1_PATH=/path/to/nanoclaw`), migrates state into the v2 checkout, then `exec`s into Claude Code, if it is installed, to finish the parts that need judgment (owner seeding, shared-memory migration, fork-customisation replay).

Run the script directly, not from inside a coding agent session: the deterministic side needs interactive prompts and real shell I/O for Node/pnpm bootstrap, Docker, the credential gateway, and the container build.

**What it does:** merges `.env`, seeds the v2 DB from `registered_groups`, copies group folders, session data and active scheduled tasks (it skips paused tasks, and tasks it cannot match to a migrated chat or whose schedule it cannot convert), installs the GitHub adapter if you select GitHub, copies channel auth state, and builds the agent container.

When it asks which channels to migrate, don't select ones Photon covers (iMessage, SMS, WhatsApp, Telegram, email): Photon 2.0 is this template's channel. Don't select GitHub either: its adapter is fetched from upstream's `channels` branch, which this template does not have.

**What it doesn't:** switch services without asking. If your v1 service is running, it asks whether to *"switch to v2"* and lets you revert. Once you keep v2, or if v1 wasn't running, it stops the v1 service and keeps its unit file or plist for rollback. Your v1 files are only read.

See [v1-to-v2-changes.md](v1-to-v2-changes.md) for what's different.

`/update-nanoclaw` pulls upstream NanoClaw (nanocoai/nanoclaw `main`) into this checkout and can restore upstream setup behaviour this template removed, so review what it merges before you run setup again.
