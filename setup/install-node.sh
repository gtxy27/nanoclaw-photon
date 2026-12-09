#!/usr/bin/env bash
# Setup helper: install-node — one idempotent script that gets a Node meeting
# the minimum. On macOS it installs Homebrew's node@22, only once the user
# said yes to that exact command (nanoclaw.sh asks, then exports
# NANOCLAW_PREREQ_INSTALL_OK=1). On Linux Node is a prerequisite: this stops and
# says what to install, because setup never downloads and runs an installer
# script.
#
# Pure bash by design — runs before Node exists on the host.
set -euo pipefail

# shellcheck source=setup/lib/node-version.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/node-version.sh"

echo "=== NANOCLAW SETUP: INSTALL_NODE ==="

CURRENT_NODE=""
if command -v node >/dev/null 2>&1; then
  CURRENT_NODE="$(command -v node)"
  CURRENT_VERSION="$(node --version)"
  if node_meets_minimum "$(node --version)"; then
    echo "STATUS: already-installed"
    echo "NODE_VERSION: $(node --version)"
    echo "=== END ==="
    exit 0
  fi
fi

case "$(uname -s)" in
  Darwin)
    echo "STEP: brew-install-node"
    if ! command -v brew >/dev/null 2>&1; then
      echo "STATUS: failed"
      echo "ERROR: Homebrew not installed. Install brew first (https://brew.sh) then re-run."
      echo "=== END ==="
      exit 1
    fi
    if [ "${NANOCLAW_PREREQ_INSTALL_OK:-}" != 1 ]; then
      echo "STATUS: failed"
      echo "ERROR: Node is missing or below the minimum (${NODE_MINIMUMS// / / }). Install it (brew install node@22, or https://nodejs.org/en/download), then re-run setup."
      echo "=== END ==="
      exit 1
    fi
    brew install node@22
    export PATH="$(brew --prefix node@22)/bin:$PATH"
    case "$CURRENT_NODE" in
      "" | "$(brew --prefix node@22)"/*) ;;
      *) echo "NOTE: NanoClaw will use Homebrew's node@22. Your own node ($CURRENT_NODE) stays on $CURRENT_VERSION until you update it, e.g. brew upgrade node." ;;
    esac
    ;;
  Linux)
    echo "STATUS: failed"
    if [ -n "$CURRENT_NODE" ]; then
      echo "ERROR: $(node_minimum_message "$CURRENT_VERSION" "$CURRENT_NODE") Update it (https://nodejs.org/en/download), then re-run setup."
    else
      echo "ERROR: Node is not installed. Install Node (minimum ${NODE_MINIMUMS// / / }) from https://nodejs.org/en/download, then re-run setup."
    fi
    echo "=== END ==="
    exit 1
    ;;
  *)
    echo "STATUS: failed"
    echo "ERROR: Unsupported platform: $(uname -s)"
    echo "=== END ==="
    exit 1
    ;;
esac

if ! command -v node >/dev/null 2>&1; then
  echo "STATUS: failed"
  echo "ERROR: node not found on PATH after install"
  echo "=== END ==="
  exit 1
fi

# The install can land behind another Node on PATH, or the mirror can lag.
if ! node_meets_minimum "$(node --version)"; then
  echo "STATUS: failed"
  echo "ERROR: $(node_minimum_message "$(node --version)" "$(command -v node)") Update it, then re-run."
  echo "=== END ==="
  exit 1
fi

echo "STATUS: installed"
echo "NODE_VERSION: $(node --version)"
echo "=== END ==="
