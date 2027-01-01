# `tools/merge-pr` — Local Guarded Merge Train

Mechanical enforcement of PROCESS.md §§4–6 and a local FIFO/batched merge train for `integration/m2` (compensating for unavailable GitHub merge queues on private repos).

## Modes

### 1. Single-PR merge train
```bash
node tools/merge-pr/cli.mjs <PR-number> [--dry-run] [--coordinator] [--confirm-needs-resolved] [--ci-timeout-min 45]
```
Acquires the machine-wide FIFO lock (`~/.local/share/conductable/merge-train.lock`), validates guards, updates the branch if behind `origin/integration/m2`, polls CI on that head, re-checks all guards, merges with `gh pr merge <N> --squash --match-head-commit <head>`, and releases the lock.

### 2. Batched + bisecting merge train
```bash
node tools/merge-pr/cli.mjs --batch [PR1 PR2 ...] [--dry-run] [--coordinator] [--ci-timeout-min 45]
```
1. Acquires `~/.local/share/conductable/merge-train.lock` (atomic directory-rename + cross-process `O_EXCL` FIFO tickets + stale-PID takeover).
2. Selects queued PRs (explicit numbers or all open non-draft PRs targeting `integration/m2` ordered by `orderPrsForIntegration`) that are individually **green** (PR-level `host:SKIPPED` counts as satisfied; red `host` is rejected) and **approved**.
3. Builds one combined tip in a throwaway worktree (`origin/integration/m2` + each PR head in queue order via `--no-ff` merge). Any PR that conflicts during combine is evicted and its owning lane (`dsh-gem-<n>`) is notified via `agent-deck session send`.
4. Pushes the combined tip to `train/<batch-id>` (CI, including `host`, runs automatically on `train/**` pushes — no draft PR required), waits for the run, and always deletes `train/<batch-id>` afterwards.
5. **On green:** re-verifies `origin/integration/m2` did not drift, then merges each PR in the batch in exact tested order using `--match-head-commit <head>` (no re-CI between PRs).
6. **On red:** bisects the batch in half (`left`, `right`) and retries recursively. A failing single-PR batch is evicted and its owning lane is notified.

## Tested-Tip Equivalence Guarantee

While the machine-wide merge-train lock is held, no other train run can advance `origin/integration/m2`. Every PR in a tested batch is merged cleanly onto `baseSha` in queue order with zero conflict resolutions (`--no-ff` merge). Before merging any PR in the batch, the train re-verifies `origin/integration/m2 === baseSha` and squash-merges each PR in that exact same order with `--match-head-commit <pr.headRefOid>`. Therefore **the merged sequence on `integration/m2` produces the exact same tree as the tested `train/<batch-id>` tip**.
