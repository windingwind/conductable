/**
 * Deterministic PR-loop reminder engine (`tools/pr-loop`, directive D303 §2).
 *
 * Pure decision logic + injected `gh` / `agent-deck` adapters. Only sends reminders
 * and logs JSON lines; never merges, approves, pushes, or modifies gates.
 * Zero external dependencies.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const COORDINATOR_SESSION_ID = '5a4a44ed-1798716333'
export const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000
/** Backwards-compatible alias for `DEFAULT_COOLDOWN_MS`. */
export const DEFAULT_DEDUPE_MS = DEFAULT_COOLDOWN_MS
export const DEFAULT_RETRY_BACKOFF_MS = 2_000
export const DEFAULT_STATE_DIR = join(homedir(), '.local', 'share', 'conductable-pr-loop')
export const DEFAULT_STATE_FILE = join(DEFAULT_STATE_DIR, 'state.json')
export const DEFAULT_LOG_FILE = join(DEFAULT_STATE_DIR, 'pr-loop.log')
export const DEFAULT_OFF_FILE = join(DEFAULT_STATE_DIR, 'OFF')
export const CONTINUE_MESSAGE = 'continue: fix your red checks / next queued brief, or reply NEED: next brief'

const LANE_BRANCH_RE = /^lane\/L(\d+)-/
const LANE_TITLE_RE = /^dsh-gem-(\d+)$/
const CODEX3_PATH_RE = /^(?:packages\/(?:session|messaging|organization|provider-[^/]+)\/|\.github\/|scripts\/)/
const CODEX4_PATH_RE = /^(?:tests\/|docs\/|tools\/|fixtures\/|requirements\/)/
const CLAUDE_PATH_RE = /^(?:packages\/(?:session\/src\/access|organization|agent-tools)\/)|(?:credential|auth|secret|token|owner-secret|sdk-transport)/i
const COORDINATOR_ONLY_PATH_RE = /^(?:tests\/pending-gates\.json|tests\/suites\.json|\.github\/|tests\/architecture\/|packages\/api-v1\/)$/
const COORDINATOR_ONLY_PREFIX_RE = /^(?:\.github\/|tests\/architecture\/|packages\/api-v1\/)/
const FIRST_LINE_VERDICT_RE = /^VERDICT:\s*(APPROVE|REQUEST-CHANGES)\b/i
const SHA_MENTION_RE = /\b(?:head|commit|on|at|@)\s+`?([0-9a-f]{7,40})`?\b/gi
const RED_CHECK_OUTCOMES = new Set(['FAILURE', 'TIMED_OUT', 'ERROR', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])
const REQUIRED_CHECKS = ['checks', 'host']
const AUTHORIZED_SELF_MERGE_BASE = 'integration/m2'
const EXEC_TIMEOUT_MS = 15_000
const AGENT_DECK_TIMEOUT_MS = 10_000

/**
 * Returns true if any changed file is coordinator-only (D303 / PROCESS.md §5).
 * @param {readonly string[]} files
 * @returns {boolean}
 */
export function touchesCoordinatorOnlyPaths(files) {
  return files.some((f) => COORDINATOR_ONLY_PATH_RE.test(f) || COORDINATOR_ONLY_PREFIX_RE.test(f))
}

/**
 * Maps a lane branch name (`lane/L<n>-*`) to its agent-deck session title (`dsh-gem-<n>`).
 * @param {string} branchName
 * @returns {string | null}
 */
export function mapBranchToLaneSession(branchName) {
  const match = LANE_BRANCH_RE.exec(branchName)
  return match ? `dsh-gem-${match[1]}` : null
}

/**
 * Determines which reviewers apply to a PR based on its changed file paths and any
 * single Codex reviewer explicitly requested. Never selects both `dsh-codex-review3`
 * and `dsh-codex-review4` for the same PR.
 * @param {readonly string[]} files
 * @param {string | null} [requestedCodexReviewer=null]
 * @returns {string[]}
 */
export function selectApplicableReviewers(files, requestedCodexReviewer = null) {
  const reviewers = new Set()
  const hasCodex3Path = files.some((f) => CODEX3_PATH_RE.test(f))
  const hasCodex4Path = files.some((f) => CODEX4_PATH_RE.test(f))
  const hasClaudePath = files.some((f) => CLAUDE_PATH_RE.test(f))

  if (requestedCodexReviewer === 'dsh-codex-review3' || requestedCodexReviewer === 'dsh-codex-review4') {
    reviewers.add(requestedCodexReviewer)
  } else if (hasCodex3Path) {
    reviewers.add('dsh-codex-review3')
  } else if (hasCodex4Path) {
    reviewers.add('dsh-codex-review4')
  } else if (files.length > 0) {
    reviewers.add('dsh-codex-review3')
  }

  if (hasClaudePath) {
    reviewers.add('dsh-claude-review')
  }
  return [...reviewers].toSorted()
}

/**
 * Classifies a GitHub PR review's verdict as `'approve'`, `'request-changes'`, or `'comment'`.
 * @param {{ state?: string, body?: string }} review
 * @returns {'approve' | 'request-changes' | 'comment'}
 */
export function classifyReviewVerdict(review) {
  const state = String(review.state ?? '').toUpperCase()
  const body = String(review.body ?? '')
  if (state === 'CHANGES_REQUESTED' || /VERDICT:\s*REQUEST-CHANGES/i.test(body)) {
    return 'request-changes'
  }
  if (state === 'APPROVED' || /VERDICT:\s*APPROVE\b/i.test(body)) {
    return 'approve'
  }
  return 'comment'
}

/**
 * Classifies a PR issue comment as a verdict only when its first non-empty line is
 * `VERDICT: APPROVE` or `VERDICT: REQUEST-CHANGES`.
 * @param {{ body?: string }} comment
 * @returns {'approve' | 'request-changes' | 'comment'}
 */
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
 * Returns true if a review or verdict-comment entry is attributable to `reviewer`.
 * For multi-reviewer PRs, an unnamed shared-account verdict is never credited to multiple reviewers.
 * PR issue comments with first-line `VERDICT:` that do not name a Codex reviewer are attributed
 * to `dsh-claude-review` when `dsh-claude-review` is applicable.
 * @param {{ author?: { login?: string }, body?: string, source?: 'review' | 'comment' }} entry
 * @param {string} reviewer
 * @param {readonly string[]} applicableReviewers
 * @returns {boolean}
 */
function reviewMatchesReviewer(entry, reviewer, applicableReviewers) {
  const login = String(entry.author?.login ?? '').toLowerCase()
  const body = String(entry.body ?? '').toLowerCase()
  const target = reviewer.toLowerCase()

  if (login.includes(target) || body.includes(target)) return true

  const namesCodex3 = body.includes('dsh-codex-review3')
  const namesCodex4 = body.includes('dsh-codex-review4')
  const namesClaude = body.includes('dsh-claude-review') || /\bclaude\b/.test(body)
  if (namesCodex3 || namesCodex4 || namesClaude) {
    if (reviewer === 'dsh-claude-review') return namesClaude
    if (reviewer === 'dsh-codex-review3') return namesCodex3
    if (reviewer === 'dsh-codex-review4') return namesCodex4
    return false
  }

  // PR issue comments with first-line VERDICT are used by dsh-claude-review; attribute to it
  // when applicable without crediting Codex reviewers from the same comment.
  if (entry.source === 'comment' && applicableReviewers.includes('dsh-claude-review')) {
    return reviewer === 'dsh-claude-review'
  }

  // Only credit an unnamed shared-account verdict when there is a single unambiguous reviewer.
  return applicableReviewers.length === 1 && applicableReviewers[0] === reviewer
}

/**
 * Returns true if a GitHub PR review applies to the PR's exact current head commit.
 * Requires a non-empty `review.commit.oid === headRefOid` (no timestamp fallback when commit is null).
 * @param {{ commit?: { oid?: string } | null }} review
 * @param {string} headRefOid
 * @returns {boolean}
 */
function reviewCoversCurrentHead(review, headRefOid) {
  const reviewOid = typeof review.commit?.oid === 'string' ? review.commit.oid.trim() : ''
  return reviewOid.length > 0 && headRefOid.length > 0 && reviewOid === headRefOid
}

/**
 * Returns true if a PR verdict comment covers the current head commit: either the body
 * references the current short/full SHA, or it mentions no conflicting SHA and was posted
 * at or after `lastCommitAt`.
 * @param {{ body?: string, createdAt?: string }} comment
 * @param {string} headRefOid
 * @param {number} lastCommitMs
 * @returns {boolean}
 */
function commentCoversCurrentHead(comment, headRefOid, lastCommitMs) {
  const body = String(comment.body ?? '')
  const shortHead = headRefOid.slice(0, 7).toLowerCase()
  if (shortHead.length === 7 && body.toLowerCase().includes(shortHead)) {
    return true
  }
  const mentionedShas = []
  for (const match of body.matchAll(SHA_MENTION_RE)) {
    if (match[1]) mentionedShas.push(match[1].toLowerCase())
  }
  if (mentionedShas.length > 0) {
    return mentionedShas.some((sha) => headRefOid.toLowerCase().startsWith(sha))
  }
  const createdMs = Date.parse(String(comment.createdAt ?? ''))
  return Number.isFinite(createdMs) && Number.isFinite(lastCommitMs) && createdMs >= lastCommitMs
}

/**
 * Checks whether all CI checks on the PR head are green and required checks (`checks`, `host`) succeeded.
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]} checks
 * @returns {boolean}
 */
export function areChecksGreen(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return false
  const succeeded = new Set()
  for (const check of checks) {
    const outcome = String(check.conclusion || check.status || '').toUpperCase()
    const name = String(check.name || check.context || '')
    if (outcome === 'SUCCESS') {
      succeeded.add(name)
      continue
    }
    if (outcome === 'SKIPPED' && name === 'main-via-pr') continue
    return false
  }
  return REQUIRED_CHECKS.every((req) => succeeded.has(req))
}

/**
 * Returns true if any non-host check on the PR head has a failing outcome.
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]} checks
 * @returns {boolean}
 */
export function hasRedNonHostChecks(checks) {
  if (!Array.isArray(checks)) return false
  for (const check of checks) {
    const name = String(check.name || check.context || '')
    if (name === 'host' || name === 'main-via-pr') continue
    const outcome = String(check.conclusion || check.status || '').toUpperCase()
    if (RED_CHECK_OUTCOMES.has(outcome)) return true
  }
  return false
}

/**
 * Checks whether a lane's last output ends with `NEED: next brief` (allowing trailing marker line).
 * @param {string} output
 * @returns {boolean}
 */
export function endsWithNeedNextBrief(output) {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('===AGENTDECK_DONE==='))
  const last = lines.at(-1) ?? ''
  return last === 'NEED: next brief'
}

/**
 * Pure decision function evaluating all D303 §2 + pr-loop v2 reminder rules.
 *
 * @param {{
 *   prs: readonly {
 *     number: number,
 *     title: string,
 *     headRefName: string,
 *     headRefOid: string,
 *     mergeable?: string,
 *     lastCommitAt: string,
 *     files: readonly string[],
 *     requestedCodexReviewer?: string | null,
 *     reviews: readonly { author?: { login?: string }, state?: string, body?: string, commit?: { oid?: string } | null, submittedAt: string }[],
 *     comments?: readonly { author?: { login?: string }, body?: string, createdAt: string }[],
 *     checks: readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]
 *   }[],
 *   sessions: readonly { id: string, title: string, status: string, lastOutput?: string }[],
 *   basePushCi?: { headSha: string, status?: string, conclusion?: string | null } | null
 * }} snapshot
 * @param {{ lastSentAt?: Record<string, number> }} state
 * @param {number} nowMs
 * @param {number} [cooldownMs=DEFAULT_COOLDOWN_MS]
 * @param {string} [baseBranch='integration/m2']
 * @returns {{
 *   decisions: Array<{
 *     action: 'ping-reviewer' | 'ping-lane-findings' | 'ping-lane-merge' | 'ping-lane-continue' | 'ping-coordinator',
 *     key: string,
 *     target: string,
 *     message: string,
 *     reason: string,
 *     deduped: boolean
 *   }>
 * }}
 */
export function evaluatePrLoop(
  snapshot,
  state,
  nowMs,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  baseBranch = AUTHORIZED_SELF_MERGE_BASE,
) {
  const lastSentAt = state.lastSentAt ?? {}
  const sessionByTitle = new Map(snapshot.sessions.map((s) => [s.title, s]))
  const lanesWithOpenPr = new Set()
  const rawActions = []

  // (B) If the latest push CI run on baseBranch (integration/m2) failed, ping coordinator once
  // per failing SHA and hold all self-merge reminders until it is green.
  const baseCi = snapshot.basePushCi ?? null
  const baseCiOutcome = String(baseCi?.conclusion ?? '').toUpperCase()
  const baseCiRed = Boolean(baseCi && RED_CHECK_OUTCOMES.has(baseCiOutcome))
  if (baseCiRed && baseCi) {
    const shortBaseSha = String(baseCi.headSha ?? '').slice(0, 7) || 'unknown'
    rawActions.push({
      action: 'ping-coordinator',
      key: `base-ci-failed:${baseBranch}:${shortBaseSha}`,
      target: COORDINATOR_SESSION_ID,
      message: `Alert: latest push CI on ${baseBranch} (${shortBaseSha}) failed (${baseCiOutcome}). Holding lane self-merges until ${baseBranch} is green.`,
      reason: `latest push CI on ${baseBranch} (${shortBaseSha}) concluded ${baseCiOutcome}`,
    })
  }

  for (const pr of snapshot.prs) {
    const shortHead = pr.headRefOid.slice(0, 7)
    const lastCommitMs = Date.parse(pr.lastCommitAt)
    const laneTitle = mapBranchToLaneSession(pr.headRefName)
    if (laneTitle) lanesWithOpenPr.add(laneTitle)
    const laneSession = laneTitle ? sessionByTitle.get(laneTitle) : undefined
    const laneIdle = laneSession?.status === 'waiting'
    const reviewers = selectApplicableReviewers(pr.files, pr.requestedCodexReviewer ?? null)

    // Combine current-head PR reviews and first-line VERDICT PR comments
    const currentHeadVerdicts = [
      ...pr.reviews
        .filter((r) => classifyReviewVerdict(r) !== 'comment' && reviewCoversCurrentHead(r, pr.headRefOid))
        .map((r) => ({
          source: /** @type {'review'} */ ('review'),
          author: r.author,
          body: r.body,
          verdict: classifyReviewVerdict(r),
          submittedAt: r.submittedAt,
        })),
      ...(pr.comments ?? [])
        .filter((c) => classifyCommentVerdict(c) !== 'comment' && commentCoversCurrentHead(c, pr.headRefOid, lastCommitMs))
        .map((c) => ({
          source: /** @type {'comment'} */ ('comment'),
          author: c.author,
          body: c.body,
          verdict: classifyCommentVerdict(c),
          submittedAt: c.createdAt,
        })),
    ]

    // (a) Current head awaiting review from any applicable reviewer -> ping reviewer
    let allReviewersApprovedCurrentHead = reviewers.length > 0
    let latestFindingsAt = 0
    const attributed = new Set()

    for (const reviewer of reviewers) {
      const matching = currentHeadVerdicts
        .filter((v) => reviewMatchesReviewer(v, reviewer, reviewers))
        .toSorted((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
      for (const v of matching) attributed.add(v)
      const latest = matching.at(-1)

      if (!latest) {
        allReviewersApprovedCurrentHead = false
        const prefix = reviewer.startsWith('dsh-codex-') ? 'New task, ignore earlier task context. ' : ''
        rawActions.push({
          action: 'ping-reviewer',
          key: `review:pr#${pr.number}:${reviewer}:${shortHead}`,
          target: reviewer,
          message: `${prefix}Reminder: PR #${pr.number} (head ${shortHead}, branch ${pr.headRefName} -> ${baseBranch}) has commits awaiting review.`,
          reason: `PR #${pr.number} head ${shortHead} awaiting review by ${reviewer}`,
        })
      } else if (latest.verdict === 'request-changes') {
        allReviewersApprovedCurrentHead = false
        const ms = Date.parse(latest.submittedAt)
        if (Number.isFinite(ms) && ms > latestFindingsAt) latestFindingsAt = ms
      } else if (latest.verdict !== 'approve') {
        allReviewersApprovedCurrentHead = false
      }
    }

    // Retain unresolved unattributed/ambiguous REQUEST-CHANGES on the current head
    const unattributedVerdicts = currentHeadVerdicts
      .filter((v) => !attributed.has(v))
      .toSorted((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    const latestUnattributed = unattributedVerdicts.at(-1)
    if (latestUnattributed && latestUnattributed.verdict === 'request-changes') {
      allReviewersApprovedCurrentHead = false
      const ms = Date.parse(latestUnattributed.submittedAt)
      if (Number.isFinite(ms) && ms > latestFindingsAt) latestFindingsAt = ms
    }

    // (b) Findings on current head while lane session is idle -> ping lane
    if (laneTitle && laneIdle && latestFindingsAt > 0) {
      const iso = new Date(latestFindingsAt).toISOString()
      rawActions.push({
        action: 'ping-lane-findings',
        key: `findings:pr#${pr.number}:${laneTitle}:${iso}`,
        target: laneTitle,
        message: `Reminder: PR #${pr.number} (head ${shortHead}) has review findings on the current head. Please address and request re-review.`,
        reason: `PR #${pr.number} has REQUEST-CHANGES at ${iso} and ${laneTitle} is waiting`,
      })
    }

    // (3a) Lane idle with an open PR whose non-host checks are red -> ping lane to continue/fix
    if (laneTitle && laneIdle && hasRedNonHostChecks(pr.checks)) {
      rawActions.push({
        action: 'ping-lane-continue',
        key: `continue:pr#${pr.number}:${laneTitle}:${shortHead}`,
        target: laneTitle,
        message: CONTINUE_MESSAGE,
        reason: `PR #${pr.number} has red non-host checks and ${laneTitle} is waiting`,
      })
    }

    // (c) Green + clean + lane idle + authorized base + no coordinator-only files -> ping lane to merge
    // (or hold self-merge if baseBranch push CI is red)
    if (
      baseBranch === AUTHORIZED_SELF_MERGE_BASE &&
      laneTitle &&
      laneIdle &&
      allReviewersApprovedCurrentHead &&
      latestFindingsAt === 0 &&
      areChecksGreen(pr.checks) &&
      pr.mergeable === 'MERGEABLE' &&
      !touchesCoordinatorOnlyPaths(pr.files)
    ) {
      if (baseCiRed && baseCi) {
        const shortBaseSha = String(baseCi.headSha ?? '').slice(0, 7) || 'unknown'
        rawActions.push({
          action: 'ping-lane-continue',
          key: `hold-merge:pr#${pr.number}:${laneTitle}:${shortBaseSha}`,
          target: laneTitle,
          message: `Hold self-merge on PR #${pr.number}: ${baseBranch} push CI is red at ${shortBaseSha}. Wait until ${baseBranch} is green.`,
          reason: `holding self-merge on PR #${pr.number} because ${baseBranch} CI is red at ${shortBaseSha}`,
        })
      } else {
        rawActions.push({
          action: 'ping-lane-merge',
          key: `merge:pr#${pr.number}:${laneTitle}:${shortHead}`,
          target: laneTitle,
          message: `Reminder: PR #${pr.number} (head ${shortHead}) is green and approved. Please self-merge with gh pr merge ${pr.number} --squash --match-head-commit ${pr.headRefOid} if all D303 checks hold.`,
          reason: `PR #${pr.number} is green, approved, clean, and ${laneTitle} is waiting`,
        })
      }
    }
  }

  // (d) & (3b) Idle lanes with no open PR or ending with 'NEED: next brief'
  const laneSessions = snapshot.sessions
    .filter((s) => LANE_TITLE_RE.test(s.title) && s.status === 'waiting')
    .toSorted((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))

  for (const lane of laneSessions) {
    const needsBrief = endsWithNeedNextBrief(lane.lastOutput ?? '')
    const hasOpenPr = lanesWithOpenPr.has(lane.title)
    if (!hasOpenPr && !needsBrief) {
      rawActions.push({
        action: 'ping-lane-continue',
        key: `continue:${lane.title}:no-open-pr`,
        target: lane.title,
        message: CONTINUE_MESSAGE,
        reason: `${lane.title} waiting with no open PR`,
      })
    }
    if (!hasOpenPr || needsBrief) {
      const cause = needsBrief ? 'need-next-brief' : 'no-open-pr'
      rawActions.push({
        action: 'ping-coordinator',
        key: `idle:${lane.title}:${cause}`,
        target: COORDINATOR_SESSION_ID,
        message: `Reminder: ${lane.title} is idle (${needsBrief ? 'last output ends with NEED: next brief' : 'no open PR to integration/m2'}).`,
        reason: `${lane.title} waiting (${cause})`,
      })
    }
  }

  const decisions = rawActions.map((item) => {
    const prev = lastSentAt[item.key]
    const deduped = typeof prev === 'number' && nowMs - prev < cooldownMs
    return { ...item, deduped }
  })

  return { decisions }
}

/**
 * Fetches live open PRs targeting `baseBranch` via `gh` (including PR reviews and comments).
 * @param {{ repo: string, baseBranch: string }} opts
 */
export function fetchLivePrs({ repo, baseBranch }) {
  const listRaw = execFileSync(
    'gh',
    ['pr', 'list', '--repo', repo, '--base', baseBranch, '--state', 'open', '--limit', '50', '--json', 'number'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
  )
  const prNumbers = JSON.parse(listRaw)
    .map((p) => Number(p.number))
    .filter((n) => Number.isInteger(n) && n > 0)

  return prNumbers.map((num) => {
    const viewRaw = execFileSync(
      'gh',
      [
        'pr',
        'view',
        String(num),
        '--repo',
        repo,
        '--json',
        'number,title,headRefName,headRefOid,mergeable,commits,files,reviews,comments,statusCheckRollup',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
    )
    const pr = JSON.parse(viewRaw)
    const commits = Array.isArray(pr.commits) ? pr.commits : []
    const lastCommit = commits.at(-1)
    const lastCommitAt = String(lastCommit?.committedDate ?? lastCommit?.authoredDate ?? '')
    const files = Array.isArray(pr.files) ? pr.files.map((f) => String(f.path ?? '')).filter(Boolean) : []
    return {
      number: Number(pr.number),
      title: String(pr.title ?? ''),
      headRefName: String(pr.headRefName ?? ''),
      headRefOid: String(pr.headRefOid ?? ''),
      mergeable: String(pr.mergeable ?? 'UNKNOWN'),
      lastCommitAt,
      files,
      reviews: Array.isArray(pr.reviews) ? pr.reviews : [],
      comments: Array.isArray(pr.comments) ? pr.comments : [],
      checks: Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [],
    }
  })
}

/**
 * Fetches the latest push workflow run on `baseBranch` via `gh`.
 * @param {{ repo: string, baseBranch: string }} opts
 * @returns {{ headSha: string, status: string, conclusion: string | null } | null}
 */
export function fetchLatestBasePushCi({ repo, baseBranch }) {
  try {
    const raw = execFileSync(
      'gh',
      [
        'run',
        'list',
        '--repo',
        repo,
        '--branch',
        baseBranch,
        '--event',
        'push',
        '--limit',
        '1',
        '--json',
        'headSha,status,conclusion',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
    )
    const runs = JSON.parse(raw)
    const latest = Array.isArray(runs) ? runs[0] : null
    if (!latest || typeof latest.headSha !== 'string') return null
    return {
      headSha: latest.headSha,
      status: String(latest.status ?? ''),
      conclusion: latest.conclusion ? String(latest.conclusion) : null,
    }
  } catch {
    return null
  }
}

/**
 * Fetches live `dsh-gem-*` lane sessions via `agent-deck`.
 * Uses live `status` from `agent-deck list --json` directly and applies bounded timeouts.
 */
export function fetchLiveLaneSessions() {
  const raw = execFileSync('agent-deck', ['list', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: AGENT_DECK_TIMEOUT_MS,
  })
  const sessions = JSON.parse(raw)
  const laneSessions = []
  for (const s of sessions) {
    const title = String(s.title ?? '')
    if (!LANE_TITLE_RE.test(title)) continue
    const status = String(s.status ?? 'unknown')
    let lastOutput = ''
    if (status === 'waiting') {
      try {
        lastOutput = execFileSync('agent-deck', ['session', 'output', title], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: AGENT_DECK_TIMEOUT_MS,
        })
      } catch {
        // Output unavailable or timed out; treat as empty.
      }
    }
    laneSessions.push({ id: String(s.id ?? title), title, status, lastOutput })
  }
  return laneSessions
}

/**
 * Sends a single reminder ping via `agent-deck session send <target> --no-tag --no-wait`.
 * @param {string} target
 * @param {string} message
 */
export function sendAgentDeckPing(target, message) {
  execFileSync('agent-deck', ['session', 'send', target, '--no-tag', '--no-wait', message], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: AGENT_DECK_TIMEOUT_MS,
  })
}

/** @param {unknown} err @returns {boolean} */
export function isTimeoutError(err) {
  if (!err || typeof err !== 'object') return false
  const code = /** @type {{ code?: unknown }} */ (err).code
  if (code === 'ETIMEDOUT') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /ETIMEDOUT|timed out/i.test(msg)
}

/** Synchronous non-busy sleep for retry backoff without extra dependencies. @param {number} ms */
export function sleepSync(ms) {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** @param {string} stateFile @returns {{ lastSentAt: Record<string, number> }} */
export function loadState(stateFile) {
  if (!existsSync(stateFile)) return { lastSentAt: {} }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.lastSentAt && typeof parsed.lastSentAt === 'object') {
      return { lastSentAt: { ...parsed.lastSentAt } }
    }
  } catch {
    // Corrupted state resets cleanly rather than crashing the launchd loop.
  }
  return { lastSentAt: {} }
}

/** @param {string} stateFile @param {{ lastSentAt: Record<string, number> }} state */
export function saveState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

/** @param {string} logFile @param {Record<string, unknown>} record */
export function appendLog(logFile, record) {
  mkdirSync(dirname(logFile), { recursive: true })
  appendFileSync(logFile, `${JSON.stringify(record)}\n`, 'utf8')
}

/**
 * Runs one complete pr-loop pass: checks OFF flag, evaluates, sends pings with one ETIMEDOUT
 * retry, updates cooldown state, and logs JSON lines.
 * @param {{
 *   dryRun?: boolean,
 *   repo?: string,
 *   baseBranch?: string,
 *   stateFile?: string,
 *   logFile?: string,
 *   offFile?: string,
 *   nowMs?: number,
 *   cooldownMs?: number,
 *   dedupeMs?: number,
 *   retryBackoffMs?: number,
 *   sleep?: (ms: number) => void,
 *   fetchPrs?: () => ReturnType<typeof fetchLivePrs>,
 *   fetchSessions?: () => ReturnType<typeof fetchLiveLaneSessions>,
 *   sendPing?: (target: string, message: string) => void
 * }} [options]
 */
export function runPrLoop(options = {}) {
  const dryRun = options.dryRun === true
  const repo = options.repo ?? 'windingwind/conductable'
  const baseBranch = options.baseBranch ?? 'integration/m2'
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE
  const logFile = options.logFile ?? DEFAULT_LOG_FILE
  const offFile = options.offFile ?? DEFAULT_OFF_FILE
  const nowMs = options.nowMs ?? Date.now()
  const cooldownMs = options.cooldownMs ?? options.dedupeMs ?? DEFAULT_COOLDOWN_MS
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS
  const sleep = options.sleep ?? sleepSync
  const timestamp = new Date(nowMs).toISOString()

  if (existsSync(offFile)) {
    if (!dryRun) {
      appendLog(logFile, { timestamp, dryRun: false, action: 'noop', status: 'off', offFile })
    }
    return { timestamp, dryRun, off: true, prCount: 0, laneCount: 0, records: [] }
  }

  const fetchPrs = options.fetchPrs ?? (() => fetchLivePrs({ repo, baseBranch }))
  const fetchSessions = options.fetchSessions ?? fetchLiveLaneSessions
  const fetchBasePushCi = options.fetchBasePushCi ?? (() => fetchLatestBasePushCi({ repo, baseBranch }))
  const sendPing = options.sendPing ?? sendAgentDeckPing

  const state = loadState(stateFile)
  const snapshot = { prs: fetchPrs(), sessions: fetchSessions(), basePushCi: fetchBasePushCi() }
  const { decisions } = evaluatePrLoop(snapshot, state, nowMs, cooldownMs, baseBranch)
  const records = []

  for (const decision of decisions) {
    let status = 'deduped'
    let retried = false
    let errorMessage
    if (!decision.deduped) {
      if (dryRun) {
        status = 'dry-run'
      } else {
        const outcome = sendWithSingleTimeoutRetry(sendPing, decision.target, decision.message, retryBackoffMs, sleep)
        status = outcome.status
        retried = outcome.retried
        errorMessage = outcome.error
        if (status === 'sent') {
          state.lastSentAt[decision.key] = nowMs
        }
      }
    }

    const record = {
      timestamp,
      dryRun,
      action: decision.action,
      key: decision.key,
      target: decision.target,
      reason: decision.reason,
      status,
      ...(retried ? { retried: true } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    }
    records.push(record)
    if (!dryRun) {
      appendLog(logFile, record)
    }
  }

  if (!dryRun) {
    if (records.length === 0) {
      appendLog(logFile, { timestamp, dryRun: false, action: 'noop', status: 'idle', prCount: snapshot.prs.length })
    }
    saveState(stateFile, state)
  }

  return { timestamp, dryRun, off: false, prCount: snapshot.prs.length, laneCount: snapshot.sessions.length, records }
}

/**
 * Attempts `sendPing`, retrying once after `backoffMs` if the first failure is `ETIMEDOUT`.
 * @param {(target: string, message: string) => void} sendPing
 * @param {string} target
 * @param {string} message
 * @param {number} backoffMs
 * @param {(ms: number) => void} sleep
 * @returns {{ status: 'sent' | 'error', retried: boolean, error?: string }}
 */
function sendWithSingleTimeoutRetry(sendPing, target, message, backoffMs, sleep) {
  try {
    sendPing(target, message)
    return { status: 'sent', retried: false }
  } catch (firstErr) {
    if (!isTimeoutError(firstErr)) {
      return {
        status: 'error',
        retried: false,
        error: firstErr instanceof Error ? firstErr.message : String(firstErr),
      }
    }
    sleep(backoffMs)
    try {
      sendPing(target, message)
      return { status: 'sent', retried: true }
    } catch (secondErr) {
      return {
        status: 'error',
        retried: true,
        error: secondErr instanceof Error ? secondErr.message : String(secondErr),
      }
    }
  }
}
