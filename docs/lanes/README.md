# Implementation lanes

Coordinator: the Claude `deepseek-harness` session (merges, scheduling, cross-lane decisions).
Reviewer: Codex lane, brief in [`../review/codex-review-brief.md`](../review/codex-review-brief.md).

| Lane | Spec | Branch / worktree | Packages | Work package / probes |
| --- | --- | --- | --- | --- |
| L1 | [L1-api-session](L1-api-session.md) | `lane/L1-api-session` | api-v1 (common, session), session | W1 |
| L2 | [L2-provider-codex](L2-provider-codex.md) | `lane/L2-provider-codex` | provider-codex | W2b, P0-A, P0-E(codex) |
| L3 | [L3-provider-claude](L3-provider-claude.md) | `lane/L3-provider-claude` | provider-claude | W2c, P0-B, P0-E(claude) |
| L4 | [L4-provider-dsh](L4-provider-dsh.md) | `lane/L4-provider-dsh` | provider-dsh, host test harness | W2a, P0-C, P0-D(remote), P0-E(dsh) |
| L5 | [L5-org-messaging](L5-org-messaging.md) | `lane/L5-org-messaging` | api-v1 (organization, messaging), organization, messaging | W3 (minus agent-tools), P0-D(storage) |

Remote: `windingwind/conductable` (private). Worktrees live at `/Volumes/xyw/deepseek-harness/worktrees/<lane>` and branch from `main`.
Wave 2 (assigned as wave-1 lanes free up): agent-tools (W3) → L5, spec [L5-agent-tools](L5-agent-tools.md);
coordination + conductor (W4), channels + ui + custom client (W5), bundle/release/compat/install (W6)
to be assigned.

## Rules for every lane

0. **Naming:** the project is **conductable**. Use that name for package names (`@conductable/*`),
   module/namespace names, service keys (`conductable*V1`), CLI/binary names, doc titles, README, PR
   titles, commit scopes and config keys. "DeepSeek Harness"/"DSH"/`dsh` only denote the upstream
   product or its CLI (e.g. the DSH provider in L4), never this project. The spec PDF keeps its working
   name *Fleet*; the local checkout directory `fleet/` is a path, not a name.

1. Read `AGENTS.md`, `docs/CODE_STYLE.md` (quality bar: core code of windingwind/web-falcor), the spec pages cited in your lane file, `docs/architecture.md`,
   `docs/assumptions.md`, and the relevant `requirements/R0x.yaml` before writing code.
2. Touch only the files your lane owns. Need a change elsewhere (root config, another lane's package,
   `tests/architecture`, `scripts/`, `requirements/`) → message the coordinator; do not edit.
   Exception: `pnpm-lock.yaml` changes from adding your own package's dependencies.
3. Test first: a failing contract/behaviour test, then implementation. Keep `pnpm lint typecheck build
   test` green on your branch. Never weaken an architecture test, runner, requirement or another
   lane's test to pass.
4. No placeholders presented as done, no mock results reported as real, no `capability=false` to dodge
   a MUST. If a real path is blocked: reproduce → try equivalent structured alternatives → record a
   BLOCKER (`docs/blockers/<lane>-<n>.md`: requirement, pinned versions, repro, trace, options) and
   message the coordinator. Continue unblocked work.
5. Real runs: isolated `DSH_HOME` under `artifacts/tmp/`; Codex/Claude/DSH accounts are the ones
   configured in agent-deck; never commit credentials or unredacted traces. Redacted traces go to
   `fixtures/traces/<provider>/<version>/<scenario>.jsonl`.
6. Every new hidden assumption or trade-off → a row in `docs/assumptions/<lane>.md` (project-wide: `docs/assumptions.md`) in the same commit.
   Package README stays short: purpose, public surface, configuration, limits. No experiment logs.
7. Small commits on your branch; PR description per `.github/pull_request_template.md`. Report to the
   coordinator at each milestone with: what is PASS (with evidence path) / NOT_VERIFIED / BLOCKED.
   When an assigned task is done, end the final message with exactly one line
   `===AGENTDECK_DONE=== status=<ok|fail> summary=<one line>`; for a question start a line with `NEED:`.
9. Integrate `main` into your branch (`git merge main`) when the coordinator announces a main update.
8. Contract changes in `packages/api-v1` are separate commits with a `.d.ts` diff in the message.
   Only the owning lane edits a subpath; consumers request changes through the coordinator.

## PR flow

1. Commit on your lane branch in your worktree; `git push -u origin lane/<id>`.
2. Open a PR to `main` with `gh pr create` (existing gh login; no new tokens). Title
   `<scope>: <summary>` with a conductable scope (e.g. `session:`, `provider-codex:`). Body per
   `.github/pull_request_template.md`: what changed, requirement/test ids, tests run with results,
   evidence paths, every hidden assumption/trade-off, and confirmation that `docs/CODE_STYLE.md` was
   followed.
3. CI must be green (checks, gates, secret-scan). Codex reviews (`gh pr diff`) and posts a PR comment
   starting `VERDICT: APPROVE` or `VERDICT: REQUEST-CHANGES`. Fix, push, re-request review via the
   coordinator.
4. The coordinator squash-merges APPROVE + green PRs in dependency order and updates
   `docs/PROGRESS.md`. On conflicts, rebase your branch on `origin/main` and force-push **your own
   lane branch only** (`--force-with-lease`). Never push to `main`; CI flags any `main` commit not from a
   merged PR.
5. Fix only Blocker/Major review findings (and cheap Minors); the coordinator posts a triage comment
   when scope needs trimming. Follow-ups are not part of the milestone.
6. Credential-dependent tests (real Codex, Claude, DSH-model runs) are not run by GitHub CI; run them
   locally in isolated homes and put the command, versions and result in the PR body. Real-host tests
   with a scripted model run in CI (job `host`). Suites:
   `tests/integration/` is deterministic (no host, no credentials) and runs in CI; `tests/host/`
   needs the pinned DSH CLI (`pnpm test:host`, CI job `host` on a GitHub-hosted macOS runner with a pinned vendor DSH download); `tests/probes/` needs real provider credentials
   (`pnpm test:probes`). Put each test in the directory matching what it needs.
   Real-host suites (`test:host`, `test:probes`, `test:smoke:*`, `test:install`) take a machine-wide lock
   (`scripts/with-host-lock.mjs`), so only one runs on this Mac at a time; run them
   through these pnpm scripts, not `vitest` directly. Deterministic suites stay parallel.
7. Pushes to `main` are refused locally by `scripts/git-hooks/pre-push` (installed into the shared
   hooks directory by `sh scripts/install-git-hooks.sh`; already installed for all worktrees on this
   machine).
8. One PR per milestone; keep PRs reviewable (prefer < ~800 changed lines excluding generated files).

## Shared test layout

- `tests/contracts/provider/` (L1): `runProviderContractSuite(factory)` — the minimum behaviour all
  three providers must pass (spec p.24). Provider lanes add `tests/contracts/provider-<x>.test.ts`.
- Traces: `fixtures/traces/<provider>/` belongs to the provider lane (dsh → L4, codex → L2, claude → L3);
  `fixtures/traces/storage/` belongs to L5.
- `tests/integration/support/` (L4): isolated-host helpers (spawn pinned `dsh` with temp `DSH_HOME`,
  link-install packages, wait for activation, collect logs). Other lanes consume, do not fork.
- Real smoke drivers: `tests/smoke/<target>.mjs` belongs to the provider lane (dsh → L4, codex → L2,
  claude → L3); contract and rules in `tests/smoke/README.md`. `scripts/smoke.mjs` (coordinator) dispatches.
- Tests may import package sources by relative path (`../../packages/<pkg>/src/...`); package code may
  not (architecture test).
