#!/usr/bin/env bash
#
# NanoClaw — end-to-end setup entry point.
#
# Runs two parts from the user's perspective as one continuous flow:
#   - bash-side: install the basics (Node + pnpm + native modules) under a
#     bash-rendered clack-alike spinner. Can't use setup/auto.ts here since
#     tsx isn't available until pnpm install completes.
#   - hand off to `pnpm run setup:auto`, which renders the rest with
#     @clack/prompts. The wordmark is printed once here so setup:auto can
#     skip it and the flow reads as a single sequence.
#
# Obeys the three-level output contract (see docs/setup-flow.md):
#   1. User-facing       — concise status line with elapsed time
#   2. Progression log   — logs/setup.log (header + one entry per step)
#   3. Raw per-step log  — logs/setup-steps/NN-name.log (full verbatim output)
#
# Config via env — passed through unchanged:
#   NANOCLAW_SKIP  comma-separated setup:auto step names to skip

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_ROOT"

# ─── --slack-agents: former testing flag, accepted and ignored ─────────
# The managed Slack experience is simply the default; the flag that once
# enabled it is swallowed so older invocations keep working.
_filtered_args=()
for arg in "$@"; do
  if [ "$arg" = "--slack-agents" ]; then
    :
  else
    _filtered_args+=("$arg")
  fi
done
set -- ${_filtered_args[@]+"${_filtered_args[@]}"}
unset _filtered_args

# ─── --help: show usage without bootstrapping ──────────────────────────
for arg in "$@"; do
  if [ "$arg" = "--help" ] || [ "$arg" = "-h" ]; then
    if command -v node >/dev/null 2>&1 && [ -x "$PROJECT_ROOT/node_modules/.bin/tsx" ]; then
      exec "$PROJECT_ROOT/node_modules/.bin/tsx" "$PROJECT_ROOT/setup/auto.ts" "$@"
    fi
    echo "Usage: bash nanoclaw.sh [options]"
    echo ""
    echo "  --template-path <ref>  Create or update an agent from templates/<ref>"
    echo "  --gateway-provider <kind>  Select the credential gateway"
    echo "  --uninstall            Uninstall this NanoClaw copy"
    echo "  --help, -h             Show this help without installing dependencies"
    exit 0
  fi
done

# ─── --uninstall: short-circuit before any setup work ──────────────────
# Never install dependencies just to uninstall. With the TS toolchain
# present, hand straight off to setup:auto (the flow lives in
# setup/uninstall/); without it, print manual cleanup guidance. Runs
# before diagnostics.sh is sourced so a pure uninstall doesn't emit
# setup_launched, and before all pre-flights/bootstrap.
for arg in "$@"; do
  if [ "$arg" = "--uninstall" ]; then
    # exec tsx directly rather than `pnpm run -- …`: pnpm passes the `--`
    # separator through to the script, where the flag parser treats
    # everything after it as positional args and the flags get dropped.
    # Gate on node (tsx's shebang interpreter) — pnpm isn't used here.
    if command -v node >/dev/null 2>&1 && [ -x "$PROJECT_ROOT/node_modules/.bin/tsx" ]; then
      exec "$PROJECT_ROOT/node_modules/.bin/tsx" "$PROJECT_ROOT/setup/auto.ts" "$@"
    fi
    export NANOCLAW_PROJECT_ROOT="$PROJECT_ROOT"
    # shellcheck source=setup/lib/install-slug.sh
    source "$PROJECT_ROOT/setup/lib/install-slug.sh"
    # An invalid NANOCLAW_INSTALL_ID fails the helper. Stop here: `echo` would
    # hide that failure and print cleanup commands with an empty slug.
    UNINSTALL_SLUG="$(_nanoclaw_install_slug)" || exit 1
    UNINSTALL_RUNTIME="${CONTAINER_RUNTIME:-docker}"
    echo "Can't run the uninstaller: dependencies are missing (node_modules/)."
    echo "Either re-run 'bash nanoclaw.sh' once to restore them, or clean up manually:"
    echo ""
    if [ "$(uname -s)" = "Darwin" ]; then
      echo "  launchctl unload ~/Library/LaunchAgents/$(launchd_label).plist"
      echo "  rm -f ~/Library/LaunchAgents/$(launchd_label).plist"
    else
      echo "  systemctl --user disable --now $(systemd_unit).service"
      echo "  rm -f ~/.config/systemd/user/$(systemd_unit).service && systemctl --user daemon-reload"
    fi
    echo "  $UNINSTALL_RUNTIME ps -aq --filter label=nanoclaw-install=$UNINSTALL_SLUG | xargs -r $UNINSTALL_RUNTIME rm -f"
    echo "  $UNINSTALL_RUNTIME rmi $(container_image_base):latest"
    echo "  rm -f ~/.local/bin/ncl    # only if it points at this folder"
    echo "  rm -rf \"$(dirname "$PROJECT_ROOT")/.nanoclaw-updates/$UNINSTALL_SLUG\""
    echo ""
    echo "Then back up $PROJECT_ROOT/.env if you need the keys, and delete the folder."
    exit 1
  fi
done

# ─── Photon first ──────────────────────────────────────────────────────
# This template's channel is the preinstalled Photon 2.0 adapter, configured
# in .env. Without its credentials there is nothing to connect, so stop here
# rather than install anything or offer upstream's channel picker.
photon_env_value() {
  local key="$1" value
  value="${!key:-}"
  if [ -z "$value" ] && [ -f "$PROJECT_ROOT/.env" ]; then
    value="$(grep -E "^[[:space:]]*${key}=" "$PROJECT_ROOT/.env" | tail -n 1 | cut -d= -f2- || true)"
    value="${value%\"}"; value="${value#\"}"; value="${value%\'}"; value="${value#\'}"
  fi
  value="${value//[[:space:]]/}"
  printf '%s' "$value"
}
if [ -z "$(photon_env_value PHOTON_PROJECT_ID)" ] || [ -z "$(photon_env_value PHOTON_API_KEY)" ]; then
  echo ""
  echo "  Fill in .env first: PHOTON_PROJECT_ID and PHOTON_API_KEY are not set."
  echo "  Follow docs/photon-setup.md (cp .env.example .env, add your Photon project values),"
  echo "  then re-run: bash nanoclaw.sh"
  echo ""
  exit 1
fi

LOGS_DIR="$PROJECT_ROOT/logs"
STEPS_DIR="$LOGS_DIR/setup-steps"
PROGRESS_LOG="$LOGS_DIR/setup.log"

# Diagnostics: off unless NANOCLAW_DIAGNOSTICS=1 (opt-in). When on, a
# persisted install-id + fire-and-forget emit; sourced early so
# `setup_launched` covers dropoff before bootstrap even starts.
# shellcheck source=setup/lib/diagnostics.sh
source "$PROJECT_ROOT/setup/lib/diagnostics.sh"
ph_event setup_launched \
  platform="$(uname -s | tr 'A-Z' 'a-z')" \
  is_wsl="$([ -f /proc/version ] && grep -qi 'microsoft\|wsl' /proc/version 2>/dev/null && echo true || echo false)"

# ─── log helpers ────────────────────────────────────────────────────────

ts_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

write_header() {
  local ts
  ts=$(ts_utc)
  local branch commit
  branch=$(git branch --show-current 2>/dev/null || echo unknown)
  commit=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
  {
    echo "## ${ts} · setup:auto started"
    echo "  invocation: nanoclaw.sh"
    echo "  user: $(whoami)"
    echo "  cwd: ${PROJECT_ROOT}"
    echo "  branch: ${branch}"
    echo "  commit: ${commit}"
    echo ""
  } > "$PROGRESS_LOG"
}

# grep_field FIELD FILE — first value of FIELD: from a status block.
grep_field() {
  grep "^$1:" "$2" 2>/dev/null | head -1 | sed "s/^$1: *//" || true
}

write_bootstrap_entry() {
  local status=$1 dur=$2 raw=$3
  local ts
  ts=$(ts_utc)
  local platform is_wsl node_version deps_ok native_ok has_build_tools
  platform=$(grep_field PLATFORM "$raw")
  is_wsl=$(grep_field IS_WSL "$raw")
  node_version=$(grep_field NODE_VERSION "$raw" | head -1)
  deps_ok=$(grep_field DEPS_OK "$raw")
  native_ok=$(grep_field NATIVE_OK "$raw")
  has_build_tools=$(grep_field HAS_BUILD_TOOLS "$raw")
  {
    echo "=== [${ts}] bootstrap [${dur}s] → ${status} ==="
    [ -n "$platform" ]        && echo "  platform: ${platform}"
    [ -n "$is_wsl" ]          && echo "  is_wsl: ${is_wsl}"
    [ -n "$node_version" ]    && echo "  node_version: ${node_version}"
    [ -n "$deps_ok" ]         && echo "  deps_ok: ${deps_ok}"
    [ -n "$native_ok" ]       && echo "  native_ok: ${native_ok}"
    [ -n "$has_build_tools" ] && echo "  has_build_tools: ${has_build_tools}"
    # Emit the raw path relative to PROJECT_ROOT so the progression log
     # is portable and matches the TS-side format (logs/setup-steps/NN-…).
    echo "  raw: ${raw#${PROJECT_ROOT}/}"
    echo ""
  } >> "$PROGRESS_LOG"
}

write_abort_entry() {
  local step=$1 error=$2
  local ts
  ts=$(ts_utc)
  echo "## ${ts} · aborted at ${step} (${error})" >> "$PROGRESS_LOG"
}

# An answer the setup path depends on, as its own entry (setup/logs.ts userInput).
write_user_input() {
  printf '=== [%s] user-input → %s ===\n  value: %s\n\n' "$(ts_utc)" "$1" "$2" >> "$PROGRESS_LOG"
}

# ─── bash-side "clack-alike" status line ────────────────────────────────

use_ansi() { [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; }
dim()     { use_ansi && printf '\033[2m%s\033[0m' "$1" || printf '%s' "$1"; }
gray()    { use_ansi && printf '\033[90m%s\033[0m' "$1" || printf '%s' "$1"; }
red()     { use_ansi && printf '\033[31m%s\033[0m' "$1" || printf '%s' "$1"; }
bold()    { use_ansi && printf '\033[1m%s\033[0m' "$1" || printf '%s' "$1"; }
# brand cyan (≈ #2BB7CE) — truecolor when supported, 16-color cyan fallback.
brand_bold() {
  if use_ansi; then
    if [ "${COLORTERM:-}" = "truecolor" ] || [ "${COLORTERM:-}" = "24bit" ]; then
      printf '\033[1;38;2;43;183;206m%s\033[0m' "$1"
    else
      printf '\033[1;36m%s\033[0m' "$1"
    fi
  else
    printf '%s' "$1"
  fi
}
clear_line() { use_ansi && printf '\r\033[2K' || printf '\n'; }

spinner_start()   { printf '%s  %s…' "$(gray '◒')" "$1"; }
spinner_update()  { clear_line; printf '%s  %s… %s' "$(gray '◒')" "$1" "$(dim "(${2}s)")"; }
spinner_success() { clear_line; printf '%s  %s %s\n' "$(gray '◇')" "$1" "$(dim "(${2}s)")"; }
spinner_failure() { clear_line; printf '%s  %s %s\n' "$(red '✗')"  "$1" "$(dim "(${2}s)")"; }

# ─── fresh-run setup ────────────────────────────────────────────────────

rm -rf "$STEPS_DIR"
rm -f  "$PROGRESS_LOG"
mkdir -p "$STEPS_DIR" "$LOGS_DIR"
write_header

# NanoClaw splash — under-the-sea lobster mascot in truecolor braille,
# with the figlet wordmark and taglines below. Pre-rendered into
# assets/setup-splash.txt (built from assets/nanoclaw-icon.png via chafa +
# figlet); the bash script just streams the literal frame. clack's intro
# then carries the "let's get you set up" framing — setup:auto sees
# NANOCLAW_BOOTSTRAPPED=1 and skips re-printing the wordmark.
cat "$PROJECT_ROOT/assets/setup-splash.txt"

# ─── pre-flight: minimum hardware specs ────────────────────────────────
# NanoClaw runs an agent container per session. Below this threshold the
# host + container + agent will struggle (OOM under load). Soft warn — the
# user can override.

# RAM floor is set below 4 GB because "4 GB" VMs typically report 3700–3900 MB
# after kernel reserves (e.g. Hetzner CX21 ≈ 3814, AWS t3.medium ≈ 3800).
MIN_MEM_MB=3700

detect_mem_mb() {
  case "$(uname -s)" in
    Linux)
      awk '/^MemTotal:/ {printf "%d", $2 / 1024}' /proc/meminfo 2>/dev/null
      ;;
    Darwin)
      local bytes
      bytes=$(sysctl -n hw.memsize 2>/dev/null || echo 0)
      echo $(( bytes / 1024 / 1024 ))
      ;;
  esac
}

MEM_MB=$(detect_mem_mb)
: "${MEM_MB:=0}"

LOW_MEM=false
[ "$MEM_MB" -gt 0 ] && [ "$MEM_MB" -lt "$MIN_MEM_MB" ] && LOW_MEM=true

if [ "$LOW_MEM" = true ]; then
  printf '  %s\n' "$(red 'Warning: this machine likely cannot run NanoClaw.')"
  printf '  %s\n' "$(dim 'NanoClaw recommends a 4 GB+ RAM machine. Below this, the host + agent')"
  printf '  %s\n' "$(dim 'container will run out of memory under most workloads. A stronger')"
  printf '  %s\n' "$(dim 'machine is strongly recommended.')"
  printf '  %s\n' "$(dim "  · Detected RAM: ${MEM_MB} MB")"
  printf '\n'
  read -r -p "  $(bold 'Try anyway?') [y/N] " SPECS_ANS </dev/tty

  case "${SPECS_ANS:-N}" in
    [Yy]*)
      ph_event setup_low_specs_continued mem_mb="$MEM_MB" low_mem="$LOW_MEM"
      printf '\n'
      ;;
    *)
      ph_event setup_low_specs_aborted mem_mb="$MEM_MB" low_mem="$LOW_MEM"
      printf '\n  %s\n\n' "$(dim 'Aborted. Re-run after upgrading the host.')"
      exit 1
      ;;
  esac
fi

# ─── pre-flight: Google Cloud VM warning (Linux) ──────────────────────
# NanoClaw is known to not run reliably on Google Compute Engine instances.
# Warn early — before the root check or bootstrap spinner — so users can
# switch providers before sinking time into setup. Detection uses DMI
# (no network round-trip), which on GCE reports "Google" / "Google
# Compute Engine".
if [ "$(uname -s)" = "Linux" ] \
  && { grep -qi 'Google' /sys/class/dmi/id/product_name 2>/dev/null \
    || grep -qi 'Google' /sys/class/dmi/id/sys_vendor   2>/dev/null; }; then
  printf '  %s\n' "$(red 'Warning: Google Cloud VM detected.')"
  printf '  %s\n' "$(dim 'Google blocks sudo commands, so NanoClaw is unlikely to run successfully on this VM.')"
  printf '  %s\n\n' "$(dim 'If you want to run NanoClaw successfully, switch to a different provider (Hetzner, Hostinger, exe.dev and others..).')"
  read -r -p "  $(bold 'Try anyway?') [y/N] " GCE_ANS </dev/tty

  case "${GCE_ANS:-N}" in
    [Yy]*)
      ph_event setup_gce_continued
      printf '\n'
      ;;
    *)
      ph_event setup_gce_aborted
      printf '\n  %s\n\n' "$(dim 'Aborted. Re-run on a non-GCE host to continue.')"
      exit 1
      ;;
  esac
fi

# ─── pre-flight: root user warning (Linux) ────────────────────────────
if [ "$(uname -s)" = "Linux" ] && [ "$(id -u)" -eq 0 ]; then
  printf '  %s\n' \
    "$(red 'Warning: you are running as root.')"
  printf '  %s\n' \
    "$(dim "Running NanoClaw as root is not recommended. It can cause permission")"
  printf '  %s\n\n' \
    "$(dim "issues with containers, services, and file ownership.")"
  printf '  %s\n' "$(bold '1)') $(dim 'Show me instructions for creating a new Linux user')"
  printf '  %s\n\n' "$(bold '2)') $(dim 'Continue setting up NanoClaw as root user (not recommended)')"
  read -r -p "  $(bold 'Choose [1/2]: ')" ROOT_ANS </dev/tty

  case "${ROOT_ANS:-1}" in
    2)
      ph_event setup_root_continued
      printf '\n'
      ;;
    *)
      ph_event setup_root_aborted
      printf '\n  %s\n' "$(bold 'To set up a regular user (via SSH):')"
      printf '  %s\n\n' "$(dim 'Not using SSH? Refer to your hosting provider docs or ask your coding agent to help you set up SSH access.')"
      printf '  %s\n' "$(dim '1. Create a new user:           adduser nanoclaw')"
      printf '  %s\n' "$(dim '2. Add to sudo group:           usermod -aG sudo nanoclaw')"
      printf '  %s\n' "$(dim '3. Enable passwordless sudo:    echo "nanoclaw ALL=(ALL) NOPASSWD:ALL" | tee /etc/sudoers.d/nanoclaw')"
      printf '  %s\n' "$(dim '4. Log out:                     exit')"
      printf '  %s\n' "$(dim '5. Log back in as the new user: ssh nanoclaw@your-server')"
      printf '  %s\n' "$(dim '6. Bring this checkout along:   clone your copy of this repo again (or copy this folder), then cd into it')"
      printf '  %s\n\n' "$(dim '7. Re-run setup:               bash nanoclaw.sh')"
      exit 1
      ;;
  esac
fi

# ─── pre-flight: Node and Docker ───────────────────────────────────────
# Setup never downloads and runs an installer script. On a Mac with Homebrew
# it offers to install Node and Docker through brew (setup/install-node.sh,
# setup/install-docker.sh) and runs nothing without a yes; everywhere else
# both are prerequisites. Checked here, before the spinner starts, so the
# question and what to install stay readable.
# shellcheck source=setup/lib/node-version.sh
source "$PROJECT_ROOT/setup/lib/node-version.sh"

# A Node that is missing or too old. One node_use_patched finds off PATH is
# used as it is, and one that cannot start is setup.sh's to explain.
node_needs_install() {
  (node_use_patched) && return 1
  ! command -v node >/dev/null 2>&1 || node --version >/dev/null 2>&1
}

MISSING_NODE=false
MISSING_DOCKER=false
HAS_BREW=false
node_needs_install && MISSING_NODE=true
command -v docker >/dev/null 2>&1 || MISSING_DOCKER=true
[ "$(uname -s)" = "Darwin" ] && command -v brew >/dev/null 2>&1 && HAS_BREW=true
# Only skills need jq, so a missing jq is asked about but never blocks setup.
# JQ_INSTALL is the exact command setup would run for it, shown before asking.
# shellcheck source=setup/lib/jq.sh
source "$PROJECT_ROOT/setup/lib/jq.sh"
JQ_INSTALL=""
if [ "$HAS_BREW" = true ]; then
  command -v jq >/dev/null 2>&1 || JQ_INSTALL="brew install jq"
# A never-synced Arch is asked about its full system upgrade below instead.
elif [ "$(uname -s)" = "Linux" ] && ! jq_needs_pacman_upgrade; then
  JQ_INSTALL=$(jq_install_command)
  if [ -n "$JQ_INSTALL" ] && [ "$(id -u)" != "0" ]; then
    if command -v sudo >/dev/null 2>&1; then JQ_INSTALL="sudo $JQ_INSTALL"; else JQ_INSTALL=""; fi
  fi
fi
MISSING_JQ=false
[ -n "$JQ_INSTALL" ] && MISSING_JQ=true

if [ "$HAS_BREW" = false ] && { [ "$MISSING_NODE" = true ] || [ "$MISSING_DOCKER" = true ]; }; then
  printf '  %s %s\n' "$(red '✗')" "Setup needs these installed first:"
  if [ "$MISSING_NODE" = true ]; then
    printf '  %s\n' "$(dim "· Node.js (minimum ${NODE_MINIMUMS// / / }): https://nodejs.org/en/download")"
  fi
  if [ "$MISSING_DOCKER" = true ]; then
    printf '  %s\n' "$(dim '· Docker (Docker Desktop, or Docker Engine on Linux): https://docs.docker.com/get-docker/')"
  fi
  if [ "$(uname -s)" = "Darwin" ]; then
    printf '  %s\n' "$(dim 'Or install Homebrew (https://brew.sh); setup then offers to install them with brew.')"
  fi
  printf '\n  %s\n\n' "$(dim 'Then re-run: bash nanoclaw.sh')"
  write_abort_entry prerequisites missing
  exit 1
fi

# Show exactly what setup would run (Homebrew on a Mac, the distro's package
# manager for jq on Linux) and ask first. Anything but an explicit yes,
# including no terminal to ask on, is a no: a missing Node or Docker stops
# with the same guidance as above, a missing jq alone lets setup go on without
# it. setup/install-node.sh, setup/install-docker.sh and setup/lib/jq.sh only
# install anything when NANOCLAW_PREREQ_INSTALL_OK=1 says this was answered yes.
# On Linux only jq can get here: a missing Node or Docker stopped above.
if [ "$MISSING_NODE" = true ] || [ "$MISSING_DOCKER" = true ] || [ "$MISSING_JQ" = true ]; then
  if [ "$HAS_BREW" = true ]; then
    PREREQ_VIA=brew
    printf '  %s\n' "Setup can install what's missing with Homebrew (https://brew.sh), by running:"
  else
    PREREQ_VIA=jq
    printf '  %s\n' "Setup can install jq with your package manager, by running:"
  fi
  [ "$MISSING_NODE" = true ] && printf '  %s\n' "$(bold '  brew install node@22')"
  [ "$MISSING_DOCKER" = true ] && printf '  %s\n' "$(bold '  brew install --cask docker')"
  [ "$MISSING_JQ" = true ] && printf '  %s\n' "$(bold "  $JQ_INSTALL")$(dim '   (optional: many skills need it)')"
  case "$JQ_INSTALL" in
    *apt-get*) printf '  %s\n' "$(dim '  (if apt-get cannot find jq, it runs apt-get update -qq once and retries)')" ;;
  esac
  BREW_ANS=""
  if [ -t 0 ] && { exec 3</dev/tty; } 2>/dev/null; then
    read -r -p "  $(bold 'Run these now?') [y/N] " BREW_ANS <&3 || BREW_ANS=""
    exec 3<&-
  fi
  case "$BREW_ANS" in
    [Yy] | [Yy][Ee][Ss])
      ph_event "setup_${PREREQ_VIA}_install_accepted"
      export NANOCLAW_PREREQ_INSTALL_OK=1
      printf '\n'
      ;;
    *)
      ph_event "setup_${PREREQ_VIA}_install_declined"
      unset NANOCLAW_PREREQ_INSTALL_OK
      if [ "$MISSING_NODE" = false ] && [ "$MISSING_DOCKER" = false ]; then
        printf '\n  %s\n\n' "$(dim 'Skipped. Setup goes on without jq.')"
        write_user_input "${PREREQ_VIA}_install" no
      else
        printf '\n  %s %s\n' "$(red '✗')" "Setup needs these installed first:"
        if [ "$MISSING_NODE" = true ]; then
          printf '  %s\n' "$(dim "· Node.js (minimum ${NODE_MINIMUMS// / / }): https://nodejs.org/en/download")"
        fi
        if [ "$MISSING_DOCKER" = true ]; then
          printf '  %s\n' "$(dim '· Docker Desktop: https://docs.docker.com/get-docker/')"
        fi
        printf '\n  %s\n\n' "$(dim 'Then re-run: bash nanoclaw.sh')"
        write_abort_entry prerequisites declined
        exit 1
      fi
      ;;
  esac
fi

# ─── pre-flight: sudo password on Linux ────────────────────────────────
# After a yes above, the bootstrap installs jq with sudo behind its spinner,
# where a password prompt can't be seen. Ask here instead; setup:auto asks for
# Docker before its own step. Root, passwordless sudo and non-terminal runs skip it.
# A never-synced Arch is asked first whether jq may cost a full system upgrade.
# shellcheck source=setup/lib/sudo-preflight.sh
source "$PROJECT_ROOT/setup/lib/sudo-preflight.sh"
pacman_upgrade_preflight
sudo_preflight

# ─── first step: install the basics (Node + pnpm + native modules) ─────

BOOTSTRAP_RAW="${STEPS_DIR}/01-bootstrap.log"
BOOTSTRAP_LABEL="Installing the basics"
BOOTSTRAP_START=$(date +%s)

spinner_start "$BOOTSTRAP_LABEL"

# Run in the background so we can tick elapsed time. Capture exit code via
# a tmpfile (subshell $? is lost after the while loop finishes).
BOOTSTRAP_EXIT_FILE=$(mktemp -t nanoclaw-bootstrap-exit.XXXXXX)
(
  # setup.sh's legacy `log()` writes to a file; point it at the raw log
  # so its verbose entries land alongside the stdout we're capturing.
  export NANOCLAW_BOOTSTRAP_LOG="$BOOTSTRAP_RAW"
  if bash setup.sh > "$BOOTSTRAP_RAW" 2>&1; then
    echo 0 > "$BOOTSTRAP_EXIT_FILE"
  else
    echo $? > "$BOOTSTRAP_EXIT_FILE"
  fi
) &
BOOTSTRAP_PID=$!

while kill -0 "$BOOTSTRAP_PID" 2>/dev/null; do
  sleep 1
  if kill -0 "$BOOTSTRAP_PID" 2>/dev/null; then
    spinner_update "$BOOTSTRAP_LABEL" "$(( $(date +%s) - BOOTSTRAP_START ))"
  fi
done
# `wait` surfaces the child's exit code; we've already captured it.
wait "$BOOTSTRAP_PID" 2>/dev/null || true

BOOTSTRAP_RC=$(cat "$BOOTSTRAP_EXIT_FILE")
rm -f "$BOOTSTRAP_EXIT_FILE"
BOOTSTRAP_DUR=$(( $(date +%s) - BOOTSTRAP_START ))

if [ "$BOOTSTRAP_RC" -eq 0 ]; then
  spinner_success "Basics ready" "$BOOTSTRAP_DUR"
  write_bootstrap_entry success "$BOOTSTRAP_DUR" "$BOOTSTRAP_RAW"
  # Only skills need jq, so setup carries on; say it now, not at the first one.
  if [ "$(grep_field JQ_OK "$BOOTSTRAP_RAW")" = "false" ]; then
    printf '  %s\n' "$(dim "Couldn't install jq. Many skills need it, including Slack, Discord, Telegram, Teams and Dial, so install jq first.")"
  fi
else
  spinner_failure "Couldn't install the basics" "$BOOTSTRAP_DUR"
  write_bootstrap_entry failed "$BOOTSTRAP_DUR" "$BOOTSTRAP_RAW"
  write_abort_entry bootstrap "exit-${BOOTSTRAP_RC}"

  echo
  echo "$(dim '── last 40 lines of ')$(dim "$BOOTSTRAP_RAW")$(dim ' ──')"
  tail -40 "$BOOTSTRAP_RAW"
  echo
  echo "$(dim "Full raw log: $BOOTSTRAP_RAW")"
  echo "$(dim "Progression:  $PROGRESS_LOG")"
  exit 1
fi

# ─── hand off to setup:auto ────────────────────────────────────────────

# NANOCLAW_BOOTSTRAPPED=1 tells setup/auto.ts to skip the wordmark (we
# already printed it) and to append to the progression log rather than
# wipe it.
export NANOCLAW_BOOTSTRAPPED=1

# setup.sh may have just installed pnpm under ~/.local/bin (corepack's shim,
# or npm's --prefix fallback). Its PATH mutation doesn't propagate back to
# this parent shell, so make that directory discoverable before probing npm.
# Keep an existing PATH entry in place rather than adding duplicates. Appended,
# so node_use_patched below decides which node leads.
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) export PATH="$PATH:$HOME/.local/bin" ;;
esac

# setup:auto registers the service with this shell's node, which can be an
# older one ahead of the keg-only node@22 setup.sh used. Checked before the
# npm probe, so npm runs on the node that meets the minimum.
# shellcheck source=setup/lib/node-version.sh
source "$PROJECT_ROOT/setup/lib/node-version.sh"
if ! node_use_patched; then
  printf '\n  %s %s\n\n' "$(red '✗')" \
    "No Node on PATH meets the minimum (${NODE_MINIMUMS// / / }). Switch to one of these, then re-run."
  write_abort_entry bootstrap node-below-minimum
  exit 1
fi

# pnpm may instead have landed in npm's configured global prefix. Replay that
# lookup here as a second recovery path before the final exec. Appended, so a
# node in that prefix can't shadow the one checked above.
if ! command -v pnpm >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
  NPM_PREFIX="$(npm config get prefix 2>/dev/null || true)"
  if [ -n "$NPM_PREFIX" ] && [ -x "$NPM_PREFIX/bin/pnpm" ]; then
    export PATH="$PATH:$NPM_PREFIX/bin"
  fi
fi

# --silent suppresses pnpm's `> nanoclaw@2.0.0 setup:auto / > tsx setup/auto.ts`
# preamble so the flow continues visually from "Basics installed" straight
# into setup:auto's spinner. exec so signals (Ctrl-C) propagate directly.
# pnpm forwards arguments after the script name directly. Passing an extra
# `--` would reach setup:auto and make its parser stop before our flags.
exec pnpm --silent run setup:auto "$@"
