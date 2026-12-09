#!/usr/bin/env bash
set -euo pipefail

output=${1:?output path required}

# A prerequisite: setup never downloads and runs an installer script.
if ! command -v claude >/dev/null 2>&1; then
  echo "Claude Code CLI not found (needed for subscription sign-in)." >&2
  echo "Install it (https://code.claude.com/docs/en/setup) and re-run setup," >&2
  echo "or choose another sign-in option." >&2
  exit 1
fi
command -v script >/dev/null || { echo "script(1) is required for Claude subscription sign-in." >&2; exit 1; }

capture=$(mktemp -t claude-setup-token.XXXXXX)
trap 'rm -f "$capture"' EXIT

echo "Complete the Claude sign-in flow. The credential will be stored only by Iron Proxy."
if script --version 2>/dev/null | grep -q util-linux; then
  script -q -c "claude setup-token" "$capture"
else
  script -q "$capture" claude setup-token
fi

token=$(pnpm exec tsx setup/lib/captured-token.ts claude "$capture" || true)
if [[ -z "$token" ]]; then
  echo "No Claude OAuth token was captured." >&2
  exit 1
fi
umask 077
printf %s "$token" > "$output"
echo "Claude subscription credential captured for Iron Proxy."
