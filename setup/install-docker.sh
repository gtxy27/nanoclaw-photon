#!/usr/bin/env bash
# Setup helper: install-docker — one idempotent script for a missing Docker.
# On macOS it installs Docker Desktop with Homebrew, only once the user said
# yes to that exact command (nanoclaw.sh asks, then exports
# NANOCLAW_PREREQ_INSTALL_OK=1). On Linux Docker is a prerequisite: this stops
# and says what to install, because setup never downloads and runs an
# installer script.
#
# Starting the daemon stays separate (setup/container.ts).
set -euo pipefail

echo "=== NANOCLAW SETUP: INSTALL_DOCKER ==="

if command -v docker >/dev/null 2>&1; then
  echo "STATUS: already-installed"
  echo "DOCKER_VERSION: $(docker --version 2>/dev/null || echo unknown)"
  echo "=== END ==="
  exit 0
fi

case "$(uname -s)" in
  Darwin)
    echo "STEP: brew-install-docker"
    if ! command -v brew >/dev/null 2>&1; then
      echo "STATUS: failed"
      echo "ERROR: Homebrew not installed. Install brew first (https://brew.sh) then re-run."
      echo "=== END ==="
      exit 1
    fi
    if [ "${NANOCLAW_PREREQ_INSTALL_OK:-}" != 1 ]; then
      echo "STATUS: failed"
      echo "ERROR: Docker is not installed. Install Docker Desktop (brew install --cask docker, or https://docs.docker.com/get-docker/), then re-run setup."
      echo "=== END ==="
      exit 1
    fi
    brew install --cask docker
    ;;
  Linux)
    echo "STATUS: failed"
    echo "ERROR: Docker is not installed. Install Docker Engine (https://docs.docker.com/engine/install/) and add your user to the docker group (https://docs.docker.com/engine/install/linux-postinstall/), then re-run."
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

if ! command -v docker >/dev/null 2>&1; then
  echo "STATUS: failed"
  echo "ERROR: docker not found on PATH after install"
  echo "=== END ==="
  exit 1
fi

echo "STATUS: installed"
echo "DOCKER_VERSION: $(docker --version 2>/dev/null || echo unknown)"
echo "=== END ==="
