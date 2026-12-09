# node-version.sh — the lowest Node setup accepts on each supported line.
# Sourced by setup.sh, setup/install-node.sh and nanoclaw.sh; pure bash,
# since it runs before Node is installed.
NODE_MINIMUMS="22.23.4 24.22.1 26.12.1"
# Where a system-wide Node can live (distro packages, n, nodejs.org
# installers); tests override it.
NODE_SYSTEM_DIRS="${NODE_SYSTEM_DIRS:-/usr/local/bin /usr/bin /bin}"

# node_meets_minimum VERSION: a listed line at or above its minimum, or a
# newer release line (it passes until listed; an odd one like 27 needs the
# 23/25 treatment once it reaches end-of-life). Pre-releases never qualify.
node_meets_minimum() {
  local v="${1#v}" re='^[0-9]+\.[0-9]+\.[0-9]+$' major minor patch min min_minor min_patch newest="${NODE_MINIMUMS##* }"
  [[ $v =~ $re ]] || return 1
  IFS=. read -r major minor patch <<<"$v"
  [ "$major" -gt "${newest%%.*}" ] && return 0
  for min in $NODE_MINIMUMS; do
    [ "${min%%.*}" = "$major" ] || continue
    IFS=. read -r _ min_minor min_patch <<<"$min"
    [ "$minor" -gt "$min_minor" ] || { [ "$minor" -eq "$min_minor" ] && [ "$patch" -ge "$min_patch" ]; }
    return
  done
  return 1
}

node_minimum_message() {
  echo "Node $1 at $2 does not meet the minimum (${NODE_MINIMUMS// / / })."
}

# node_use_patched: if the PATH node is below the minimum, put one that meets
# it from the usual places (~/.local/bin, keg-only node@22, the system dirs)
# in front. PATH changes stay in the calling shell, so each script calls this.
node_use_patched() {
  local dir keg dirs=("$HOME/.local/bin")
  if command -v node >/dev/null 2>&1 && node_meets_minimum "$(node --version 2>/dev/null)"; then
    return 0
  fi
  if [ "$(uname -s)" = Darwin ] && command -v brew >/dev/null 2>&1; then
    keg="$(brew --prefix node@22 2>/dev/null || true)"
    if [ -n "$keg" ]; then dirs+=("$keg/bin"); fi
  fi
  for dir in "${dirs[@]}" $NODE_SYSTEM_DIRS; do
    if [ -x "$dir/node" ] && node_meets_minimum "$("$dir/node" --version 2>/dev/null)"; then
      export PATH="$dir:$PATH"
      hash -r 2>/dev/null || true
      return 0
    fi
  done
  return 1
}
