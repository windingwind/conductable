#!/usr/bin/env bash
# Runs one gate in CI. Exit 3 is downgraded to a NOT_VERIFIED warning only when the runner wrote the
# pending-discovery marker (the suite is listed in tests/pending-gates.json and has no tests). Any
# other non-zero exit, including a stray 3 from a child process, fails the job.
set -u
script="$1"
suite="${script#test:}"
[ "$suite" = "e2e:fake" ] && suite="e2e"
pnpm "$script"
code=$?
if [ "$code" -eq 3 ]; then
  if [ -f "artifacts/tmp/gate-${suite}.pending" ]; then
    echo "::warning title=NOT_VERIFIED::${script} is a pending gate with no tests yet"
    exit 0
  fi
  exit 1
fi
exit "$code"
