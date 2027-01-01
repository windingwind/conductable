/**
 * Deterministic guarded self-merge CLI engine (`tools/merge-pr`, PROCESS.md §§4–6).
 *
 * Mechanically enforces all D303 self-merge rules before running
 * `gh pr merge <N> --squash --match-head-commit <head>`:
 *   1. PR targets `integration/m2` and head contains current `origin/integration/m2` tip
 *      (`git merge-base --is-ancestor`); if behind, runs `gh pr update-branch <N>` and
 *      exits `updated, wait for CI`.
 *   2. Every required check on that head is `SUCCESS` (including `checks` and `host`).
 *   3. Every required/asked reviewer (PR reviews + first-line `VERDICT:` comments with an
 *      explicit matching SHA and identifiable reviewer) has a latest verdict of `APPROVE`
 *      on an accepted head (current head or parent across a conflict-free `integration/m2`
 *      merge where `git show --format= --remerge-diff` prints nothing), with no open
 *      `REQUEST-CHANGES`.
 *   4. No coordinator-only files (`tests/pending-gates.json`, `tests/suites.json`, `.github/`,
 *      `tests/architecture/`, `scripts/architecture/`, `packages/api-v1/`), all changed files
 *      within the lane's ownership list, and no unresolved `NEED:` lines.
 *
 * Zero external dependencies; git/gh are injectable for deterministic unit testing.
 */
import { execFileSync } from 'node:child_process'

const AUTHORIZED_SELF_MERGE_BASE = 'integration/m2'
const COORDINATOR_ONLY_FILES = new Set(['tests/pending-gates.json', 'tests/suites.json'])
const COORDINATOR_ONLY_PREFIXES = [
  '.github/',
  'tests/architecture/',
  'scripts/architecture/',
  'packages/api-v1/',
]
const REQUIRED_CHECKS = ['checks', 'host']
const FIRST_LINE_VERDICT_RE = /^VERDICT:\s*(APPROVE|REQUEST-CHANGES)\b/i
const HEX_SHA_RE = /\b([0-9a-f]{7,40})\b/gi
const CODEX3_PATH_RE = /^(?:packages\/(?:session|messaging|organization|provider-[^/]+)\/|\.github\/|scripts\/)/
const CODEX4_PATH_RE = /^(?:tests\/|docs\/|tools\/|fixtures\/|requirements\/)/
const CLAUDE_PATH_RE = /^(?:packages\/(?:session\/src\/access|organization|agent-tools)\/)|(?:credential|auth|secret|token|owner-secret|sdk-transport)/i
const LANE_BRANCH_RE = /^lane\/L(\d+)-/
const NEED_LINE_RE = /^\s*NEED:/m
const EXEC_TIMEOUT_MS = 30_000

const TRUSTED_SHARED_LOGINS = new Set(['windingwind'])
const REVIEWER_HANDLES = ['dsh-codex-review3', 'dsh-codex-review4', 'dsh-claude-review']
const REVIEWER_HANDLE_SET = new Set(REVIEWER_HANDLES)
const WORD_TOKEN_RE = /[a-z0-9_-]+/gi
const REVIEWER_SUBSTRING_RE = /dsh-[a-z0-9_-]*review/i

/** Per-lane file ownership prefixes (AGENTS.md & lane briefs). */
const LANE_OWNERSHIP = {
  1: ['packages/session/', 'tests/contracts/session', 'tests/contracts/provider/'],
  2: ['packages/provider-codex/', 'tests/contracts/provider-codex.test.ts', 'tests/integration/codex/', 'tests/probes/codex/', 'tests/smoke/codex.mjs', 'fixtures/traces/codex/'],
  3: ['packages/provider-claude/', 'tests/contracts/provider-claude.test.ts', 'tests/integration/claude/', 'tests/probes/claude/', 'tests/smoke/claude.mjs', 'fixtures/traces/claude/'],
  4: ['packages/provider-dsh/', 'tests/contracts/provider-dsh.test.ts', 'tests/host/dsh/', 'tests/host/storage/', 'tests/probes/dsh/', 'tests/smoke/dsh.mjs', 'tests/integration/support/', 'fixtures/traces/dsh/', 'docs/upstream/'],
  5: ['packages/organization/', 'packages/messaging/', 'packages/agent-tools/', 'tests/contracts/organization', 'tests/contracts/messaging', 'tests/contracts/agent-tools', 'tests/contracts/access-fixture', 'tests/security/org-messaging-security.test.ts'],
  6: ['packages/api-v1/', 'tests/architecture/', 'scripts/architecture/'],
  7: ['tests/e2e/', 'tests/security/'],
  8: ['tests/e2e/'],
  9: ['tests/probes/', 'tests/host/recovery/', 'scripts/test-install.mjs'],
  10: ['docs/delivery/', 'tests/security/audit/', 'docs/PROGRESS.md', 'PROGRESS.md', 'tools/'],
}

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
 * Checks lane branch recognition and file ownership for `lane/L<n>-*` branches.
 * Refuses unrecognized branch formats and unknown lane numbers (PROCESS.md §4).
 * @param {string} branchName
 * @param {readonly string[]} files
 * @returns {{ ok: boolean, unknownLane?: boolean, outOfScope: string[] }}
 */
export function checkLaneOwnership(branchName, files) {
  const match = LANE_BRANCH_RE.exec(branchName)
  if (!match) return { ok: false, unknownLane: true, outOfScope: [] }
  const laneNum = Number(match[1])
  const allowed = LANE_OWNERSHIP[laneNum]
  if (!allowed) return { ok: false, unknownLane: true, outOfScope: [] }
  const laneAssumptions = `docs/assumptions/L${laneNum}.md`
  const outOfScope = files.filter(
    (file) => file !== laneAssumptions && !allowed.some((prefix) => file === prefix || file.startsWith(prefix)),
  )
  return { ok: outOfScope.length === 0, outOfScope }
}

/**
 * Returns true if the PR body or any comment contains a line starting with `NEED:`.
 * @param {{ body?: string, comments?: readonly { body?: string }[] }} pr
 * @returns {boolean}
 */
export function hasUnresolvedNeed(pr) {
  if (NEED_LINE_RE.test(String(pr.body ?? ''))) return true
  return (pr.comments ?? []).some((c) => NEED_LINE_RE.test(String(c.body ?? '')))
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
 * Computes the required reviewer set for the PR (single Codex split + Claude if identity/authz/creds).
 * @param {readonly string[]} files
 * @returns {string[]}
 */
export function selectRequiredReviewers(files) {
  const required = new Set()
  const hasCodex3 = files.some((f) => CODEX3_PATH_RE.test(f))
  const hasCodex4 = files.some((f) => CODEX4_PATH_RE.test(f))
  const hasClaude = files.some((f) => CLAUDE_PATH_RE.test(f))

  if (hasCodex3) required.add('dsh-codex-review3')
  else if (hasCodex4) required.add('dsh-codex-review4')
  else if (files.length > 0) required.add('dsh-codex-review3')

  if (hasClaude) required.add('dsh-claude-review')
  return [...required].toSorted()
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
 * Assigns a review or verdict comment to at most ONE explicit reviewer handle.
 * Requires exact normalized login membership for known reviewer accounts, or a
 * complete handle token (with hyphens part of the token) on a trusted shared account.
 * Untrusted or similar logins/handles (e.g. `dsh-codex-review4-copy`) are never credited.
 * @param {{ author?: { login?: string }, body?: string }} entry
 * @param {readonly string[]} requiredReviewers
 * @returns {{ reviewer: string, explicit: boolean } | null}
 */
function attributeReviewer(entry, requiredReviewers) {
  const login = String(entry.author?.login ?? '').toLowerCase()
  const body = String(entry.body ?? '')

  if (REVIEWER_HANDLE_SET.has(login)) {
    return { reviewer: login, explicit: true }
  }

  if (!TRUSTED_SHARED_LOGINS.has(login)) {
    return null
  }

  const mentionedTokens = new Set(
    Array.from(body.matchAll(WORD_TOKEN_RE), (m) => m[0].toLowerCase()).filter((word) =>
      REVIEWER_SUBSTRING_RE.test(word),
    ),
  )
  if (mentionedTokens.size > 0) {
    if (mentionedTokens.size === 1) {
      const [onlyToken] = mentionedTokens
      if (onlyToken && REVIEWER_HANDLE_SET.has(onlyToken)) {
        return { reviewer: onlyToken, explicit: true }
      }
    }
    return null
  }

  // Genuinely unnamed verdict on trusted shared account is only attributable on a single-reviewer PR.
  if (requiredReviewers.length === 1 && requiredReviewers[0]) {
    return { reviewer: requiredReviewers[0], explicit: false }
  }
  return null
}

/** @param {{ author?: { login?: string } }} entry @returns {boolean} */
function isTrustedAuthor(entry) {
  const login = String(entry.author?.login ?? '').toLowerCase()
  return TRUSTED_SHARED_LOGINS.has(login) || REVIEWER_HANDLE_SET.has(login)
}

/**
 * Checks whether a review or verdict comment unambiguously covers one of `acceptedHeads`.
 * - PR reviews require exact `commitOid` membership in `acceptedHeads`.
 * - PR `VERDICT:` comments require an explicit 7–40 char hex SHA in the body that matches
 *   an accepted head, with no conflicting non-accepted SHA (never uses timestamp alone).
 * @param {{ source: 'review' | 'comment', commitOid?: string, body?: string }} entry
 * @param {ReadonlySet<string>} acceptedHeads
 * @returns {boolean}
 */
function verdictCoversAcceptedHead(entry, acceptedHeads) {
  if (entry.source === 'review') {
    const oid = String(entry.commitOid ?? '').trim()
    return oid.length > 0 && acceptedHeads.has(oid)
  }
  const body = String(entry.body ?? '')
  const hexTokens = []
  for (const match of body.matchAll(HEX_SHA_RE)) {
    if (match[1]) hexTokens.push(match[1].toLowerCase())
  }
  if (hexTokens.length === 0) return false
  const acceptedLower = [...acceptedHeads].map((s) => s.toLowerCase())
  const matchesAccepted = (tok) => acceptedLower.some((sha) => sha.startsWith(tok))
  const hasMatch = hexTokens.some(matchesAccepted)
  const hasConflict = hexTokens.some((tok) => !matchesAccepted(tok))
  return hasMatch && !hasConflict
}

/**
 * Evaluates reviewer verdicts for every required and participating reviewer.
 * @param {{
 *   files: readonly string[],
 *   reviews: readonly { author?: { login?: string }, state?: string, body?: string, commit?: { oid?: string } | null, submittedAt: string }[],
 *   comments?: readonly { author?: { login?: string }, body?: string, createdAt: string }[]
 * }} pr
 * @param {ReadonlySet<string>} acceptedHeads
 * @returns {{ ok: boolean, reason?: string, approvedReviewers: string[] }}
 */
export function evaluateVerdicts(pr, acceptedHeads) {
  const requiredReviewers = selectRequiredReviewers(pr.files)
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

  // Build the full asked reviewer set: required reviewers + every attributed reviewer who participated
  const askedSet = new Set(requiredReviewers)
  const byReviewer = new Map()
  const unattributedCurrent = []

  for (const entry of entries) {
    const attribution = attributeReviewer(entry, requiredReviewers)
    if (attribution) {
      askedSet.add(attribution.reviewer)
      const list = byReviewer.get(attribution.reviewer) ?? []
      list.push({ ...entry, explicit: attribution.explicit })
      byReviewer.set(attribution.reviewer, list)
    } else if (verdictCoversAcceptedHead(entry, acceptedHeads)) {
      unattributedCurrent.push(entry)
    }
  }

  // Track the latest unattributed REQUEST-CHANGES from a trusted author on an accepted head.
  // An unnamed APPROVE never clears it; only explicit newer APPROVEs from every asked reviewer do.
  let latestUnattributedReqChangesAt = null
  for (const entry of unattributedCurrent) {
    if (entry.verdict === 'request-changes' && isTrustedAuthor(entry)) {
      const ts = Date.parse(entry.submittedAt)
      if (latestUnattributedReqChangesAt === null || ts > latestUnattributedReqChangesAt) {
        latestUnattributedReqChangesAt = ts
      }
    }
  }

  const approvedReviewers = []
  const missingOrBlocked = []
  const latestApprovedByReviewer = new Map()

  for (const reviewer of [...askedSet].toSorted()) {
    const list = (byReviewer.get(reviewer) ?? []).toSorted(
      (a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt),
    )
    const latestOverall = list.at(-1)
    if (!latestOverall) {
      missingOrBlocked.push(`${reviewer}:no-verdict`)
      continue
    }
    if (latestOverall.verdict === 'request-changes') {
      missingOrBlocked.push(`${reviewer}:REQUEST-CHANGES`)
      continue
    }
    if (!verdictCoversAcceptedHead(latestOverall, acceptedHeads)) {
      missingOrBlocked.push(`${reviewer}:stale-verdict`)
      continue
    }
    approvedReviewers.push(reviewer)
    latestApprovedByReviewer.set(reviewer, latestOverall)
  }

  if (latestUnattributedReqChangesAt !== null) {
    const allExplicitlyCleared =
      missingOrBlocked.length === 0 &&
      approvedReviewers.length > 0 &&
      approvedReviewers.every((reviewer) => {
        const latest = latestApprovedByReviewer.get(reviewer)
        return Boolean(latest?.explicit) && Date.parse(latest.submittedAt) > latestUnattributedReqChangesAt
      })
    if (!allExplicitlyCleared) {
      return { ok: false, reason: 'open unattributed REQUEST-CHANGES on current head', approvedReviewers: [] }
    }
  }

  if (missingOrBlocked.length > 0) {
    return {
      ok: false,
      reason: `unmet reviewer gates: ${missingOrBlocked.join(', ')}`,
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

  return { ok: true, approvedReviewers }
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
          'number,state,baseRefName,headRefName,headRefOid,mergeable,body,files,reviews,comments,statusCheckRollup',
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
 * Runs all guarded self-merge checks and merges (or updates branch / refuses).
 * @param {{
 *   prNumber: number,
 *   dryRun?: boolean,
 *   confirmNeedsResolved?: boolean,
 *   repo?: string,
 *   baseBranch?: string,
 *   adapter?: ReturnType<typeof createLiveAdapter>
 * }} options
 * @returns {{ ok: boolean, action: 'merged' | 'dry-run-merge' | 'updated' | 'refused', message: string, headRefOid?: string }}
 */
export function runMergePr(options) {
  const {
    prNumber,
    dryRun = false,
    confirmNeedsResolved = false,
    repo = 'windingwind/conductable',
    baseBranch = AUTHORIZED_SELF_MERGE_BASE,
  } = options

  if (baseBranch !== AUTHORIZED_SELF_MERGE_BASE) {
    return {
      ok: false,
      action: 'refused',
      message: `coordinator merge required (lane self-merge is only allowed into ${AUTHORIZED_SELF_MERGE_BASE}, got ${baseBranch})`,
    }
  }

  const adapter = options.adapter ?? createLiveAdapter({ repo, baseBranch })
  const baseRef = `origin/${baseBranch}`

  adapter.fetch(prNumber)
  const pr = adapter.viewPr(prNumber)

  if (String(pr.state ?? '').toUpperCase() !== 'OPEN') {
    return { ok: false, action: 'refused', message: `PR #${prNumber} is ${pr.state}, not OPEN` }
  }
  if (pr.baseRefName !== AUTHORIZED_SELF_MERGE_BASE) {
    return {
      ok: false,
      action: 'refused',
      message: `coordinator merge required (PR #${prNumber} targets ${pr.baseRefName}, not ${AUTHORIZED_SELF_MERGE_BASE})`,
      headRefOid: pr.headRefOid,
    }
  }
  if (pr.mergeable === 'CONFLICTING') {
    return { ok: false, action: 'refused', message: `PR #${prNumber} has merge conflicts` }
  }

  // (4a) Coordinator-only files check
  const coordFiles = findCoordinatorOnlyFiles(pr.files)
  if (coordFiles.length > 0) {
    return {
      ok: false,
      action: 'refused',
      message: `coordinator merge required (protected files changed: ${coordFiles.join(', ')})`,
      headRefOid: pr.headRefOid,
    }
  }

  // (4b) Lane branch recognition + ownership check
  const ownership = checkLaneOwnership(String(pr.headRefName ?? ''), pr.files)
  if (!ownership.ok) {
    const reason = ownership.unknownLane
      ? `unknown lane branch "${pr.headRefName}" (cannot verify lane ownership for self-merge)`
      : `lane ownership violation on ${pr.headRefName} (out-of-scope files: ${ownership.outOfScope.join(', ')})`
    return {
      ok: false,
      action: 'refused',
      message: reason,
      headRefOid: pr.headRefOid,
    }
  }

  // (4c) Unresolved NEED: check
  if (!confirmNeedsResolved && hasUnresolvedNeed(pr)) {
    return {
      ok: false,
      action: 'refused',
      message: `unresolved NEED: found in PR #${prNumber} body/comments (re-run with --confirm-needs-resolved once coordinator resolves it)`,
      headRefOid: pr.headRefOid,
    }
  }

  // (1) Up to date with origin/integration/m2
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
  const verdictResult = evaluateVerdicts(pr, acceptedHeads)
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
