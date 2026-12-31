#!/usr/bin/env bash
# Runs one gate. Exit 3 from the runner means "no tests yet" (NOT_VERIFIED): reported as a
# warning so build-out PRs stay mergeable. Every other non-zero exit fails CI.
set -u
pnpm "$1"
code=$?
if [ "$code" -eq 3 ]; then
  echo "::warning title=NOT_VERIFIED::$1 has no tests yet"
  exit 0
fi
exit "$code"
