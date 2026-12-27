#!/usr/bin/env bash
set -euo pipefail

clean_node_runtime() {
  local root="$1"
  case "$root" in /*/site/wwwroot) ;; *) echo 'Unexpected application root; refusing cleanup.' >&2; return 1 ;; esac
  if [ "$(pwd -P)" != "$root" ] || [ -L "$root" ] ||
     [ -L .next ]; then
    echo 'Unexpected application root or cache symlink; refusing cleanup.' >&2
    return 1
  fi
  # Next writes both while the site runs. route-cache holds copies of finished pages, named after the
  # page and not the build, so the next release would go on serving them.
  local generated=(.next/cache .next/server/route-cache) folder
  for folder in "${generated[@]}"; do
    if [ -L "$folder" ] || { [ -e "$folder" ] && [ ! -d "$folder" ]; }; then
      echo 'Unexpected Next cache type or symlink; refusing cleanup.' >&2
      return 1
    fi
    if [ -d "$folder" ] && [ "$(realpath "$folder")" != "$root/$folder" ]; then
      echo 'Next cache is outside the application root; refusing cleanup.' >&2
      return 1
    fi
  done

  # These are generated build/runtime artifacts, not application uploads. Old
  # Oryx archives otherwise replace freshly deployed node_modules at startup.
  for artifact in oryx-manifest.toml node_modules.tar.zst node_modules.tar.gz node_modules.tar; do
    if [ -e "$artifact" ] || [ -L "$artifact" ]; then echo "Removing generated artifact: $artifact"; fi
    rm -f -- "$artifact"
  done
  if [ -L node_modules ]; then rm -- node_modules; fi
  for folder in "${generated[@]}"; do
    if [ -d "$folder" ]; then rm -rf -- "$folder"; fi
  done
  echo 'Removed generated Next caches and legacy Oryx runtime artifacts.'
  echo 'APP_SERVICE_NODE_CLEANUP_COMPLETE'
}

# Kudu pipes the decoded script into Bash, where BASH_SOURCE has no element.
# A sourced file still has its own source path and must only define the function.
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  clean_node_runtime /home/site/wwwroot
fi
