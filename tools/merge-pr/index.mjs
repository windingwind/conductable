/**
 * Deterministic guarded self-merge CLI engine (`tools/merge-pr`, PROCESS.md §4).
 *
 * Mechanically enforces all four D303 self-merge rules before running
 * `gh pr merge <N> --squash --match-head-commit <head>`:
 *   1. PR head contains current `origin/integration/m2` tip (`git merge-base --is-ancestor`);
 *      if behind, runs `gh pr update-branch <N>` and exits `updated, wait for CI`.
 *   2. Every required check on that head is `SUCCESS` (including `checks` and `host`).
 *   3. Latest verdict from each reviewer (PR reviews + first-line `VERDICT:` comments) has
 *      no `REQUEST-CHANGES` and approves the current head (or pre-sync head across a
 *      conflict-free `integration/m2` merge where `git show --format= --remerge-diff` is empty).
 *   4. No coordinator-only files (`tests/pending-gates.json`, `tests/suites.json`, `.github/`,
 *      `tests/architecture/`, `packages/api-v1/`) changed; otherwise refuses with `coordinator merge`.
 *
 * Zero external dependencies; git/gh are injectable for deterministic unit testing.
 */
import { execFileSync } from 'node:child_process'

const COORDINATOR_ONLY_FILES = new Set(['tests/pending-gates.json', 'tests/suites.json'])
const COORDINATOR_ONLY_PREFIXES = ['.github/', 'tests/architecture/', 'packages/api-v1/']
const REQUIRED_CHECKS = ['checks', 'host']
const FIRST_LINE_VERDICT_RE = /^VERDICT:\s*(APPROVE|REQUEST-CHANGES)\b/i
const SHA_MENTION_RE = /\b(?:head|commit|on|at|@)\s+`?([0-9a-f]{7,40})`?\b/gi
const CLAUDE_PATH_RE = /^(?:packages\/(?:session\/src\/access|organization|agent-tools)\/)|(?:credential|auth|secret|token|owner-secret|sdk-transport)/i
const EXEC_TIMEOUT_MS = 30_000

/**
 * Returns coordinator-only files touched by the PR (empty array if none).
 * @param {readonly string[]} files
 * @returns {string[]}
 */
export function findCoordinatorOnlyFiles(files) {
  return files.filter(
    (f) => COORDINATOR_ONLY_FILES.has(f) || COORDINATOR_ONLY_PREFIXES.some((prefix) => f.startsWith(prefix)),
  )
}

/**
 * Returns true if every non-skipped check is `SUCCESS` and required checks (`checks`, `host`) passed.
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]} checks
 * @returns {{ ok: boolean, missing: string[], failing: string[] }}
 */
export function evaluateChecks(checks) {
  const succeeded = new Set()
  const failing = []
  for (const check of checks ?? []) {
    const name = String(check.name || check.context || 'unknown')
    const outcome = String(check.conclusion || check.status || 'PENDING').toUpperCase()
    if (outcome === 'SUCCESS') {
      succeeded.add(name)
      continue
    }
    if (outcome === 'SKIPPED' && name === 'main-via-pr') continue
    failing.push(`${name}:${outcome || 'PENDING'}`)
  }
  const missing = REQUIRED_CHECKS.filter((req) => !succeeded.has(req))
  return { ok: failing.length === 0 && missing.length === 0, missing, failing }
}

/** @param {{ state?: string, body?: string }} review @returns {'approve' | 'request-changes' | 'comment'} */
export function classifyReviewVerdict(review) {
  const state = String(review.state ?? '').toUpperCase()
  const body = String(review.body ?? '')
  if (state === 'CHANGES_REQUESTED' || /VERDICT:\s*REQUEST-CHANGES/i.test(body)) return 'request-changes'
  if (state === 'APPROVED' || /VERDICT:\s*APPROVE\b/i.test(body)) return 'approve'
  return 'comment'
}

/** @param {{ body?: string }} comment @returns {'approve' | 'request-changes' | 'comment'} */
export function classifyCommentVerdict(comment) {
  const firstLine =
    String(comment.body ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  const match = FIRST_LINE_VERDICT_RE.exec(firstLine)
  if (!match) return 'comment'
  return match[1]?.toUpperCase() === 'APPROVE' ? 'approve' : 'request-changes'
}

/**
 * Resolves the set of SHAs accepted as equivalent to `headRefOid` under PROCESS.md §4:
 * always includes `headRefOid`, and walks back across any conflict-free sync merges of
 * `origin/<baseBranch>` where `git show --format= --remerge-diff <sha>` prints nothing.
 * @param {string} headRefOid
 * @param {string} baseRef
 * @param {{
 *   getParents: (sha: string) => string[],
 *   getRemergeDiff: (sha: string) => string,
 *   isAncestor: (ancestor: string, descendant: string) => boolean
 * }} git
 * @returns {Set<string>}
 */
export function collectAcceptedHeads(headRefOid, baseRef, git) {
  const accepted = new Set([headRefOid])
  let cursor = headRefOid
  for (let depth = 0; depth < 10; depth += 1) {
    const parents = git.getParents(cursor)
    if (parents.length !== 2) break
    const [firstParent, secondParent] = parents
    if (!firstParent || !secondParent) break
    if (!git.isAncestor(secondParent, baseRef)) break
    const remergeDiff = git.getRemergeDiff(cursor).trim()
    if (remergeDiff.length > 0) break
    accepted.add(firstParent)
    cursor = firstParent
  }
  return accepted
}

/**
 * Identifies the logical reviewer bucket for a review or verdict comment.
 * @param {{ author?: { login?: string }, body?: string, source: 'review' | 'comment' }} entry
 * @returns {string}
 */
function reviewerBucket(entry) {
  const login = String(entry.author?.login ?? '').toLowerCase()
  const body = String(entry.body ?? '').toLowerCase()
  if (login.includes('claude') || body.includes('dsh-claude-review') || /\bclaude\b/.test(body)) {
    return 'dsh-claude-review'
  }
  if (login.includes('codex-review3') || body.includes('dsh-codex-review3')) return 'dsh-codex-review3'
  if (login.includes('codex-review4') || body.includes('dsh-codex-review4')) return 'dsh-codex-review4'
  if (entry.source === 'comment') return 'dsh-claude-review'
  return login || 'reviewer'
}

/**
 * Checks whether a review or verdict comment covers one of `acceptedHeads`.
 * @param {{ source: 'review' | 'comment', commitOid?: string, body?: string, submittedAt: string }} entry
 * @param {ReadonlySet<string>} acceptedHeads
 * @param {number} earliestAcceptedCommitMs
 * @returns {boolean}
 */
function verdictCoversAcceptedHead(entry, acceptedHeads, earliestAcceptedCommitMs) {
  if (entry.source === 'review') {
    const oid = String(entry.commitOid ?? '').trim()
    return oid.length > 0 && acceptedHeads.has(oid)
  }
  const body = String(entry.body ?? '').toLowerCase()
  for (const sha of acceptedHeads) {
    if (sha.length >= 7 && body.includes(sha.slice(0, 7).toLowerCase())) return true
  }
  const mentioned = []
  for (const match of body.matchAll(SHA_MENTION_RE)) {
    if (match[1]) mentioned.push(match[1].toLowerCase())
  }
  if (mentioned.length > 0) {
    return mentioned.some((m) => [...acceptedHeads].some((sha) => sha.toLowerCase().startsWith(m)))
  }
  const submittedMs = Date.parse(entry.submittedAt)
  return Number.isFinite(submittedMs) && Number.isFinite(earliestAcceptedCommitMs) && submittedMs >= earliestAcceptedCommitMs
}

/**
 * Evaluates reviewer verdicts on `acceptedHeads` from both PR reviews and first-line `VERDICT:` comments.
 * @param {{
 *   files: readonly string[],
 *   reviews: readonly { author?: { login?: string }, state?: string, body?: string, commit?: { oid?: string } | null, submittedAt: string }[],
 *   comments?: readonly { author?: { login?: string }, body?: string, createdAt: string }[]
 * }} pr
 * @param {ReadonlySet<string>} acceptedHeads
 * @param {number} earliestAcceptedCommitMs
 * @returns {{ ok: boolean, reason?: string, approvedReviewers: string[] }}
 */
export function evaluateVerdicts(pr, acceptedHeads, earliestAcceptedCommitMs) {
  const entries = [
    ...(pr.reviews ?? [])
      .filter((r) => classifyReviewVerdict(r) !== 'comment')
      .map((r) => ({
        source: /** @type {'review'} */ ('review'),
        author: r.author,
        body: r.body,
        commitOid: r.commit?.oid ?? '',
        verdict: classifyReviewVerdict(r),
        submittedAt: r.submittedAt,
      })),
    ...(pr.comments ?? [])
      .filter((c) => classifyCommentVerdict(c) !== 'comment')
      .map((c) => ({
        source: /** @type {'comment'} */ ('comment'),
        author: c.author,
        body: c.body,
        commitOid: '',
        verdict: classifyCommentVerdict(c),
        submittedAt: c.createdAt,
      })),
  ]

  const currentEntries = entries.filter((e) => verdictCoversAcceptedHead(e, acceptedHeads, earliestAcceptedCommitMs))
  const byReviewer = new Map()
  for (const entry of currentEntries) {
    const bucket = reviewerBucket(entry)
    const list = byReviewer.get(bucket) ?? []
    list.push(entry)
    byReviewer.set(bucket, list)
  }

  const approvedReviewers = []
  const blockingReviewers = []
  for (const [bucket, list] of byReviewer.entries()) {
    const sorted = list.toSorted((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    const latest = sorted.at(-1)
    if (!latest) continue
    if (latest.verdict === 'request-changes') blockingReviewers.push(bucket)
    else if (latest.verdict === 'approve') approvedReviewers.push(bucket)
  }

  if (blockingReviewers.length > 0) {
    return {
      ok: false,
      reason: `open REQUEST-CHANGES from: ${blockingReviewers.toSorted().join(', ')}`,
      approvedReviewers,
    }
  }

  if (approvedReviewers.length === 0) {
    return {
      ok: false,
      reason: 'no APPROVE verdict covering current head (or conflict-free sync-merge parent)',
      approvedReviewers,
    }
  }

  const needsClaude = pr.files.some((f) => CLAUDE_PATH_RE.test(f))
  if (needsClaude && !approvedReviewers.includes('dsh-claude-review')) {
    return {
      ok: false,
      reason: 'PR touches identity/authz/credentials and lacks an APPROVE from dsh-claude-review',
      approvedReviewers,
    }
  }

  return { ok: true, approvedReviewers: approvedReviewers.toSorted() }
}

/** Creates the real `git` + `gh` adapter backed by `execFileSync`. */
export function createLiveAdapter({ repo, baseBranch }) {
  return {
    fetch(prNumber) {
      execFileSync('git', ['fetch', 'origin', baseBranch, `pull/${prNumber}/head`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: EXEC_TIMEOUT_MS,
      })
    },
    isAncestor(ancestor, descendant) {
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: EXEC_TIMEOUT_MS,
        })
        return true
      } catch {
        return false
      }
    },
    getParents(sha) {
      const out = execFileSync('git', ['rev-list', '--parents', '-n', '1', sha], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: EXEC_TIMEOUT_MS,
      }).trim()
      return out.split(/\s+/).slice(1)
    },
    getRemergeDiff(sha) {
      return execFileSync('git', ['show', '--format=', '--remerge-diff', sha], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: EXEC_TIMEOUT_MS,
      })
    },
    getCommitTimestampMs(sha) {
      const iso = execFileSync('git', ['show', '-s', '--format=%cI', sha], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: EXEC_TIMEOUT_MS,
      }).trim()
      return Date.parse(iso)
    },
    viewPr(prNumber) {
      const raw = execFileSync(
        'gh',
        [
          'pr',
          'view',
          String(prNumber),
          '--repo',
          repo,
          '--json',
          'number,state,baseRefName,headRefName,headRefOid,mergeable,files,reviews,comments,statusCheckRollup',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      const parsed = JSON.parse(raw)
      return {
        ...parsed,
        files: Array.isArray(parsed.files) ? parsed.files.map((f) => String(f.path ?? '')).filter(Boolean) : [],
        reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
        comments: Array.isArray(parsed.comments) ? parsed.comments : [],
        checks: Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [],
      }
    },
    updateBranch(prNumber) {
      execFileSync('gh', ['pr', 'update-branch', String(prNumber), '--repo', repo], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: EXEC_TIMEOUT_MS,
      })
    },
    mergePr(prNumber, headRefOid) {
      execFileSync(
        'gh',
        ['pr', 'merge', String(prNumber), '--repo', repo, '--squash', '--match-head-commit', headRefOid],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
    },
  }
}

/**
 * Runs the 4 guarded self-merge checks and merges (or updates branch / refuses).
 * @param {{
 *   prNumber: number,
 *   dryRun?: boolean,
 *   repo?: string,
 *   baseBranch?: string,
 *   adapter?: ReturnType<typeof createLiveAdapter>
 * }} options
 * @returns {{ ok: boolean, action: 'merged' | 'dry-run-merge' | 'updated' | 'refused', message: string, headRefOid?: string }}
 */
export function runMergePr(options) {
  const { prNumber, dryRun = false, repo = 'windingwind/conductable', baseBranch = 'integration/m2' } = options
  const adapter = options.adapter ?? createLiveAdapter({ repo, baseBranch })
  const baseRef = `origin/${baseBranch}`

  adapter.fetch(prNumber)
  const pr = adapter.viewPr(prNumber)

  if (String(pr.state ?? '').toUpperCase() !== 'OPEN') {
    return { ok: false, action: 'refused', message: `PR #${prNumber} is ${pr.state}, not OPEN` }
  }
  if (pr.baseRefName && pr.baseRefName !== baseBranch) {
    return {
      ok: false,
      action: 'refused',
      message: `PR #${prNumber} targets ${pr.baseRefName}, expected ${baseBranch}`,
    }
  }
  if (pr.mergeable === 'CONFLICTING') {
    return { ok: false, action: 'refused', message: `PR #${prNumber} has merge conflicts` }
  }

  // (4) Coordinator-only files check
  const coordFiles = findCoordinatorOnlyFiles(pr.files)
  if (coordFiles.length > 0) {
    return {
      ok: false,
      action: 'refused',
      message: `coordinator merge required (protected files changed: ${coordFiles.join(', ')})`,
      headRefOid: pr.headRefOid,
    }
  }

  // (1) Up to date with origin/<baseBranch>
  if (!adapter.isAncestor(baseRef, pr.headRefOid)) {
    if (!dryRun) {
      adapter.updateBranch(prNumber)
    }
    return {
      ok: false,
      action: 'updated',
      message: dryRun ? 'behind origin/integration/m2 (dry-run: would run gh pr update-branch)' : 'updated, wait for CI',
      headRefOid: pr.headRefOid,
    }
  }

  // (2) Every required check on head is SUCCESS
  const checkResult = evaluateChecks(pr.checks)
  if (!checkResult.ok) {
    const parts = []
    if (checkResult.missing.length > 0) parts.push(`missing=[${checkResult.missing.join(', ')}]`)
    if (checkResult.failing.length > 0) parts.push(`non-success=[${checkResult.failing.join(', ')}]`)
    return {
      ok: false,
      action: 'refused',
      message: `checks not green on ${pr.headRefOid.slice(0, 7)}: ${parts.join('; ')}`,
      headRefOid: pr.headRefOid,
    }
  }

  // (3) Latest reviewer verdicts (reviews + VERDICT: comments) with conflict-free-merge exception
  const acceptedHeads = collectAcceptedHeads(pr.headRefOid, baseRef, adapter)
  const commitTimestamps = [...acceptedHeads]
    .map((sha) => adapter.getCommitTimestampMs(sha))
    .filter((ms) => Number.isFinite(ms))
  const earliestAcceptedMs = commitTimestamps.length > 0 ? Math.min(...commitTimestamps) : Number.NaN

  const verdictResult = evaluateVerdicts(pr, acceptedHeads, earliestAcceptedMs)
  if (!verdictResult.ok) {
    return {
      ok: false,
      action: 'refused',
      message: `review gate failed on ${pr.headRefOid.slice(0, 7)}: ${verdictResult.reason}`,
      headRefOid: pr.headRefOid,
    }
  }

  if (dryRun) {
    return {
      ok: true,
      action: 'dry-run-merge',
      message: `dry-run OK: would run gh pr merge ${prNumber} --squash --match-head-commit ${pr.headRefOid} (approved by ${verdictResult.approvedReviewers.join(', ')})`,
      headRefOid: pr.headRefOid,
    }
  }

  adapter.mergePr(prNumber, pr.headRefOid)
  return {
    ok: true,
    action: 'merged',
    message: `merged #${prNumber} ${pr.headRefOid.slice(0, 7)}`,
    headRefOid: pr.headRefOid,
  }
}
