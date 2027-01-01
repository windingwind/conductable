# `tools/merge-pr` — Local Guarded Merge Train

Mechanical enforcement of owner decisions D303 and D310 and a local FIFO/batched merge train for allowlisted integration bases (`integration/m2`, `integration/w2`; never `main`).

## Modes

### 1. Single-PR merge train
```bash
node tools/merge-pr/cli.mjs <PR-number> [--base integration/m2|integration/w2] [--dry-run] [--coordinator] [--confirm-needs-resolved] [--ci-timeout-min 45]
```
Acquires the machine-wide FIFO lock (`~/.local/share/conductable/merge-train.lock`), validates guards (including the D310 backflow guard refusing any PR into `integration/m2` containing `integration/w2`-only commits), updates the branch if behind `origin/<base>`, polls CI on that head, re-checks all guards, merges with `gh pr merge <N> --squash --match-head-commit <head>`, and releases the lock.

### 2. Batched + bisecting merge train
```bash
node tools/merge-pr/cli.mjs --batch [PR1 PR2 ...] [--base integration/m2|integration/w2] [--dry-run] [--coordinator] [--ci-timeout-min 45]
```
1. Acquires `~/.local/share/conductable/merge-train.lock` (atomic directory-rename + cross-process `O_EXCL` FIFO tickets + stale-PID takeover).
2. Selects queued PRs (explicit numbers or all open non-draft PRs targeting `<base>`), applying stable coordinator priority ordering from `priority-<baseSlug>.txt` (fallback: `priority-<short>.txt`, and legacy `priority.txt` for `integration/m2`; top first; unlisted PRs preserve caller/enqueue order), and filters to PRs that are individually **green** (`verify=SUCCESS`, explicit `host=SUCCESS` or `SKIPPED`; red/pending/missing `host` is rejected) and **approved** (supporting authoritative line-2 `Reviewer: <handle> at <sha>` signatures and conflict-free sync-merge carry-over).
3. Builds one combined tip in a throwaway worktree (`origin/<base>` + one `git merge --squash` commit per PR in priority order, matching `gh pr merge --squash`), recording each prefix tree SHA. Any PR that conflicts during combine is evicted and its owning lane (`dsh-gem-<n>`) is notified via `agent-deck session send`.
4. Pushes the combined tip to `train/<baseSlug>-<batch-id>` (CI runs `verify` and `host` on `train/**` pushes — no draft PR required), waits for `verify=SUCCESS` and `host=SUCCESS` (allowing PR-only `main-via-pr` to be `SKIPPED`), checks all pages of the `host` check-run annotations API for a `host skipped` warning annotation, and always deletes `train/<baseSlug>-<batch-id>` afterwards.
   - If `host` carries a `host skipped` warning annotation, it is treated as `NOT_VERIFIED`: the batch is held without merging unless the base's priority file contains `allow-host-skip`, in which case each merged PR receives a `host skipped: <reason>` comment. Missing `host` job IDs or unreadable annotations always hold the batch as `NOT_VERIFIED`.
5. **On green:** re-verifies `origin/<base>` did not drift, re-validates each PR's latest verdict and head SHA before merging, verifies each intermediate/final base tree SHA against the tested prefix tree SHAs, merges each PR in exact tested order using `--match-head-commit <head>` (no re-CI between PRs), and notifies the owning lane (`merged #N <sha>`). If a PR becomes ineligible mid-train, stops and rebuilds the remaining batch.
6. **On red:** bisects the batch in half (`left`, `right`) and retries recursively. A failing single-PR batch is evicted and its owning lane is notified.

### 3. Self-driving two-base queue, forward sync & `launchd` daemon
```bash
node tools/merge-pr/cli.mjs enqueue <PR-number> [--base integration/m2|integration/w2] [--coordinator]
node tools/merge-pr/cli.mjs dequeue <PR-number> [--base integration/m2|integration/w2]
node tools/merge-pr/cli.mjs queue [--base integration/m2|integration/w2]
node tools/merge-pr/cli.mjs daemon [--base integration/m2|integration/w2] [--dry-run]
CONDUCTABLE_COORDINATOR_SESSION=<session-id> bash tools/merge-pr/install.sh
bash tools/merge-pr/uninstall.sh
```
- **Per-base queues & priorities:** Queues live under `~/.local/share/conductable/merge-train/queue/<baseSlug>/pr-<N>.json` (preserving legacy flat `queue/pr-<N>.json` for `integration/m2`). `enqueue <N>` auto-detects `baseRefName` when `--base` is omitted and refuses non-allowlisted bases (including `main`).
- **Execution order:** Each daemon cycle batches `integration/m2` first, then forward-syncs `integration/m2` -> `integration/w2` with a `--no-ff` merge commit, then batches `integration/w2`.
- **Conflict hold:** If forward sync conflicts, no auto-resolve is performed and the coordinator is alarmed via `CONDUCTABLE_COORDINATOR_SESSION`; on any forward-sync conflict or error, `integration/w2` batching is held with its queue preserved until resolved.

## Tested-Tip Equivalence Guarantee

While the machine-wide merge-train lock is held, no other train run can advance `origin/<base>`. Every PR in a tested batch is combined onto `baseSha` in queue order using **one squash commit per PR** (`git merge --squash`), matching the exact semantics of `gh pr merge --squash` even when two PRs share history. Before merging each PR, the train verifies `origin/<base>` matches the expected prefix tree SHA and merges with `--match-head-commit <pr.headRefOid>`, and after the final merge verifies `origin/<base>^{tree} === testedTreeSha`. Therefore **the merged sequence on each allowlisted base is verified to equal the tested `train/<baseSlug>-<batch-id>` tip**.
