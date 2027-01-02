# `tools/ic-build` — Integration Candidate Assembly (M2 & Wave 2)

Assembles the single-squash Integration Candidate branch (`ic/m2-<yyyymmdd>` from `origin/integration/m2`, or `ic/w2-<yyyymmdd>` from `origin/integration/w2`) on top of `origin/main`, generates public-safe acceptance matrices (`docs/delivery/M2-evidence.md` or `docs/delivery/W2-evidence.md`) plus `docs/delivery/evidence-index.md`, and drafts the `ic -> main` PR body (including the owner decision D300b gate-change list).

## M2 Usage

```bash
# Dry run: verifies integration/m2 push CI (verify+host SUCCESS, host not skipped),
# prints diffstat and files removed from main, and writes all outputs under artifacts/tmp/ic/
# without creating or pushing any branch.
corepack pnpm exec node tools/ic-build/cli.mjs --dry-run

# Live assembly (coordinator): verifies CI, creates ic/m2-<yyyymmdd> as one squash commit
# from origin/main with origin/integration/m2's tree, pushes ic/m2-<yyyymmdd>, and writes
# artifacts/tmp/ic/pr-body.md for opening the PR to main.
corepack pnpm exec node tools/ic-build/cli.mjs

# Refresh tracked docs/delivery/M2-evidence.md only (no CI/git push):
corepack pnpm exec node tools/ic-build/cli.mjs --evidence-only
```

## Wave-2 Usage (`--wave w2`)

```bash
# Dry run: verifies integration/w2 push CI, builds the validated W2 IC PR-body model
# (gates incl. install D316, NOT_VERIFIED blockers, supplementary checks, D300b audit list,
# known issues), and writes all outputs under artifacts/tmp/ic-w2/ without pushing any branch.
corepack pnpm exec node tools/ic-build/cli.mjs --wave w2 --dry-run

# Refresh tracked docs/delivery/W2-evidence.md and docs/delivery/evidence-index.md only:
corepack pnpm exec node tools/ic-build/cli.mjs --wave w2 --evidence-only

# Live Wave-2 assembly (coordinator; requires up-to-date committed docs/delivery/W2-evidence.md):
corepack pnpm exec node tools/ic-build/cli.mjs --wave w2
```

### Generated Wave-2 paths

- **Dry-run outputs (`--dry-run`):** `artifacts/tmp/ic-w2/W2-evidence.md`, `artifacts/tmp/ic-w2/evidence-index.md`, `artifacts/tmp/ic-w2/pr-body.md`, `artifacts/tmp/ic-w2/diffstat.txt`, `artifacts/tmp/ic-w2/removed-from-main.txt`, and `artifacts/tmp/ic-w2/ic-summary.json`.
- **Committed evidence paths (`--evidence-only` without `--dry-run`):** `docs/delivery/W2-evidence.md` and `docs/delivery/evidence-index.md`.

### Interpreting a `stale` or `missing` committed matrix

- **Dry run (`--wave w2 --dry-run`):** succeeds even when `docs/delivery/W2-evidence.md` is `missing` or `stale` (including when the fresh run clears the final `NOT_VERIFIED` blocker). The PR body explicitly flags the committed matrix as `**NOT YET COMMITTED**` or `**STALE**`, distinguishes fresh dry-run counts from committed counts, and never claims committed all-pass until `docs/delivery/W2-evidence.md` is refreshed and merged to `integration/w2`.
- **Live assembly (`--wave w2`):** fails closed and refuses to create or push `ic/w2-<yyyymmdd>` whenever `docs/delivery/W2-evidence.md` is `missing` or `stale`.

## Guards

- Enforces the pinned `pnpm` version from `package.json`'s `packageManager` (`corepack pnpm`).
- Refuses if the integration branch's latest push CI is not `completed/SUCCESS` with both `verify=SUCCESS` and `host=SUCCESS`.
- Refuses if `host` job `databaseId` is missing, annotations cannot be read (`gh api --paginate --slurp`), or any annotation has title `host skipped` (`NOT_VERIFIED`).
- Validates the structured Wave-2 PR-body model before rendering markdown (required gates, explicit counts, blocker consistency, template placeholder rejection) and validates all generated outputs against public-safety patterns (no local absolute paths, session IDs, or internal doc citations).
