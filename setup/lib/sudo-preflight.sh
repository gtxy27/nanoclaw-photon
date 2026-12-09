# sudo-preflight.sh — ask for the sudo password before setup hides it.
#
# Source after defining dim/red/bold (nanoclaw.sh's status-line helpers) and
# write_user_input (its progression-log entry for an answer):
#
#   pacman_upgrade_preflight
#   sudo_preflight
#
# On Linux, the bootstrap installs jq with sudo behind its spinner, so sudo's
# prompt can't be seen and times out. One `sudo -v` in the open caches the
# timestamp that call reuses. Node is a prerequisite there (nanoclaw.sh checks
# it first), and Docker is left to setup:auto, which asks right before its
# container step (setup/lib/sudo-preflight.ts).
# Uses bash builtins plus uname/id/sudo only: Node may not exist yet.

# shellcheck source=setup/lib/jq.sh
source "${BASH_SOURCE[0]%/*}/jq.sh"

# Someone at a terminal who can answer sudo. Without one, setup keeps its
# old behaviour rather than wait on a prompt nobody will see.
sudo_preflight_interactive() {
  [ -t 0 ] && (exec </dev/tty) 2>/dev/null
}

# On a never-synced Arch, pacman can install jq only after a full system
# upgrade. Asks first and exports NANOCLAW_PACMAN_UPGRADE=1 on a yes; No is
# the default, and with no one at a terminal nothing is asked or upgraded.
# Nor is a user without sudo: ensure_jq couldn't run the upgrade after a yes.
pacman_upgrade_preflight() {
  export NANOCLAW_PACMAN_UPGRADE=0
  jq_needs_pacman_upgrade || return 0
  [ "$(id -u 2>/dev/null)" = "0" ] || command -v sudo >/dev/null 2>&1 || return 0
  sudo_preflight_interactive || return 0
  printf '  %s\n' "$(dim "jq isn't installed, and this Arch system has never synced its package lists.")"
  printf '  %s\n' "$(dim 'To install jq, setup must first run a full system upgrade (pacman -Syu), which updates every package on this machine.')"
  printf '  %s\n\n' "$(dim 'NanoClaw works without jq, but many skills need it.')"
  if pacman_upgrade_confirm; then
    NANOCLAW_PACMAN_UPGRADE=1
    write_user_input pacman_upgrade yes
    printf '\n'
  else
    write_user_input pacman_upgrade no
    printf '\n  %s\n\n' "$(dim 'Skipped. Setup goes on without jq.')"
  fi
}

# [y/N]: only y or yes, in any case, is a yes. stdin is the terminal here
# (sudo_preflight_interactive).
pacman_upgrade_confirm() {
  local answer=""
  read -r -p "  $(bold 'Run the full system upgrade now?') [y/N] " answer || true
  case "$answer" in
    [Yy] | [Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

# Never fails: only skills need jq, so a user without sudo can still install
# NanoClaw. Asks only after a yes to installing jq (NANOCLAW_PREREQ_INSTALL_OK)
# or to the full system upgrade that installs it (NANOCLAW_PACMAN_UPGRADE).
sudo_preflight() {
  [ "${NANOCLAW_PREREQ_INSTALL_OK:-}" = 1 ] || [ "${NANOCLAW_PACMAN_UPGRADE:-}" = 1 ] || return 0
  jq_needs_sudo || return 0
  command -v sudo >/dev/null 2>&1 || return 0
  sudo_preflight_interactive || return 0
  sudo -n true >/dev/null 2>&1 && return 0

  printf '  %s\n' "$(dim 'Setup needs to install jq, so it will ask for your Linux password (sudo).')"
  if sudo -v -p '  [sudo] password for %p: '; then
    printf '\n'
  else
    printf '\n  %s\n\n' "$(dim 'Going on without jq for now.')"
  fi
}
