#!/bin/sh
# Installs the repository's git hooks into the shared hooks directory, which every worktree of this
# clone uses. Run once per clone: sh scripts/install-git-hooks.sh
set -eu
root=$(git rev-parse --show-toplevel)
hooks=$(git rev-parse --git-common-dir)/hooks
mkdir -p "$hooks"
cp "$root/scripts/git-hooks/pre-push" "$hooks/pre-push"
chmod +x "$hooks/pre-push"
echo "installed pre-push into $hooks"
