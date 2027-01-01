/**
 * Batched + bisecting merge train (`tools/merge-pr/batch.mjs`).
 *
 * Holds the machine-wide FIFO merge-train lock (`~/.local/share/conductable/merge-train.lock`),
 * builds one combined tip from `origin/integration/m2` plus every queued PR that is individually
 * green (PR-level `host:SKIPPED` allowed; red `host` rejected) and approved, pushes it to a
 * throwaway branch `train/<batch-id>` (triggering CI including `host` on `train/**` pushes,
 * no draft PR needed), waits once for that combined run, and:
 *   - On green: verifies `origin/integration/m2` did not drift, merges each PR in exact tested
 *     order with `--match-head-commit` (no re-CI between them), and deletes `train/<batch-id>`.
 *   - On red: bisects the batch in half and retries recursively; a failing single-PR batch (or
 *     any PR that conflicts during combine) is evicted and its owning lane is notified via
 *     `agent-deck session send`.
 *
 * Tested-tip equivalence guarantee:
 *   While holding the machine-wide merge-train lock, no other train run can advance
 *   `origin/integration/m2`. Each PR in the tested batch is merged cleanly onto `baseSha` in
 *   queue order without conflict resolution (`--no-ff` merge); before merging, we re-verify
 *   `origin/integration/m2 === baseSha` and merge each PR in that exact same order with
 *   `--match-head-commit <pr.headRefOid>`. Therefore the resulting `integration/m2` tree equals
 *   the tested `train/<batch-id>` tip.
 *
 * Zero external dependencies.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { laneFromBranch, orderPrsForIntegration, sessionForLane } from '../ic-dryrun/index.mjs'
import {
  checkStaticGuards,
  collectAcceptedHeads,
  createLiveAdapter,
  evaluateChecks,
  evaluateVerdicts,
} from './index.mjs'
import { acquireTrainLock, DEFAULT_TRAIN_LOCK_DIR } from './train-lock.mjs'

const AUTHORIZED_BASE = 'integration/m2'
const EXEC_TIMEOUT_MS = 30_000
const DEFAULT_CI_TIMEOUT_MS = 45 * 60_000
const DEFAULT_CI_POLL_MS = 15_000
const DEFAULT_LOCK_TIMEOUT_MS = 90 * 60_000
const DEFAULT_LOCK_POLL_MS = 5_000

/** Jobs that are PR-only and legitimately `SKIPPED` on `train/**` pushes. */
export const TRAIN_PUSH_ALLOWED_SKIPPED_JOBS = ['main-via-pr', 'api-diff', 'host-scope']
/** Complete set of jobs that MUST conclude `SUCCESS` on a `train/**` push run. */
export const TRAIN_PUSH_REQUIRED_JOBS = [
  'checks',
  'gates (test:integration)',
  'gates (test:contract)',
  'gates (test:security)',
  'gates (test:e2e:fake)',
  'gates (test:compat)',
  'secret-scan',
  'host',
]

/**
 * Runs a git command synchronously and returns `{ status, stdout, stderr }`.
 * @param {readonly string[]} args
 * @param {string} cwd
 */
function runGit(args, cwd) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

/**
 * Creates the live batch adapter using `git`, `gh`, and `agent-deck`.
 * @param {{ repo: string, baseBranch: string, repoRoot: string }} opts
 */
export function createLiveBatchAdapter({ repo, baseBranch, repoRoot }) {
  const baseAdapter = createLiveAdapter({ repo, baseBranch })

  return {
    ...baseAdapter,
    listOpenPrNumbers() {
      const raw = execFileSync(
        'gh',
        [
          'pr',
          'list',
          '--repo',
          repo,
          '--base',
          baseBranch,
          '--state',
          'open',
          '--limit',
          '50',
          '--json',
          'number,title,headRefName,baseRefName,headRefOid,isDraft',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      const prs = JSON.parse(raw).filter((p) => !p.isDraft)
      const { ordered } = orderPrsForIntegration(prs, baseBranch)
      return ordered.map((p) => Number(p.number))
    },
    getBaseSha() {
      const fetchRes = runGit(['fetch', '--no-tags', '--quiet', 'origin', baseBranch], repoRoot)
      if (fetchRes.status !== 0) {
        throw new Error(`git fetch origin ${baseBranch} failed: ${fetchRes.stderr.trim()}`)
      }
      const rev = runGit(['rev-parse', `origin/${baseBranch}`], repoRoot)
      if (rev.status !== 0) {
        throw new Error(`git rev-parse origin/${baseBranch} failed: ${rev.stderr.trim()}`)
      }
      return rev.stdout.trim()
    },
    getBaseTreeSha() {
      const fetchRes = runGit(['fetch', '--no-tags', '--quiet', 'origin', baseBranch], repoRoot)
      if (fetchRes.status !== 0) {
        throw new Error(`git fetch origin ${baseBranch} failed: ${fetchRes.stderr.trim()}`)
      }
      const rev = runGit(['rev-parse', `origin/${baseBranch}^{tree}`], repoRoot)
      if (rev.status !== 0) {
        throw new Error(`git rev-parse origin/${baseBranch}^{tree} failed: ${rev.stderr.trim()}`)
      }
      return rev.stdout.trim()
    },
    /**
     * Combines `baseSha` + `prs` in exact queue order using one squash commit per PR
     * (matching `gh pr merge --squash` so shared-history PRs produce the identical tree),
     * records each prefix `treeSha`, pushes `train/<batchId>` to `origin`, and always
     * cleans up the local throwaway worktree.
     */
    combineAndPush({ batchId, baseSha, prs }) {
      const branchName = `train/${batchId}`
      const worktreeDir = resolve(repoRoot, 'artifacts/tmp', `merge-train-${batchId}`)
      mkdirSync(resolve(repoRoot, 'artifacts/tmp'), { recursive: true })
      const addRes = runGit(['worktree', 'add', '--detach', worktreeDir, baseSha], repoRoot)
      if (addRes.status !== 0) {
        throw new Error(`git worktree add failed: ${addRes.stderr.trim()}`)
      }
      const merged = []
      const conflicted = []
      const prefixTrees = []
      try {
        for (const pr of prs) {
          const fetchPr = runGit(['fetch', '--no-tags', '--quiet', 'origin', `refs/pull/${pr.number}/head`], worktreeDir)
          if (fetchPr.status !== 0) {
            conflicted.push({ pr, files: [], reason: `git fetch PR #${pr.number} failed: ${fetchPr.stderr.trim()}` })
            continue
          }
          const squashRes = runGit(['merge', '--squash', pr.headRefOid], worktreeDir)
          if (squashRes.status !== 0) {
            const diffFiles = runGit(['diff', '--name-only', '--diff-filter=U'], worktreeDir)
            const files = diffFiles.stdout.trim().split('\n').filter(Boolean)
            runGit(['reset', '--hard', 'HEAD'], worktreeDir)
            runGit(['clean', '-fd'], worktreeDir)
            conflicted.push({ pr, files, reason: `merge conflict on ${files.join(', ') || 'unknown files'}` })
            continue
          }
          const commitRes = runGit(
            [
              '-c',
              'user.name=conductable-merge-train',
              '-c',
              'user.email=merge-train@conductable.local',
              'commit',
              '--allow-empty',
              '-m',
              `merge-train: squash #${pr.number} (${pr.headRefOid.slice(0, 7)})`,
            ],
            worktreeDir,
          )
          if (commitRes.status !== 0) {
            runGit(['reset', '--hard', 'HEAD'], worktreeDir)
            conflicted.push({ pr, files: [], reason: `squash commit failed: ${commitRes.stderr.trim()}` })
            continue
          }
          const stepTree = runGit(['rev-parse', 'HEAD^{tree}'], worktreeDir).stdout.trim()
          merged.push(pr)
          prefixTrees.push({ number: pr.number, treeSha: stepTree })
        }

        if (merged.length === 0) {
          return { branchName, combinedHead: null, treeSha: null, prefixTrees, merged, conflicted }
        }

        const headRes = runGit(['rev-parse', 'HEAD'], worktreeDir)
        const treeRes = runGit(['rev-parse', 'HEAD^{tree}'], worktreeDir)
        const combinedHead = headRes.stdout.trim()
        const treeSha = treeRes.stdout.trim()

        const pushRes = runGit(['push', 'origin', `${combinedHead}:refs/heads/${branchName}`], worktreeDir)
        if (pushRes.status !== 0) {
          throw new Error(`git push origin ${branchName} failed: ${pushRes.stderr.trim()}`)
        }
        return { branchName, combinedHead, treeSha, prefixTrees, merged, conflicted }
      } finally {
        runGit(['worktree', 'remove', '--force', worktreeDir], repoRoot)
        rmSync(worktreeDir, { recursive: true, force: true })
      }
    },
    deleteRemoteBranch(branchName) {
      const res = runGit(['push', 'origin', '--delete', branchName], repoRoot)
      if (res.status !== 0) {
        throw new Error(`git push origin --delete ${branchName} failed (exit ${res.status}): ${res.stderr.trim()}`)
      }
    },
    /**
     * Queries the latest push workflow run for `train/<batchId>` at `combinedHead`,
     * including per-job conclusions so we verify `host` ran and concluded `SUCCESS`.
     */
    getTrainRunStatus({ branchName, combinedHead }) {
      const listRaw = execFileSync(
        'gh',
        [
          'run',
          'list',
          '--repo',
          repo,
          '--branch',
          branchName,
          '--event',
          'push',
          '--limit',
          '5',
          '--json',
          'databaseId,headSha,status,conclusion',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      const runs = JSON.parse(listRaw)
      const run = Array.isArray(runs) ? runs.find((r) => r.headSha === combinedHead) : null
      if (!run) return { state: 'pending', detail: 'workflow run not created yet' }

      const viewRaw = execFileSync(
        'gh',
        ['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'status,conclusion,jobs'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      const details = JSON.parse(viewRaw)
      const jobs = Array.isArray(details.jobs) ? details.jobs : []
      const checks = jobs.map((j) => ({
        name: String(j.name ?? ''),
        status: String(j.status ?? ''),
        conclusion: j.conclusion ? String(j.conclusion) : '',
      }))

      // On the combined train tip, PR-only jobs (main-via-pr, api-diff, host-scope) may be SKIPPED,
      // while all push jobs including all 5 gates and host MUST run and conclude SUCCESS.
      const evalRes = evaluateChecks(checks, {
        allowSkippedHost: false,
        allowedSkippedChecks: TRAIN_PUSH_ALLOWED_SKIPPED_JOBS,
        requiredChecks: TRAIN_PUSH_REQUIRED_JOBS,
      })
      if (evalRes.failed.length > 0) {
        return { state: 'failed', detail: `failed=[${evalRes.failed.join(', ')}]` }
      }
      if (evalRes.ok && String(details.status ?? '').toLowerCase() === 'completed') {
        const conclusion = String(details.conclusion ?? '').toUpperCase()
        if (conclusion === 'SUCCESS') return { state: 'passed', detail: 'all jobs including host succeeded' }
        return { state: 'failed', detail: `run concluded ${conclusion}` }
      }
      return {
        state: 'pending',
        detail: `pending=[${evalRes.pending.join(', ')}] missing=[${evalRes.missing.join(', ')}]`,
      }
    },
    notifyLane(sessionTitle, message) {
      execFileSync('agent-deck', ['session', 'send', sessionTitle, '--no-tag', '--no-wait', message], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      })
    },
  }
}

/**
 * Validates that a single PR is individually eligible for the batch merge train:
 * OPEN, targeting `integration/m2`, passes ownership/coordinator/NEED guards,
 * green on its own (PR-level `host:SKIPPED` allowed; red `host` rejected), and approved.
 *
 * @param {{
 *   pr: any,
 *   baseBranch: string,
 *   baseRef: string,
 *   adapter: any,
 *   coordinator: boolean,
 *   confirmNeedsResolved: boolean,
 * }} ctx
 * @returns {{ ok: boolean, reason?: string }}
 */
export function validateBatchCandidate({ pr, baseBranch, baseRef, adapter, coordinator, confirmNeedsResolved }) {
  const staticFailure = checkStaticGuards({
    pr,
    prNumber: pr.number,
    baseBranch,
    coordinator,
    confirmNeedsResolved,
  })
  if (staticFailure) return { ok: false, reason: staticFailure.message }

  const checksRes = evaluateChecks(pr.checks, { allowSkippedHost: true })
  if (!checksRes.ok) {
    const parts = []
    if (checksRes.failed.length > 0) parts.push(`failed=[${checksRes.failed.join(', ')}]`)
    if (checksRes.pending.length > 0) parts.push(`pending=[${checksRes.pending.join(', ')}]`)
    if (checksRes.missing.length > 0) parts.push(`missing=[${checksRes.missing.join(', ')}]`)
    return { ok: false, reason: `checks not green: ${parts.join('; ')}` }
  }

  const acceptedHeads = collectAcceptedHeads(pr.headRefOid, baseRef, adapter)
  const verdictRes = evaluateVerdicts(pr, acceptedHeads)
  if (!verdictRes.ok) return { ok: false, reason: `review gate failed: ${verdictRes.reason}` }

  return { ok: true }
}

/**
 * Notifies the owning lane session when a PR is evicted from the merge train.
 * @param {any} adapter
 * @param {{ number: number, headRefName: string, headRefOid: string }} pr
 * @param {string} reason
 * @param {(msg: string) => void} log
 */
function evictAndNotify(adapter, pr, reason, log) {
  const lane = laneFromBranch(String(pr.headRefName ?? ''))
  const session = sessionForLane(lane)
  const msg = `Merge train evicted PR #${pr.number} (${pr.headRefOid.slice(0, 7)}): ${reason}. Please fix and re-queue.`
  log(`[merge-train] ${msg}`)
  if (session) {
    try {
      adapter.notifyLane(session, msg)
    } catch (err) {
      log(`[merge-train] warning: failed to notify ${session}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * Runs the batched + bisecting merge train under the machine-wide FIFO lock.
 *
 * @param {{
 *   prNumbers?: readonly number[],
 *   dryRun?: boolean,
 *   coordinator?: boolean,
 *   confirmNeedsResolved?: boolean,
 *   repo?: string,
 *   repoRoot?: string,
 *   baseBranch?: string,
 *   lockDir?: string,
 *   lockTimeoutMs?: number,
 *   lockPollMs?: number,
 *   ciTimeoutMs?: number,
 *   ciPollMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (message: string) => void,
 *   makeBatchId?: () => string,
 *   acquireLock?: typeof acquireTrainLock,
 *   adapter?: ReturnType<typeof createLiveBatchAdapter>,
 * }} [options]
 */
export async function runBatchMergeTrain(options = {}) {
  const {
    prNumbers,
    dryRun = false,
    coordinator = false,
    confirmNeedsResolved = false,
    repo = 'windingwind/conductable',
    repoRoot = process.cwd(),
    baseBranch = AUTHORIZED_BASE,
    lockDir = process.env.CONDUCTABLE_MERGE_TRAIN_LOCK || DEFAULT_TRAIN_LOCK_DIR,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    lockPollMs = DEFAULT_LOCK_POLL_MS,
    ciTimeoutMs = DEFAULT_CI_TIMEOUT_MS,
    ciPollMs = DEFAULT_CI_POLL_MS,
    now = Date.now,
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    log = (message) => console.error(message),
    makeBatchId = () => `${now()}-${randomBytes(3).toString('hex')}`,
    acquireLock = acquireTrainLock,
  } = options

  if (baseBranch !== AUTHORIZED_BASE) {
    return {
      ok: false,
      merged: [],
      evicted: [],
      skipped: [],
      message: `merge-pr train only targets ${AUTHORIZED_BASE} (got ${baseBranch})`,
    }
  }

  const adapter = options.adapter ?? createLiveBatchAdapter({ repo, baseBranch, repoRoot })
  const baseRef = `origin/${baseBranch}`

  const mergedAll = []
  const evictedAll = []
  const skippedAll = []

  const runInsideLock = async () => {
    const requestedNumbers =
      Array.isArray(prNumbers) && prNumbers.length > 0 ? [...prNumbers] : adapter.listOpenPrNumbers()

    if (requestedNumbers.length === 0) {
      return { ok: true, merged: [], evicted: [], skipped: [], message: 'no open PRs eligible for batch merge train' }
    }

    // Fetch & validate each candidate PR individually in queue order
    const eligible = []
    for (const num of requestedNumbers) {
      adapter.fetch(num)
      const pr = adapter.viewPr(num)
      const check = validateBatchCandidate({ pr, baseBranch, baseRef, adapter, coordinator, confirmNeedsResolved })
      if (!check.ok) {
        skippedAll.push({ number: num, reason: check.reason })
        log(`[merge-train] skipping PR #${num}: ${check.reason}`)
        continue
      }
      eligible.push(pr)
    }

    if (eligible.length === 0) {
      return {
        ok: true,
        merged: [],
        evicted: [],
        skipped: skippedAll,
        message: `no eligible green+approved PRs in batch (skipped ${skippedAll.length})`,
      }
    }

    if (dryRun) {
      return {
        ok: true,
        merged: [],
        evicted: [],
        skipped: skippedAll,
        eligible: eligible.map((p) => p.number),
        message: `dry-run OK: would batch-test [${eligible.map((p) => `#${p.number}`).join(', ')}] on train/<batch-id> and merge in order`,
      }
    }

    /**
     * Tests `batch` on a throwaway `train/<batchId>` push. On green, merges each PR in order with
     * `--match-head-commit`. On red, bisects in half and retries recursively; evicts culprit(s).
     * @param {any[]} batch
     */
    async function processBatch(batch) {
      if (batch.length === 0) return

      const baseSha = adapter.getBaseSha()
      const batchId = makeBatchId()
      const batchLabel = batch.map((p) => `#${p.number}`).join(', ')
      log(`[merge-train] building train/${batchId} from ${baseSha.slice(0, 7)} + [${batchLabel}]`)

      const combined = adapter.combineAndPush({ batchId, baseSha, prs: batch })
      for (const c of combined.conflicted) {
        evictAndNotify(adapter, c.pr, c.reason, log)
        evictedAll.push({ number: c.pr.number, reason: c.reason })
      }

      const activeBatch = combined.merged
      if (activeBatch.length === 0 || !combined.combinedHead) return

      let runOutcome = { state: 'pending', detail: '' }
      try {
        const deadline = now() + ciTimeoutMs
        let lastDetail = ''
        for (;;) {
          runOutcome = adapter.getTrainRunStatus({
            branchName: combined.branchName,
            combinedHead: combined.combinedHead,
          })
          if (runOutcome.state === 'passed' || runOutcome.state === 'failed') break
          if (now() >= deadline) {
            runOutcome = { state: 'failed', detail: `timed out after ${ciTimeoutMs} ms (${runOutcome.detail})` }
            break
          }
          if (runOutcome.detail !== lastDetail) {
            log(`[merge-train] waiting on ${combined.branchName} (${combined.combinedHead.slice(0, 7)}): ${runOutcome.detail}`)
            lastDetail = runOutcome.detail
          }
          await sleep(ciPollMs)
        }
      } finally {
        try {
          adapter.deleteRemoteBranch(combined.branchName)
        } catch (err) {
          log(`[merge-train] warning: failed to delete ${combined.branchName}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }

      if (runOutcome.state === 'passed') {
        // Verify base did not drift externally while holding the lock (tested-tip equivalence guarantee)
        const currentBaseSha = adapter.getBaseSha()
        if (currentBaseSha !== baseSha) {
          throw new Error(
            `[merge-train] ${baseBranch} drifted from ${baseSha.slice(0, 7)} to ${currentBaseSha.slice(0, 7)} during ${combined.branchName} CI; refusing to merge without re-testing`,
          )
        }
        const prefixTrees = Array.isArray(combined.prefixTrees) ? combined.prefixTrees : []
        for (let i = 0; i < activeBatch.length; i += 1) {
          const pr = activeBatch[i]
          // Re-fetch and re-verify eligibility (latest verdict, head SHA, checks, guards) before each merge (owner decision D303)
          adapter.fetch(pr.number)
          const freshPr = adapter.viewPr(pr.number)
          const headChanged = freshPr.headRefOid !== pr.headRefOid
          const eligibility = headChanged
            ? { ok: false, reason: `head changed from ${pr.headRefOid.slice(0, 7)} to ${String(freshPr.headRefOid ?? '').slice(0, 7)} during train CI` }
            : validateBatchCandidate({ pr: freshPr, baseBranch, baseRef, adapter, coordinator, confirmNeedsResolved })

          if (!eligibility.ok) {
            const reason = `ineligible before merge: ${eligibility.reason}`
            log(`[merge-train] stopping batch before #${pr.number}: ${reason}`)
            skippedAll.push({ number: pr.number, reason })
            const remaining = activeBatch.slice(i + 1)
            if (remaining.length > 0) {
              log(`[merge-train] rebuilding remaining batch [${remaining.map((p) => `#${p.number}`).join(', ')}]`)
              await processBatch(remaining)
            }
            return
          }

          // Verify actual base tree matches the previous tested prefix tree before merging
          if (i > 0 && typeof adapter.getBaseTreeSha === 'function' && prefixTrees[i - 1]?.treeSha) {
            const actualTree = adapter.getBaseTreeSha()
            if (actualTree !== prefixTrees[i - 1].treeSha) {
              throw new Error(
                `[merge-train] base tree ${actualTree.slice(0, 7)} diverged from tested prefix tree ${prefixTrees[i - 1].treeSha.slice(0, 7)} before #${pr.number}; aborting batch`,
              )
            }
          }

          adapter.mergePr(pr.number, pr.headRefOid)
          mergedAll.push({ number: pr.number, headRefOid: pr.headRefOid })
          log(`[merge-train] merged #${pr.number} ${pr.headRefOid.slice(0, 7)} (tested on ${combined.branchName})`)
        }

        // Verify final landed base tree equals the tested combined tip tree
        if (typeof adapter.getBaseTreeSha === 'function' && combined.treeSha) {
          const finalTree = adapter.getBaseTreeSha()
          if (finalTree !== combined.treeSha) {
            throw new Error(
              `[merge-train] final ${baseBranch} tree ${finalTree.slice(0, 7)} diverged from tested ${combined.branchName} tree ${combined.treeSha.slice(0, 7)}`,
            )
          }
        }
        return
      }

      // Red CI on combined tip -> bisect!
      if (activeBatch.length === 1) {
        const culprit = activeBatch[0]
        const reason = `failed CI on ${combined.branchName} (${runOutcome.detail})`
        evictAndNotify(adapter, culprit, reason, log)
        evictedAll.push({ number: culprit.number, reason })
        return
      }

      const mid = Math.ceil(activeBatch.length / 2)
      const left = activeBatch.slice(0, mid)
      const right = activeBatch.slice(mid)
      log(
        `[merge-train] ${combined.branchName} failed (${runOutcome.detail}); bisecting into [${left.map((p) => `#${p.number}`).join(', ')}] and [${right.map((p) => `#${p.number}`).join(', ')}]`,
      )
      await processBatch(left)
      await processBatch(right)
    }

    await processBatch(eligible)

    return {
      ok: evictedAll.length === 0,
      merged: mergedAll,
      evicted: evictedAll,
      skipped: skippedAll,
      message: `batch train finished: merged=[${mergedAll.map((m) => `#${m.number}`).join(', ')}] evicted=[${evictedAll.map((e) => `#${e.number}`).join(', ')}] skipped=[${skippedAll.map((s) => `#${s.number}`).join(', ')}]`,
    }
  }

  if (dryRun) {
    return runInsideLock()
  }

  const lock = await acquireLock({
    label: `batch[${(prNumbers ?? []).map((n) => `#${n}`).join(',') || 'auto'}]`,
    lockDir,
    timeoutMs: lockTimeoutMs,
    pollMs: lockPollMs,
    now,
    sleep,
    log,
  })
  try {
    return await runInsideLock()
  } finally {
    lock.release()
  }
}
