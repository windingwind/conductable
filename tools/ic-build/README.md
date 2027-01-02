# `tools/ic-build` — M2 Integration Candidate Assembly

Assembles the single-squash Integration Candidate branch `ic/m2-<yyyymmdd>` from `origin/main` using `origin/integration/m2`'s exact tree, generates public-safe `docs/delivery/M2-evidence.md`, and drafts the `ic -> main` PR body (including the owner decision D300b gate-change list).

## Usage

```bash
# Dry run: verifies integration/m2 push CI (verify+host SUCCESS, host not skipped),
# prints diffstat and files removed from main, and writes all outputs under artifacts/tmp/ic/
# without creating or pushing any branch.
node tools/ic-build/cli.mjs --dry-run

# Live assembly (coordinator): verifies CI, creates ic/m2-<yyyymmdd> as one squash commit
# from origin/main with origin/integration/m2's tree, pushes ic/m2-<yyyymmdd>, and writes
# artifacts/tmp/ic/pr-body.md for opening the PR to main.
node tools/ic-build/cli.mjs

# Refresh tracked docs/delivery/M2-evidence.md only (no CI/git push):
node tools/ic-build/cli.mjs --evidence-only
```

## Guards

- Refuses if `origin/integration/m2`'s latest push CI is not `completed/SUCCESS` with both `verify=SUCCESS` and `host=SUCCESS`.
- Refuses if `host` job `databaseId` is missing, annotations cannot be read (`gh api --paginate --slurp`), or any annotation has title `host skipped` (`NOT_VERIFIED`).
- Validates generated `M2-evidence.md` and `pr-body.md` against public-safety patterns (no local absolute paths, session IDs, or internal doc citations).
