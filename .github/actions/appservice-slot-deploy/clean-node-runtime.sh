#!/usr/bin/env bash
set -euo pipefail

check_cache_path() {
  local root="$1" folder="$2"
  case "$root" in /*/site/wwwroot) ;; *) echo 'Unexpected application root; refusing cleanup.' >&2; return 1 ;; esac
  if [ "$(pwd -P)" != "$root" ] || [ -L "$root" ] || [ -L .next ] || [ -L .next/server ]; then
    echo 'Unexpected application root or cache symlink; refusing cleanup.' >&2
    return 1
  fi
  if [ -L "$folder" ] || { [ -e "$folder" ] && [ ! -d "$folder" ]; }; then
    echo 'Unexpected Next cache type or symlink; refusing cleanup.' >&2
    return 1
  fi
  if [ -d "$folder" ] && [ "$(realpath "$folder")" != "$root/$folder" ]; then
    echo 'Next cache is outside the application root; refusing cleanup.' >&2
    return 1
  fi
}

# The old server can still populate a cache while rm is walking it. The
# Kudu result check rejects any stderr, so only emit errors on final failure.
remove_next_cache() {
  local root="$1" folder="$2" delay message line
  for delay in 0 1 2 3; do
    if [ "$delay" -gt 0 ]; then
      echo "Retrying cleanup of $folder in ${delay}s."
      sleep "$delay" || return 1
    fi
    check_cache_path "$root" "$folder" || return 1
    [ -d "$folder" ] || return 0
    if message=$(LC_ALL=C rm -rf -- "$folder" 2>&1); then
      if [ -n "$message" ]; then printf '%s\n' "$message" >&2; return 1; fi
      if [ ! -e "$folder" ] && [ ! -L "$folder" ]; then return 0; fi
      message="Cache was recreated during cleanup: $folder"
    else
      # A mixed failure (e.g. permission denied, then directory not empty)
      # must stop here even if the last diagnostic looks transient.
      while IFS= read -r line; do
        case "$line" in
          "rm: cannot remove "*": Directory not empty") ;;
          *) printf '%s\n' "$message" >&2; return 1 ;;
        esac
      done <<< "$message"
    fi
  done
  printf 'Next cache still busy after four attempts.\n%s\n' "$message" >&2
  return 1
}

clean_node_runtime() {
  local root="$1"
  # Next writes both while the site runs. route-cache holds copies of finished pages, named after the
  # page and not the build, so the next release would go on serving them.
  local generated=(.next/cache .next/server/route-cache) folder
  for folder in "${generated[@]}"; do
    check_cache_path "$root" "$folder" || return 1
  done
  # Leave startup artifacts intact if a cache cannot be removed.
  for folder in "${generated[@]}"; do
    remove_next_cache "$root" "$folder" || return 1
  done

  # These are generated build/runtime artifacts, not application uploads. Old
  # Oryx archives otherwise replace freshly deployed node_modules at startup.
  for artifact in oryx-manifest.toml node_modules.tar.zst node_modules.tar.gz node_modules.tar; do
    if [ -e "$artifact" ] || [ -L "$artifact" ]; then echo "Removing generated artifact: $artifact"; fi
    rm -f -- "$artifact"
  done
  if [ -L node_modules ]; then rm -- node_modules; fi
  echo 'Removed generated Next caches and legacy Oryx runtime artifacts.'
  echo 'APP_SERVICE_NODE_CLEANUP_COMPLETE'
}

# Kudu pipes the decoded script into Bash, where BASH_SOURCE has no element.
# A sourced file still has its own source path and must only define the function.
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  clean_node_runtime /home/site/wwwroot
fi
