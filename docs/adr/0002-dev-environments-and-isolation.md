# ADR-0002: Development environments, pinning and isolation

Status: Accepted.

## Decision
- Workspace layout: a local workspace root (any path; referred to as `<workspace>`) containing
  `{fleet,upstream/deepseek-harness,worktrees}`; the checkout directory `fleet/` keeps its historical
  path name (lane worktrees are bound to it).
  `upstream/deepseek-harness` is a read-only checkout at tag `dsh-v0.4.1-alpha.1`
  (`c66d0951`), matching the installed official Desktop build. It is never a conductable dependency.
- Primary integration baseline: the installed, unmodified official `DeepSeek Harness.app`
  0.4.1-alpha.1 (macOS arm64) and its CLI `Contents/Resources/runtime/cli/bin/dsh`. This is a
  preview; the owner-confirmed RC/stable target replaces it when available (`docs/upstream-matrix.md`).
- Every host run by tooling or tests uses an isolated `DSH_HOME` under `artifacts/tmp/` (or a per-test
  temp dir). The owner's `~/.dsh` is never used by tests. Provider credentials are not copied into the
  repo or into isolated homes by scripts; tests that need a logged-in account declare it and are run
  through the configured agent-deck profiles.
- Installed tool versions are recorded by `pnpm versions` into `artifacts/p0/versions.json`.

## Consequences
Isolated homes have no DSH credentials; tests needing a real DeepSeek model call must provision
credentials explicitly (env/`.credentials.yaml` outside the repo) and say so in their evidence.
