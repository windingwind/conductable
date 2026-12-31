# Implementation lanes (wave 1)

Coordinator: the Claude `deepseek-harness` session (merges, scheduling, cross-lane decisions).
Reviewer: Codex lane, brief in [`../review/codex-review-brief.md`](../review/codex-review-brief.md).

| Lane | Spec | Branch / worktree | Packages | Work package / probes |
| --- | --- | --- | --- | --- |
| L1 | [L1-api-session](L1-api-session.md) | `lane/L1-api-session` | api-v1 (common, session), session | W1 |
| L2 | [L2-provider-codex](L2-provider-codex.md) | `lane/L2-provider-codex` | provider-codex | W2b, P0-A, P0-E(codex) |
| L3 | [L3-provider-claude](L3-provider-claude.md) | `lane/L3-provider-claude` | provider-claude | W2c, P0-B, P0-E(claude) |
| L4 | [L4-provider-dsh](L4-provider-dsh.md) | `lane/L4-provider-dsh` | provider-dsh, host test harness | W2a, P0-C, P0-D(remote), P0-E(dsh) |
| L5 | [L5-org-messaging](L5-org-messaging.md) | `lane/L5-org-messaging` | api-v1 (organization, messaging), organization, messaging | W3 (minus agent-tools), P0-D(storage) |

Worktrees live at `/Volumes/xyw/deepseek-harness/worktrees/<lane>` and branch from `main`.
Wave 2 (assigned after wave-1 contracts merge): agent-tools (W3), coordination + conductor (W4),
channels + ui + custom client (W5), bundle/release/compat/install (W6).

## Rules for every lane

1. Read `AGENTS.md`, the spec pages cited in your lane file, `docs/architecture.md`,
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
6. Every new hidden assumption or trade-off → a row in `docs/assumptions.md` in the same commit.
   Package README stays short: purpose, public surface, configuration, limits. No experiment logs.
7. Small commits on your branch; PR description per `.github/pull_request_template.md`. Report to the
   coordinator at each milestone with: what is PASS (with evidence path) / NOT_VERIFIED / BLOCKED.
   When an assigned task is done, end the final message with exactly one line
   `===AGENTDECK_DONE=== status=<ok|fail> summary=<one line>`; for a question start a line with `NEED:`.
9. Integrate `main` into your branch (`git merge main`) when the coordinator announces a main update.
8. Contract changes in `packages/api-v1` are separate commits with a `.d.ts` diff in the message.
   Only the owning lane edits a subpath; consumers request changes through the coordinator.

## Shared test layout

- `tests/contracts/provider/` (L1): `runProviderContractSuite(factory)` — the minimum behaviour all
  three providers must pass (spec p.24). Provider lanes add `tests/contracts/provider-<x>.test.ts`.
- `tests/integration/support/` (L4): isolated-host helpers (spawn pinned `dsh` with temp `DSH_HOME`,
  link-install packages, wait for activation, collect logs). Other lanes consume, do not fork.
- Tests may import package sources by relative path (`../../packages/<pkg>/src/...`); package code may
  not (architecture test).
