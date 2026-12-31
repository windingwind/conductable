#!/bin/sh
# Installs the repository's pre-push hook into this clone's shared hooks directory, which every
# worktree uses. Refuses to overwrite a different existing hook or to install where git would not run
# it (custom core.hooksPath), so the guard is never silently missing. Run: sh scripts/install-git-hooks.sh
set -eu
root=$(git rev-parse --show-toplevel)
source_hook="$root/scripts/git-hooks/pre-push"

if [ -n "$(git config --get core.hooksPath || true)" ]; then
  echo "install-git-hooks: core.hooksPath is set; add $source_hook to that directory manually." >&2
  exit 1
fi

target=$(git rev-parse --git-path hooks/pre-push)
if [ -e "$target" ] || [ -L "$target" ]; then
  if cmp -s "$source_hook" "$target"; then
    if [ ! -x "$target" ]; then
      echo "install-git-hooks: $target is not executable, so git ignores it; run: chmod +x $target" >&2
      exit 1
    fi
    echo "pre-push already installed at $target"
    exit 0
  fi
  echo "install-git-hooks: a different hook exists at $target; merge its checks with $source_hook manually." >&2
  exit 1
fi

mkdir -p "$(dirname "$target")"
cp "$source_hook" "$target"
chmod +x "$target"
echo "installed pre-push at $target"
