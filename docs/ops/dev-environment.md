# Development environment

## Toolchain
`corepack enable` then `pnpm install --frozen-lockfile` (pnpm 11.28.5 from `packageManager`). Node
24.22.3 per `.node-version` (24.21.0 tolerated locally). If `corepack enable` cannot write to the
global bin dir, run commands as `corepack pnpm@11.28.5 <args>`.

## Gates
`pnpm lint | typecheck | build | test` (architecture + unit) are the per-PR deterministic gates.
`test:contract|integration|security|e2e:fake|compat`, `test:smoke:*`, `test:install` exit 3 with
`NOT_VERIFIED` until implemented. A lane completes a gate by adding real tests, never by changing
the runner.

## Running the official host in isolation
```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
export DSH_HOME="$PWD/artifacts/tmp/dsh-home-<purpose>"      # never ~/.dsh
pnpm build
"$DSH" plugin --profile conductable-dev add "$PWD/packages/<pkg>"   # dev link install
"$DSH" --profile conductable-dev --dump-config                     # verify '# == @conductable/<pkg>' layer
"$DSH" --profile conductable-dev                                   # boot; activation failures exit 1 and
                                                             # write $DSH_HOME/logs/startup-*.log
"$DSH" plugin --profile conductable-dev remove @conductable/<pkg>
```
Link installs warn that peers are not resolved from the link target; the host intercepts
`@deepseek-ai/*` peers at runtime. Link installs are for iteration only — install acceptance uses
packed tarballs via a staging registry (`scripts/test-install.mjs`, W6).

Isolated homes have no DeepSeek credentials. Tests that need a model call must provision credentials
from outside the repo and record that in the evidence. Codex / Claude / Antigravity / Pi real runs use
the accounts configured in the team's agent-deck profiles; never copy their auth files into the repo or
into fixtures.

## Evidence
Use `scripts/lib/evidence.mjs#writeEvidence` from smoke/integration drivers. Traces go to
`fixtures/traces/<provider>/<version>/<scenario>.jsonl` after redaction (tokens, account ids, unrelated
session content). Status vocabulary: PASS / FAIL / BLOCKED / NOT_VERIFIED / NOT_APPLICABLE.

## Upstream source
`../upstream/deepseek-harness` (tag `dsh-v0.4.1-alpha.1`). Read it for contracts and behaviour; do not
import from it, patch it, or build it unless reproducing an upstream issue (AGENTS.md).
Start with `docs/cordis-primer.md`, `docs/capability-seams.md`, `docs/user/develop/**`,
`docs/persistence-catalog.md`, `apps/cli/reference/README.md`.
