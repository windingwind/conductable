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

/**
 * Returns the coordinator's agent-deck session id or title from `CONDUCTABLE_COORDINATOR_SESSION`, or
 * null. Without it, coordinator pings are skipped (no session id is ever hard-coded in the repo).
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function resolveCoordinatorSession(env = process.env) {
  const value = env['CONDUCTABLE_COORDINATOR_SESSION']?.trim()
  return value ? value : null
}
export const DEFAULT_DEDUPE_MS = 30 * 60 * 1000
export const DEFAULT_STATE_DIR = join(homedir(), '.local', 'share', 'conductable-pr-loop')
export const DEFAULT_STATE_FILE = join(DEFAULT_STATE_DIR, 'state.json')
export const DEFAULT_LOG_FILE = join(DEFAULT_STATE_DIR, 'pr-loop.log')

const LANE_BRANCH_RE = /^lane\/L(\d+)-/
const LANE_TITLE_RE = /^dsh-gem-(\d+)$/
const CODEX3_PATH_RE = /^(?:packages\/(?:session|messaging|organization|provider-[^/]+)\/|\.github\/|scripts\/)/
const CODEX4_PATH_RE = /^(?:tests\/|docs\/|tools\/|fixtures\/|requirements\/)/
const CLAUDE_PATH_RE = /^(?:packages\/(?:session\/src\/access|organization|agent-tools)\/)|(?:credential|auth|secret|token|owner-secret|sdk-transport)/i
const COORDINATOR_ONLY_PATH_RE = /^(?:tests\/pending-gates\.json|tests\/suites\.json|\.github\/|tests\/architecture\/|packages\/api-v1\/)$/
const COORDINATOR_ONLY_PREFIX_RE = /^(?:\.github\/|tests\/architecture\/|packages\/api-v1\/)/
const REQUIRED_CHECKS = ['checks', 'host']
const AUTHORIZED_SELF_MERGE_BASE = 'integration/m2'

/**
 * Returns true if any changed file is coordinator-only (owner decision D303; AGENTS.md rule 6).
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
 * Determines which reviewers apply to a PR based on its changed file paths.
 * @param {readonly string[]} files
 * @returns {string[]}
 */
export function selectApplicableReviewers(files) {
  const reviewers = new Set()
  for (const file of files) {
    if (CODEX3_PATH_RE.test(file)) reviewers.add('dsh-codex-review3')
    if (CODEX4_PATH_RE.test(file)) reviewers.add('dsh-codex-review4')
    if (CLAUDE_PATH_RE.test(file)) reviewers.add('dsh-claude-review')
  }
  if (reviewers.size === 0 && files.length > 0) {
    reviewers.add('dsh-codex-review3')
  }
  return [...reviewers].toSorted()
}

/**
 * Classifies a review's verdict as `'approve'`, `'request-changes'`, or `'comment'`.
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
 * Returns true if a review entry is attributable to the given reviewer handle.
 * For multi-reviewer PRs, an unnamed shared-account verdict is never credited to multiple reviewers.
 * @param {{ author?: { login?: string }, body?: string }} review
 * @param {string} reviewer
 * @param {readonly string[]} applicableReviewers
 * @returns {boolean}
 */
function reviewMatchesReviewer(review, reviewer, applicableReviewers) {
  const login = String(review.author?.login ?? '').toLowerCase()
  const body = String(review.body ?? '').toLowerCase()
  const target = reviewer.toLowerCase()

  if (login.includes(target) || body.includes(target)) return true

  const namesExplicitReviewer =
    body.includes('dsh-codex-review3') ||
    body.includes('dsh-codex-review4') ||
    body.includes('dsh-claude-review')
  if (namesExplicitReviewer) return false

  // Only credit an unnamed shared-account verdict when there is a single unambiguous reviewer.
  const verdict = classifyReviewVerdict(review)
  if (verdict === 'comment') return false
  return applicableReviewers.length === 1 && applicableReviewers[0] === reviewer
}

/**
 * Returns true if a review applies to the PR's exact current head commit.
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
 * Pure decision function evaluating all four D303 §2 reminder rules.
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
 *     reviews: readonly { author?: { login?: string }, state?: string, body?: string, submittedAt: string }[],
 *     checks: readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]
 *   }[],
 *   sessions: readonly { id: string, title: string, status: string, lastOutput?: string }[],
 *   coordinatorSession?: string | null
 * }} snapshot
 * @param {{ lastSentAt?: Record<string, number> }} state
 * @param {number} nowMs
 * @param {number} [dedupeMs=DEFAULT_DEDUPE_MS]
 * @returns {{
 *   decisions: Array<{
 *     action: 'ping-reviewer' | 'ping-lane-findings' | 'ping-lane-merge' | 'ping-coordinator',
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
  dedupeMs = DEFAULT_DEDUPE_MS,
  baseBranch = AUTHORIZED_SELF_MERGE_BASE,
) {
  const lastSentAt = state.lastSentAt ?? {}
  const sessionByTitle = new Map(snapshot.sessions.map((s) => [s.title, s]))
  const lanesWithOpenPr = new Set()
  const rawActions = []

  for (const pr of snapshot.prs) {
    const shortHead = pr.headRefOid.slice(0, 7)
    const laneTitle = mapBranchToLaneSession(pr.headRefName)
    if (laneTitle) lanesWithOpenPr.add(laneTitle)
    const laneSession = laneTitle ? sessionByTitle.get(laneTitle) : undefined
    const laneIdle = laneSession?.status === 'waiting'
    const reviewers = selectApplicableReviewers(pr.files)

    // (a) Current head awaiting review from any applicable reviewer -> ping reviewer
    let allReviewersApprovedCurrentHead = reviewers.length > 0
    let latestFindingsAt = 0
    const attributedReviews = new Set()

    for (const reviewer of reviewers) {
      const matching = pr.reviews
        .filter(
          (r) =>
            classifyReviewVerdict(r) !== 'comment' &&
            reviewMatchesReviewer(r, reviewer, reviewers) &&
            reviewCoversCurrentHead(r, pr.headRefOid),
        )
        .toSorted((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
      for (const r of matching) attributedReviews.add(r)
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
      } else {
        const verdict = classifyReviewVerdict(latest)
        if (verdict === 'request-changes') {
          allReviewersApprovedCurrentHead = false
          const ms = Date.parse(latest.submittedAt)
          if (Number.isFinite(ms) && ms > latestFindingsAt) latestFindingsAt = ms
        } else if (verdict !== 'approve') {
          allReviewersApprovedCurrentHead = false
        }
      }
    }

    // Retain unresolved unattributed/ambiguous REQUEST-CHANGES on the current head (ignore non-verdict comments)
    const unattributedVerdicts = pr.reviews
      .filter(
        (r) =>
          !attributedReviews.has(r) &&
          classifyReviewVerdict(r) !== 'comment' &&
          reviewCoversCurrentHead(r, pr.headRefOid),
      )
      .toSorted((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    const latestUnattributed = unattributedVerdicts.at(-1)
    if (latestUnattributed && classifyReviewVerdict(latestUnattributed) === 'request-changes') {
      allReviewersApprovedCurrentHead = false
      const ms = Date.parse(latestUnattributed.submittedAt)
      if (Number.isFinite(ms) && ms > latestFindingsAt) latestFindingsAt = ms
    }

    // (b) Findings newer than last commit while lane session is idle -> ping lane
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

    // (c) Green + clean + lane idle + authorized base + no coordinator-only files -> ping lane to merge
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
      rawActions.push({
        action: 'ping-lane-merge',
        key: `merge:pr#${pr.number}:${laneTitle}:${shortHead}`,
        target: laneTitle,
        message: `Reminder: PR #${pr.number} (head ${shortHead}) is green and approved. Please self-merge with gh pr merge ${pr.number} --squash --match-head-commit ${pr.headRefOid} if all D303 checks hold.`,
        reason: `PR #${pr.number} is green, approved, clean, and ${laneTitle} is waiting`,
      })
    }
  }

  // (d) Idle lane with no open PR, or last output ends with 'NEED: next brief' -> ping coordinator
  const laneSessions = snapshot.sessions
    .filter((s) => LANE_TITLE_RE.test(s.title) && s.status === 'waiting')
    .toSorted((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))

  const coordinatorSession = snapshot.coordinatorSession ?? null
  for (const lane of coordinatorSession ? laneSessions : []) {
    const needsBrief = endsWithNeedNextBrief(lane.lastOutput ?? '')
    const hasOpenPr = lanesWithOpenPr.has(lane.title)
    if (!hasOpenPr || needsBrief) {
      const cause = needsBrief ? 'need-next-brief' : 'no-open-pr'
      rawActions.push({
        action: 'ping-coordinator',
        key: `idle:${lane.title}:${cause}`,
        target: coordinatorSession,
        message: `Reminder: ${lane.title} is idle (${needsBrief ? 'last output ends with NEED: next brief' : 'no open PR to integration/m2'}).`,
        reason: `${lane.title} waiting (${cause})`,
      })
    }
  }

  const decisions = rawActions.map((item) => {
    const prev = lastSentAt[item.key]
    const deduped = typeof prev === 'number' && nowMs - prev < dedupeMs
    return { ...item, deduped }
  })

  return { decisions }
}

/**
 * Fetches live open PRs targeting `baseBranch` via `gh`.
 * @param {{ repo: string, baseBranch: string }} opts
 */
export function fetchLivePrs({ repo, baseBranch }) {
  const listRaw = execFileSync(
    'gh',
    ['pr', 'list', '--repo', repo, '--base', baseBranch, '--state', 'open', '--limit', '50', '--json', 'number'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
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
        'number,title,headRefName,headRefOid,mergeable,commits,files,reviews,statusCheckRollup',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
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
      checks: Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [],
    }
  })
}

/**
 * Fetches live `dsh-gem-*` lane sessions via `agent-deck`.
 */
export function fetchLiveLaneSessions() {
  const raw = execFileSync('agent-deck', ['list', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const sessions = JSON.parse(raw)
  const laneSessions = []
  for (const s of sessions) {
    const title = String(s.title ?? '')
    if (!LANE_TITLE_RE.test(title)) continue
    let status = String(s.status ?? 'unknown')
    let lastOutput = ''
    try {
      const shown = JSON.parse(
        execFileSync('agent-deck', ['session', 'show', title, '--json'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      )
      status = String(shown.status ?? status)
    } catch {
      // Fall back to list status if show fails for a transient session.
    }
    if (status === 'waiting') {
      try {
        lastOutput = execFileSync('agent-deck', ['session', 'output', title], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch {
        // Output unavailable; treat as empty.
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
  })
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
 * Runs one complete pr-loop pass: evaluate, optionally send pings, update dedupe state, and log JSON lines.
 * @param {{
 *   dryRun?: boolean,
 *   repo?: string,
 *   baseBranch?: string,
 *   stateFile?: string,
 *   logFile?: string,
 *   nowMs?: number,
 *   dedupeMs?: number,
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
  const nowMs = options.nowMs ?? Date.now()
  const dedupeMs = options.dedupeMs ?? DEFAULT_DEDUPE_MS
  const fetchPrs = options.fetchPrs ?? (() => fetchLivePrs({ repo, baseBranch }))
  const fetchSessions = options.fetchSessions ?? fetchLiveLaneSessions
  const sendPing = options.sendPing ?? sendAgentDeckPing

  const state = loadState(stateFile)
  const coordinatorSession =
    options.coordinatorSession === undefined ? resolveCoordinatorSession() : options.coordinatorSession
  const snapshot = { prs: fetchPrs(), sessions: fetchSessions(), coordinatorSession }
  const { decisions } = evaluatePrLoop(snapshot, state, nowMs, dedupeMs, baseBranch)
  const timestamp = new Date(nowMs).toISOString()
  const records = []

  for (const decision of decisions) {
    let status = 'deduped'
    let errorMessage
    if (!decision.deduped) {
      if (dryRun) {
        status = 'dry-run'
      } else {
        try {
          sendPing(decision.target, decision.message)
          state.lastSentAt[decision.key] = nowMs
          status = 'sent'
        } catch (err) {
          status = 'error'
          errorMessage = err instanceof Error ? err.message : String(err)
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

  return { timestamp, dryRun, prCount: snapshot.prs.length, laneCount: snapshot.sessions.length, records }
}
