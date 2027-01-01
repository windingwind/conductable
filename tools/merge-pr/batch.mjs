/**
 * Batched + bisecting merge train (`tools/merge-pr/batch.mjs`).
 *
 * Holds the machine-wide FIFO merge-train lock (`~/.local/share/conductable/merge-train.lock`),
 * builds one combined tip from `origin/integration/m2` plus every queued PR that is individually
 * green (PR-level `host:SKIPPED` allowed; red `host` rejected) and approved, pushes it to a
 * throwaway branch `train/<batch-id>` (triggering CI including `host` on `train/**` pushes,
 * no draft PR needed), waits once for that combined run, and:
 *   - On green: verifies `origin/integration/m2` did not drift, re-validates each PR, verifies
 *     each intermediate/final base tree SHA, merges each PR in exact tested order with
 *     `--match-head-commit` (no re-CI between them), notifies its owning lane (`merged #N <sha>`),
 *     and deletes `train/<batch-id>`.
 *   - On red: bisects the batch in half and retries recursively; a failing single-PR batch (or
 *     any PR that conflicts during combine) is evicted and its owning lane is notified via
 *     `agent-deck session send`.
 *
 * Tested-tip equivalence guarantee:
 *   While holding the machine-wide merge-train lock, no other train run can advance
 *   `origin/integration/m2`. Each PR in the tested batch is combined onto `baseSha` in queue
 *   order using one squash commit per PR (`git merge --squash`), matching `gh pr merge --squash`.
 *   Before merging each PR, we verify `origin/integration/m2` matches the expected prefix tree
 *   and merge with `--match-head-commit <pr.headRefOid>`, and verify the final tree matches the
 *   tested tip. Therefore the resulting `integration/m2` tree equals the tested `train/<batch-id>` tip.
 *
 * Zero external dependencies.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  AUTHORIZED_BASES,
  baseSlug,
  checkStaticGuards,
  collectAcceptedHeads,
  createLiveAdapter,
  evaluateChecks,
  evaluateVerdicts,
  isAuthorizedBase,
  M2_BASE,
  parseNameStatusDiff,
  W2_BASE,
} from './index.mjs'
import { DEFAULT_TRAIN_DATA_DIR, readReviewerOverrides } from './queue.mjs'
import { acquireTrainLock, DEFAULT_TRAIN_LOCK_DIR } from './train-lock.mjs'

/** @param {string} branchName */
function laneFromBranch(branchName) {
  const normalized = branchName.replace(/^origin\//, '')
  const match = /^lane\/(L\d+)\b/i.exec(normalized)
  return match && match[1] ? match[1].toUpperCase() : 'coordinator'
}

/** @param {string} lane */
function sessionForLane(lane) {
  const match = /^L(\d+)$/i.exec(lane)
  return match && match[1] ? `dsh-gem-${match[1]}` : null
}

const AUTHORIZED_BASE = M2_BASE
const EXEC_TIMEOUT_MS = 30_000
const DEFAULT_CI_TIMEOUT_MS = 45 * 60_000
const DEFAULT_CI_POLL_MS = 15_000
const DEFAULT_LOCK_TIMEOUT_MS = 90 * 60_000
const DEFAULT_LOCK_POLL_MS = 5_000

/** Jobs that are PR-only and legitimately `SKIPPED` on `train/**` pushes (#81). */
export const TRAIN_PUSH_ALLOWED_SKIPPED_JOBS = ['main-via-pr']
/** Complete set of jobs that MUST conclude `SUCCESS` on a `train/**` push run (#81). */
export const TRAIN_PUSH_REQUIRED_JOBS = ['verify', 'host']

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
 * Extracts the reason from a GitHub check-run warning annotation titled `host skipped` (#81).
 * Returns null if no `host skipped` annotation is present.
 * @param {readonly { title?: string | null, message?: string | null }[]} annotations
 * @returns {string | null}
 */
export function findHostSkippedReason(annotations) {
  if (!Array.isArray(annotations)) return null
  for (const ann of annotations) {
    const title = String(ann?.title ?? '').trim().toLowerCase()
    if (title === 'host skipped') {
      return String(ann?.message ?? '').trim() || 'host skipped (no reason provided)'
    }
  }
  return null
}

/**
 * Ensures a bare git cache exists off external volumes (for launchd daemon mode) and returns the git cwd/dir.
 * @param {{ repo: string, repoRoot?: string, trainDir?: string }} opts
 */
function resolveGitWorkspace({ repo, repoRoot, trainDir = DEFAULT_TRAIN_DATA_DIR }) {
  if (repoRoot && existsSync(join(repoRoot, '.git'))) {
    return {
      gitCwd: repoRoot,
      gitPrefixArgs: [],
      worktreesRoot: resolve(repoRoot, 'artifacts/tmp'),
    }
  }
  const bareDir = join(trainDir, 'repo.git')
  if (!existsSync(bareDir)) {
    mkdirSync(dirname(bareDir), { recursive: true })
    execFileSync('gh', ['repo', 'clone', repo, bareDir, '--', '--bare'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
  }
  return {
    gitCwd: bareDir,
    gitPrefixArgs: ['--git-dir', bareDir],
    worktreesRoot: join(trainDir, 'worktrees'),
  }
}

/**
 * Creates the live batch adapter using `git`, `gh`, and `agent-deck`.
 * Works both inside a repository checkout and standalone under `launchd` (via `~/.local/share/conductable/merge-train/repo.git`).
 * @param {{ repo: string, baseBranch: string, repoRoot?: string, trainDir?: string }} opts
 */
export function createLiveBatchAdapter({ repo, baseBranch, repoRoot, trainDir = DEFAULT_TRAIN_DATA_DIR }) {
  const ws = resolveGitWorkspace({ repo, repoRoot, trainDir })
  const baseAdapter = createLiveAdapter({ repo, baseBranch })
  const git = (args, cwd = ws.gitCwd) => runGit(cwd === ws.gitCwd ? [...ws.gitPrefixArgs, ...args] : args, cwd)
  let w2FetchOk = false

  return {
    ...baseAdapter,
    fetch(prNumber) {
      w2FetchOk = false
      git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`, `+refs/pull/${prNumber}/head:refs/remotes/origin/pr-${prNumber}`])
      if (baseBranch === M2_BASE) {
        const w2Res = git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${W2_BASE}:refs/remotes/origin/${W2_BASE}`])
        w2FetchOk = w2Res.status === 0
      }
    },
    findW2BackflowCommits(headRefOid) {
      if (!w2FetchOk) return null
      const verifyW2 = git(['rev-parse', '--verify', `refs/remotes/origin/${W2_BASE}`])
      if (verifyW2.status !== 0) return null
      const mbRes = git(['merge-base', '--all', headRefOid, `refs/remotes/origin/${W2_BASE}`])
      if (mbRes.status !== 0) return null
      const bases = mbRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
      const backflow = []
      for (const mb of bases) {
        if (git(['merge-base', '--is-ancestor', mb, `refs/remotes/origin/${M2_BASE}`]).status !== 0) {
          backflow.push(mb)
        }
      }
      return backflow
    },
    /**
     * Merges `integration/m2` forward into `integration/w2` using a merge commit (`--no-ff`)
     * inside a disposable worktree. Never auto-resolves conflicts and refuses any other direction
     * or destination (e.g. `main` or `integration/w2` -> `integration/m2`) before any git call.
     */
    forwardSyncBranch({ fromBranch = M2_BASE, toBranch = W2_BASE, dryRun = false } = {}) {
      if (fromBranch !== M2_BASE || toBranch !== W2_BASE) {
        return {
          status: 'error',
          reason: `forwardSyncBranch only allows ${M2_BASE} -> ${W2_BASE} (got ${fromBranch} -> ${toBranch})`,
        }
      }
      const fetchFrom = git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${fromBranch}:refs/remotes/origin/${fromBranch}`])
      if (fetchFrom.status !== 0) {
        return { status: 'error', reason: `git fetch origin ${fromBranch} failed: ${fetchFrom.stderr.trim()}` }
      }
      const fetchTo = git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${toBranch}:refs/remotes/origin/${toBranch}`])
      if (fetchTo.status !== 0) {
        return { status: 'error', reason: `git fetch origin ${toBranch} failed: ${fetchTo.stderr.trim()}` }
      }
      const fromSha = git(['rev-parse', `refs/remotes/origin/${fromBranch}`]).stdout.trim()
      const toSha = git(['rev-parse', `refs/remotes/origin/${toBranch}`]).stdout.trim()
      if (!fromSha || !toSha) {
        return { status: 'error', reason: `failed to resolve ${fromBranch} or ${toBranch} SHA` }
      }
      if (git(['merge-base', '--is-ancestor', fromSha, toSha]).status === 0) {
        return { status: 'up-to-date', fromSha, toSha }
      }
      const syncId = `${Date.now()}-${randomBytes(3).toString('hex')}`
      const worktreeDir = resolve(ws.worktreesRoot, `forward-sync-${syncId}`)
      mkdirSync(ws.worktreesRoot, { recursive: true })
      const addRes = git(['worktree', 'add', '--detach', worktreeDir, toSha])
      if (addRes.status !== 0) {
        return { status: 'error', fromSha, toSha, reason: `git worktree add failed: ${addRes.stderr.trim()}` }
      }
      try {
        const mergeRes = runGit(
          [
            '-c',
            'user.name=conductable-merge-train',
            '-c',
            'user.email=merge-train@conductable.local',
            'merge',
            '--no-ff',
            '--no-edit',
            '-m',
            `chore(w2): merge ${fromBranch} (${fromSha.slice(0, 7)}) into ${toBranch}`,
            fromSha,
          ],
          worktreeDir,
        )
        if (mergeRes.status !== 0) {
          const diffFiles = runGit(['diff', '--name-only', '--diff-filter=U'], worktreeDir)
          const conflictFiles = diffFiles.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
          runGit(['merge', '--abort'], worktreeDir)
          return {
            status: 'conflict',
            fromSha,
            toSha,
            conflictFiles,
            reason: `forward-sync conflict merging ${fromBranch}@${fromSha.slice(0, 7)} into ${toBranch}@${toSha.slice(0, 7)}: ${conflictFiles.join(', ') || 'unknown files'}`,
          }
        }
        const newToSha = runGit(['rev-parse', 'HEAD'], worktreeDir).stdout.trim()
        if (dryRun) {
          return { status: 'dry-run-sync', fromSha, prevToSha: toSha, newToSha }
        }
        const pushRes = runGit(
          ['push', 'origin', `--force-with-lease=refs/heads/${toBranch}:${toSha}`, `${newToSha}:refs/heads/${toBranch}`],
          worktreeDir,
        )
        if (pushRes.status !== 0) {
          return {
            status: 'error',
            fromSha,
            toSha,
            reason: `git push origin ${toBranch} failed: ${pushRes.stderr.trim()}`,
          }
        }
        return { status: 'synced', fromSha, prevToSha: toSha, newToSha }
      } finally {
        git(['worktree', 'remove', '--force', worktreeDir])
        rmSync(worktreeDir, { recursive: true, force: true })
      }
    },
    isAncestor(ancestor, descendant) {
      return git(['merge-base', '--is-ancestor', ancestor, descendant]).status === 0
    },
    getParents(sha) {
      const res = git(['rev-list', '--parents', '-n', '1', sha])
      return res.status === 0 ? res.stdout.trim().split(/\s+/).slice(1) : []
    },
    getRemergeDiff(sha) {
      const res = git(['show', '--format=', '--remerge-diff', sha])
      return res.status === 0 ? res.stdout : 'remerge-diff-error'
    },
    fileExistsOnBase(relPath) {
      const res = git(['ls-tree', '--name-only', `refs/remotes/origin/${baseBranch}`, '--', relPath])
      // Fail closed on git errors or timeouts: accept absence ONLY on exit 0 with empty output.
      if (res.status !== 0) return true
      return res.stdout.trim().length > 0
    },
    listChangedFilesNoRenames(headRefOid) {
      const res = git(['diff', '--name-status', '--no-renames', `refs/remotes/origin/${baseBranch}...${headRefOid}`])
      if (res.status !== 0) return { ok: false, entries: [] }
      return { ok: true, entries: parseNameStatusDiff(res.stdout) }
    },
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
          'number,isDraft',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      return JSON.parse(raw)
        .filter((p) => !p.isDraft)
        .map((p) => Number(p.number))
        .filter((n) => Number.isInteger(n) && n > 0)
        .toSorted((a, b) => a - b)
    },
    getBaseSha() {
      const fetchRes = git(['fetch', '--no-tags', '--quiet', 'origin', `+${baseBranch}:refs/remotes/origin/${baseBranch}`])
      if (fetchRes.status !== 0) {
        throw new Error(`git fetch origin ${baseBranch} failed: ${fetchRes.stderr.trim()}`)
      }
      const rev = git(['rev-parse', `refs/remotes/origin/${baseBranch}`])
      if (rev.status !== 0) {
        throw new Error(`git rev-parse refs/remotes/origin/${baseBranch} failed: ${rev.stderr.trim()}`)
      }
      return rev.stdout.trim()
    },
    getBaseTreeSha() {
      const fetchRes = git(['fetch', '--no-tags', '--quiet', 'origin', `+${baseBranch}:refs/remotes/origin/${baseBranch}`])
      if (fetchRes.status !== 0) {
        throw new Error(`git fetch origin ${baseBranch} failed: ${fetchRes.stderr.trim()}`)
      }
      const rev = git(['rev-parse', `refs/remotes/origin/${baseBranch}^{tree}`])
      if (rev.status !== 0) {
        throw new Error(`git rev-parse refs/remotes/origin/${baseBranch}^{tree} failed: ${rev.stderr.trim()}`)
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
      const worktreeDir = resolve(ws.worktreesRoot, `merge-train-${batchId}`)
      mkdirSync(ws.worktreesRoot, { recursive: true })
      const addRes = git(['worktree', 'add', '--detach', worktreeDir, baseSha])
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
        git(['worktree', 'remove', '--force', worktreeDir])
        rmSync(worktreeDir, { recursive: true, force: true })
      }
    },
    deleteRemoteBranch(branchName) {
      const res = git(['push', 'origin', '--delete', branchName])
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

      // On the combined train tip, all check runs must be SUCCESS or SKIPPED, and `host` MUST conclude SUCCESS (#81).
      const evalRes = evaluateChecks(checks, { allowSkippedHost: false })
      if (evalRes.failed.length > 0) {
        return { state: 'failed', detail: `failed=[${evalRes.failed.join(', ')}]` }
      }
      if (evalRes.ok && String(details.status ?? '').toLowerCase() === 'completed') {
        const conclusion = String(details.conclusion ?? '').toUpperCase()
        if (conclusion !== 'SUCCESS') {
          return { state: 'failed', detail: `run concluded ${conclusion}` }
        }
        // Verify `host` check-run annotations across ALL pages for `host skipped` warning (NOT_VERIFIED per #81).
        // Per ci.yml, `host` concluding SUCCESS alone does not prove host ran; missing job ID or unreadable
        // annotations MUST hold the batch as `not-verified` rather than silently reporting `passed`.
        const hostJob = jobs.find((j) => String(j.name ?? '') === 'host')
        const hostJobId = Number(hostJob?.databaseId ?? 0)
        if (!Number.isInteger(hostJobId) || hostJobId <= 0) {
          return {
            state: 'not-verified',
            detail: 'host job databaseId missing; cannot verify host check-run annotations (NOT_VERIFIED)',
          }
        }
        let annotations = []
        try {
          const annRaw = execFileSync(
            'gh',
            ['api', '--paginate', '--slurp', `repos/${repo}/check-runs/${hostJobId}/annotations`],
            {
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: EXEC_TIMEOUT_MS,
            },
          )
          const parsed = JSON.parse(annRaw)
          annotations = Array.isArray(parsed) ? parsed.flat(Infinity) : []
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          return {
            state: 'not-verified',
            detail: `failed to read host check-run annotations (NOT_VERIFIED): ${msg}`,
          }
        }
        const reason = findHostSkippedReason(annotations)
        if (reason) {
          return { state: 'host-skipped', detail: `host skipped (NOT_VERIFIED): ${reason}`, hostSkippedReason: reason }
        }
        return { state: 'passed', detail: 'all jobs including host succeeded' }
      }
      return {
        state: 'pending',
        detail: `pending=[${evalRes.pending.join(', ')}] missing=[${evalRes.missing.join(', ')}]`,
      }
    },
    commentPr(prNumber, body) {
      execFileSync('gh', ['pr', 'comment', String(prNumber), '--repo', repo, '--body', body], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: EXEC_TIMEOUT_MS,
      })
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
export function validateBatchCandidate({
  pr,
  baseBranch,
  baseRef,
  adapter,
  coordinator,
  confirmNeedsResolved,
  reviewerOverrides,
}) {
  const staticFailure = checkStaticGuards({
    pr,
    prNumber: pr.number,
    baseBranch,
    coordinator,
    confirmNeedsResolved,
    fileExistsOnBase: adapter.fileExistsOnBase,
    listChangedFilesNoRenames: adapter.listChangedFilesNoRenames,
    findW2BackflowCommits: adapter.findW2BackflowCommits,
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
  const verdictRes = evaluateVerdicts(pr, acceptedHeads, { reviewerOverrides })
  if (!verdictRes.ok) {
    return {
      ok: false,
      reason: `review gate failed: ${verdictRes.reason}`,
      appliedOverrides: verdictRes.appliedOverrides ?? [],
      overrideWarnings: verdictRes.overrideWarnings ?? [],
    }
  }

  return {
    ok: true,
    appliedOverrides: verdictRes.appliedOverrides ?? [],
    overrideWarnings: verdictRes.overrideWarnings ?? [],
  }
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

function notifyMergedLane(adapter, pr, mergeSha, log) {
  const lane = laneFromBranch(String(pr.headRefName ?? ''))
  const session = sessionForLane(lane)
  const msg = `merged #${pr.number} ${mergeSha.slice(0, 7)}`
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
 *   prOptionsByNumber?: ReadonlyMap<number, { coordinator?: boolean, confirmNeedsResolved?: boolean }>,
 *   dryRun?: boolean,
 *   coordinator?: boolean,
 *   confirmNeedsResolved?: boolean,
 *   repo?: string,
 *   repoRoot?: string,
 *   trainDir?: string,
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
 *   onMerged?: (pr: any, mergeSha: string) => void,
 *   onEvicted?: (pr: any, reason: string) => void,
 *   acquireLock?: typeof acquireTrainLock,
 *   adapter?: ReturnType<typeof createLiveBatchAdapter>,
 * }} [options]
 */
export async function runBatchMergeTrain(options = {}) {
  const {
    prNumbers,
    priorityNumbers = [],
    prOptionsByNumber,
    dryRun = false,
    coordinator = false,
    confirmNeedsResolved = false,
    allowHostSkip = false,
    repo = 'windingwind/conductable',
    repoRoot,
    trainDir = DEFAULT_TRAIN_DATA_DIR,
    baseBranch = AUTHORIZED_BASE,
    lockDir = process.env.CONDUCTABLE_MERGE_TRAIN_LOCK || DEFAULT_TRAIN_LOCK_DIR,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    lockPollMs = DEFAULT_LOCK_POLL_MS,
    ciTimeoutMs = DEFAULT_CI_TIMEOUT_MS,
    ciPollMs = DEFAULT_CI_POLL_MS,
    now = Date.now,
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    log = (message) => console.error(message),
    makeBatchId = () => `${baseSlug(baseBranch)}-${now()}-${randomBytes(3).toString('hex')}`,
    onMerged = () => {},
    onEvicted = () => {},
    acquireLock = acquireTrainLock,
  } = options

  if (!isAuthorizedBase(baseBranch)) {
    return {
      ok: false,
      merged: [],
      evicted: [],
      skipped: [],
      message: `merge-pr train only targets ${AUTHORIZED_BASES.join(', ')} (got ${baseBranch})`,
    }
  }

  const adapter = options.adapter ?? createLiveBatchAdapter({ repo, baseBranch, repoRoot, trainDir })
  const baseRef = `origin/${baseBranch}`
  const overridesData = options.reviewerOverrides
    ? { overrides: options.reviewerOverrides, warnings: [] }
    : readReviewerOverrides(options.reviewerOverridesFile ?? join(trainDir, 'reviewer-overrides.txt'))
  const overrideWarningsAll = [...overridesData.warnings]
  for (const w of overridesData.warnings) log(`[merge-train] warning: ${w}`)
  const reviewerOverrides = overridesData.overrides
  const appliedOverridesAll = []
  const recordOverrides = (res) => {
    for (const w of res?.overrideWarnings ?? []) {
      overrideWarningsAll.push(w)
      log(`[merge-train] warning: ${w}`)
    }
    for (const ov of res?.appliedOverrides ?? []) {
      if (!appliedOverridesAll.some((x) => x.prNumber === ov.prNumber && x.replace === ov.replace && x.with === ov.with)) {
        appliedOverridesAll.push(ov)
        log(`[merge-train] applied reviewer override on PR #${ov.prNumber}: replace=${ov.replace} with=${ov.with}`)
      }
    }
  }

  const mergedAll = []
  const evictedAll = []
  const skippedAll = []

  const optionsForPr = (num) => {
    const perPr = prOptionsByNumber?.get(num)
    return {
      coordinator: Boolean(perPr?.coordinator ?? coordinator),
      confirmNeedsResolved: Boolean(perPr?.confirmNeedsResolved ?? confirmNeedsResolved),
    }
  }

  const runInsideLock = async () => {
    const rawNumbers =
      Array.isArray(prNumbers) && prNumbers.length > 0 ? [...prNumbers] : adapter.listOpenPrNumbers()
    const prioritySet = new Set(priorityNumbers)
    const requestedNumbers = [
      ...priorityNumbers.filter((n) => rawNumbers.includes(n)),
      ...rawNumbers.filter((n) => !prioritySet.has(n)),
    ]

    if (requestedNumbers.length === 0) {
      return { ok: true, merged: [], evicted: [], skipped: [], message: 'no open PRs eligible for batch merge train' }
    }

    // Fetch & validate each candidate PR individually in queue order
    const eligible = []
    for (const num of requestedNumbers) {
      adapter.fetch(num)
      const pr = adapter.viewPr(num)
      const prOpts = optionsForPr(num)
      const check = validateBatchCandidate({
        pr,
        baseBranch,
        baseRef,
        adapter,
        coordinator: prOpts.coordinator,
        confirmNeedsResolved: prOpts.confirmNeedsResolved,
        reviewerOverrides,
      })
      recordOverrides(check)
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
        onEvicted(c.pr, c.reason)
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
          if (
            runOutcome.state === 'passed' ||
            runOutcome.state === 'failed' ||
            runOutcome.state === 'host-skipped' ||
            runOutcome.state === 'not-verified'
          ) {
            break
          }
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

      if (runOutcome.state === 'not-verified') {
        log(`[merge-train] NOT_VERIFIED on ${combined.branchName}: ${runOutcome.detail}; holding batch without merging`)
        for (const pr of activeBatch) {
          skippedAll.push({ number: pr.number, reason: `NOT_VERIFIED: ${runOutcome.detail}` })
        }
        return
      }

      if (runOutcome.state === 'host-skipped' && !allowHostSkip) {
        const reason = runOutcome.hostSkippedReason ?? runOutcome.detail
        log(
          `[merge-train] NOT_VERIFIED: host skipped on ${combined.branchName} (${reason}) and allow-host-skip is not set; holding batch without merging`,
        )
        for (const pr of activeBatch) {
          skippedAll.push({ number: pr.number, reason: `NOT_VERIFIED: host skipped (${reason})` })
        }
        return
      }

      if (runOutcome.state === 'passed' || (runOutcome.state === 'host-skipped' && allowHostSkip)) {
        const hostSkippedReason = runOutcome.state === 'host-skipped' ? runOutcome.hostSkippedReason ?? runOutcome.detail : null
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
          const prOpts = optionsForPr(pr.number)
          const eligibility = headChanged
            ? { ok: false, reason: `head changed from ${pr.headRefOid.slice(0, 7)} to ${String(freshPr.headRefOid ?? '').slice(0, 7)} during train CI` }
            : validateBatchCandidate({
                pr: freshPr,
                baseBranch,
                baseRef,
                adapter,
                coordinator: prOpts.coordinator,
                confirmNeedsResolved: prOpts.confirmNeedsResolved,
                reviewerOverrides,
              })
          recordOverrides(eligibility)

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
          if (hostSkippedReason && typeof adapter.commentPr === 'function') {
            try {
              adapter.commentPr(pr.number, `host skipped: ${hostSkippedReason}`)
            } catch (err) {
              log(`[merge-train] warning: failed to comment host-skipped reason on #${pr.number}: ${err instanceof Error ? err.message : String(err)}`)
            }
          }
          let mergeSha = pr.headRefOid
          try {
            const newBase = adapter.getBaseSha()
            if (newBase) mergeSha = newBase
          } catch {
            // Fall back to PR head SHA if base fetch fails post-merge
          }
          notifyMergedLane(adapter, pr, mergeSha, log)
          onMerged(pr, mergeSha)
          mergedAll.push({ number: pr.number, headRefOid: pr.headRefOid, mergeSha })
          log(`[merge-train] merged #${pr.number} ${mergeSha.slice(0, 7)} (tested on ${combined.branchName})`)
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
        onEvicted(culprit, reason)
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
    const res = await runInsideLock()
    return { ...res, appliedReviewerOverrides: appliedOverridesAll, reviewerOverrideWarnings: overrideWarningsAll }
  } finally {
    lock.release()
  }
}
