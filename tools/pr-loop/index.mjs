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
export const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000
/** Backwards-compatible alias for `DEFAULT_COOLDOWN_MS`. */
export const DEFAULT_DEDUPE_MS = DEFAULT_COOLDOWN_MS
export const DEFAULT_RETRY_BACKOFF_MS = 2_000
/** Stall alarm: a reviewable head without a verdict, or a green+approved PR left unmerged, this long. */
export const STALL_PR_MS = 20 * 60 * 1000
/**
 * Review-wait alarm: an open PR whose current head still lacks a verdict from a required reviewer
 * this long while a reviewer session is idle pings the coordinator. Fires whether or not the CI gate
 * let the reviewer ping out, so a gate that wrongly blocks review pings can no longer stall silently.
 */
export const STALL_REVIEW_WAIT_MS = 15 * 60 * 1000
/** Stall alarm: the base branch has not advanced this long while an open PR is green and approved. */
export const STALL_BASE_MS = 45 * 60 * 1000

/**
 * True when `CONDUCTABLE_PRLOOP_CI_HELD=1`: cloud CI is deliberately unavailable, so reviewers are
 * pinged on every new head regardless of check state; red checks (base or PR) are treated as the outage,
 * so they neither hold merges nor prompt lanes to fix them; lanes get no merge prompts (merges are
 * held with CI); merge stall alarms are off. Local operator setting only; unset it as soon as CI runs again.
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveCiHeld(env = process.env) {
  return env['CONDUCTABLE_PRLOOP_CI_HELD']?.trim() === '1'
}
export const DEFAULT_STATE_DIR = join(homedir(), '.local', 'share', 'conductable-pr-loop')
export const DEFAULT_TRAIN_DATA_DIR = join(homedir(), '.local', 'share', 'conductable', 'merge-train')
export const DEFAULT_REVIEWER_OVERRIDES_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'reviewer-overrides.txt')
export const DEFAULT_STATE_FILE = join(DEFAULT_STATE_DIR, 'state.json')
export const DEFAULT_LOG_FILE = join(DEFAULT_STATE_DIR, 'pr-loop.log')
export const DEFAULT_OFF_FILE = join(DEFAULT_STATE_DIR, 'OFF')
export const DEFAULT_GIT_CACHE_DIR = join(DEFAULT_STATE_DIR, 'repo.git')
export const CONTINUE_MESSAGE = 'continue: fix your red checks / next queued brief, or reply NEED: next brief'

const LANE_BRANCH_RE = /^lane\/L(\d+)-/
const KNOWN_LANE_NUMBERS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
const LANE_TITLE_RE = /^dsh-gem-(\d+)$/
const CODEX3_PATH_RE = /^(?:packages\/(?:session|messaging|organization|agent-tools|coordination|conductor|channel-[^/]+|ui|bundle|provider-[^/]+)\/|examples\/|\.github\/|scripts\/)/
const CODEX4_PATH_RE = /^(?:tests\/|docs\/|tools\/|fixtures\/|requirements\/)/
const CLAUDE_PATH_RE = /^(?:packages\/(?:session\/src\/access|organization|agent-tools)\/)|(?:credential|auth|secret|token|owner-secret|sdk-transport)/i
const COORDINATOR_ONLY_PATH_RE = /^(?:tests\/pending-gates\.json|tests\/suites\.json|\.github\/|tests\/architecture\/|scripts\/architecture\/|packages\/api-v1\/)$/
const COORDINATOR_ONLY_PREFIX_RE = /^(?:\.github\/|tests\/architecture\/|scripts\/architecture\/|packages\/api-v1\/)/
const FIRST_LINE_VERDICT_RE = /^VERDICT:\s*(APPROVE|REQUEST-CHANGES)\b/i
const HEX_SHA_RE = /\b([0-9a-f]{7,40})\b/gi
const RED_CHECK_OUTCOMES = new Set(['FAILURE', 'TIMED_OUT', 'ERROR', 'ACTION_REQUIRED', 'STARTUP_FAILURE'])
// Required cloud check sets: the single `verify` job (ci.yml since #81) or, for heads whose CI ran
// before #81, the legacy per-job set. One complete set suffices.
const REQUIRED_CLOUD_CHECK_SETS = [
  ['verify'],
  [
    'checks',
    'gates (test:integration)',
    'gates (test:contract)',
    'gates (test:security)',
    'gates (test:e2e:fake)',
    'gates (test:compat)',
    'api-diff',
    'secret-scan',
  ],
]
/** Names of required cloud checks: these must be SUCCESS; a SKIPPED required check never counts. */
const REQUIRED_CHECK_NAMES = new Set(REQUIRED_CLOUD_CHECK_SETS.flat())
/** @param {Set<string>} satisfied @param {readonly string[]} [extra] */
function hasCompleteCheckSet(satisfied, extra = []) {
  return REQUIRED_CLOUD_CHECK_SETS.some((set) => [...set, ...extra].every((req) => satisfied.has(req)))
}
export const M2_BASE = 'integration/m2'
export const W2_BASE = 'integration/w2'
export const AUTHORIZED_BASES = [M2_BASE, W2_BASE]
export const AUTHORIZED_BASE_SET = new Set(AUTHORIZED_BASES)
const AUTHORIZED_SELF_MERGE_BASE = M2_BASE

/** @param {string} base @returns {boolean} */
export function isAuthorizedBase(base) {
  return AUTHORIZED_BASE_SET.has(base)
}

/** @param {string} base @returns {string} */
export function baseSlug(base) {
  return String(base).replace(/\//g, '-')
}
const EXEC_TIMEOUT_MS = 15_000
const AGENT_DECK_TIMEOUT_MS = 10_000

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

const KNOWN_REVIEWER_HANDLES = new Set(['dsh-codex-review2', 'dsh-codex-review3', 'dsh-codex-review4', 'dsh-claude-review'])
const OVERRIDE_LINE_RE = /^#?(\d+)\s+replace=([^\s#]+)\s+with=([^\s#]+)$/

/**
 * Reads coordinator-only local reviewer overrides from `reviewer-overrides.txt`.
 * Format: one `<pr-number> replace=<handle> with=<handle>` per line; `#` comments allowed.
 * Malformed lines, unknown handles, and no-op self-replacements are ignored with warnings.
 * @param {string} [overridesFile]
 * @returns {{ overrides: Map<number, Array<{ prNumber: number, replace: string, with: string }>>, warnings: string[] }}
 */
export function readReviewerOverrides(overridesFile = DEFAULT_REVIEWER_OVERRIDES_FILE) {
  /** @type {Map<number, Array<{ prNumber: number, replace: string, with: string }>>} */
  const overrides = new Map()
  /** @type {string[]} */
  const warnings = []
  if (!existsSync(overridesFile)) return { overrides, warnings }

  const raw = readFileSync(overridesFile, 'utf8')
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    const withoutComment = /^#\d+\s+/.test(trimmed)
      ? trimmed.replace(/\s+#.*$/, '').trim()
      : trimmed.replace(/#.*$/, '').trim()
    if (!withoutComment) continue

    const match = OVERRIDE_LINE_RE.exec(withoutComment)
    if (!match) {
      warnings.push(`reviewer-overrides line ${lineNum}: malformed entry "${withoutComment}" (expected "<pr> replace=<handle> with=<handle>")`)
      continue
    }
    const prNumber = Number(match[1])
    const replaceHandle = match[2].toLowerCase()
    const withHandle = match[3].toLowerCase()
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      warnings.push(`reviewer-overrides line ${lineNum}: invalid PR number "${match[1]}"`)
      continue
    }
    if (!KNOWN_REVIEWER_HANDLES.has(replaceHandle) || !KNOWN_REVIEWER_HANDLES.has(withHandle)) {
      warnings.push(`reviewer-overrides line ${lineNum}: unknown reviewer handle in "${withoutComment}"`)
      continue
    }
    if (replaceHandle === withHandle) {
      warnings.push(`reviewer-overrides line ${lineNum}: no-op override "${withoutComment}"`)
      continue
    }
    const list = overrides.get(prNumber) ?? []
    list.push({ prNumber, replace: replaceHandle, with: withHandle })
    overrides.set(prNumber, list)
  }
  return { overrides, warnings }
}

/**
 * Applies coordinator reviewer substitution overrides to `reviewers` for `prNumber`.
 * Substitution-only: never drops a reviewer or collapses two distinct required reviewers into one.
 * @param {number} prNumber
 * @param {readonly string[]} reviewers
 * @param {ReadonlyMap<number, readonly { prNumber: number, replace: string, with: string }[]> | null | undefined} overrides
 * @returns {{ reviewers: string[], applied: Array<{ prNumber: number, replace: string, with: string }>, warnings: string[] }}
 */
export function applyReviewerOverrides(prNumber, reviewers, overrides) {
  const current = new Set(reviewers)
  /** @type {Array<{ prNumber: number, replace: string, with: string }>} */
  const applied = []
  /** @type {string[]} */
  const warnings = []
  const rules = overrides?.get(prNumber) ?? []
  for (const rule of rules) {
    if (!KNOWN_REVIEWER_HANDLES.has(rule.replace) || !KNOWN_REVIEWER_HANDLES.has(rule.with)) {
      warnings.push(`PR #${prNumber}: rejected unknown reviewer handle in override replace=${rule.replace} with=${rule.with}`)
      continue
    }
    if (rule.replace === rule.with) continue
    if (!current.has(rule.replace)) continue
    if (current.has(rule.with)) {
      warnings.push(`PR #${prNumber}: refused override replace=${rule.replace} with=${rule.with} (would drop a required reviewer; ${rule.with} is already required)`)
      continue
    }
    current.delete(rule.replace)
    current.add(rule.with)
    applied.push({ prNumber, replace: rule.replace, with: rule.with })
  }
  return { reviewers: [...current].toSorted(), applied, warnings }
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

  if (
    requestedCodexReviewer === 'dsh-codex-review2' ||
    requestedCodexReviewer === 'dsh-codex-review3' ||
    requestedCodexReviewer === 'dsh-codex-review4'
  ) {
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

const TRUSTED_SHARED_LOGINS = new Set(['windingwind'])
export const REVIEWER_HANDLES = ['dsh-codex-review2', 'dsh-codex-review3', 'dsh-codex-review4', 'dsh-claude-review']
const REVIEWER_HANDLE_SET = new Set(REVIEWER_HANDLES)
const WORD_TOKEN_RE = /[a-z0-9_-]+/gi
const REVIEWER_SUBSTRING_RE = /dsh-[a-z0-9_-]*review/i
const SIGNED_REVIEWER_LINE_RE = /^Reviewer:\s*(dsh-[a-z0-9-]+)\s+at\s+([0-9a-f]{7,40})\b/i

/**
 * Parses an authoritative line-2 signature `Reviewer: <handle> at <sha>` from a verdict body.
 * Line 2 is the second non-empty line of the body.
 * @param {string | undefined} body
 * @returns {{ reviewer: string, sha: string } | null}
 */
function parseSignedReviewerLine(body) {
  const nonEmptyLines = String(body ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const line2 = nonEmptyLines[1] ?? ''
  const match = SIGNED_REVIEWER_LINE_RE.exec(line2)
  if (!match || !match[1] || !match[2]) return null
  return { reviewer: match[1].toLowerCase(), sha: match[2].toLowerCase() }
}

/**
 * Assigns a review or verdict-comment entry to at most ONE explicit reviewer handle.
 * When line 2 matches `Reviewer: <handle> at <sha>` on a trusted shared account, that
 * signature is authoritative. Otherwise requires exact normalized login membership for
 * known reviewer accounts, or a complete handle token on a trusted shared account.
 * @param {{ author?: { login?: string }, body?: string, source?: 'review' | 'comment' }} entry
 * @param {readonly string[]} applicableReviewers
 * @returns {{ reviewer: string, explicit: boolean } | null}
 */
function attributeReviewer(entry, applicableReviewers) {
  const login = String(entry.author?.login ?? '').toLowerCase()
  const body = String(entry.body ?? '')

  if (REVIEWER_HANDLE_SET.has(login)) {
    return { reviewer: login, explicit: true }
  }

  if (!TRUSTED_SHARED_LOGINS.has(login)) {
    return null
  }

  const signed = parseSignedReviewerLine(body)
  if (signed) {
    return REVIEWER_HANDLE_SET.has(signed.reviewer) ? { reviewer: signed.reviewer, explicit: true } : null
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

  // Genuinely unnamed verdict on the trusted shared account is only attributable on a single-reviewer PR.
  if (applicableReviewers.length === 1 && applicableReviewers[0]) {
    return { reviewer: applicableReviewers[0], explicit: false }
  }
  return null
}

/** @param {{ author?: { login?: string } }} entry @returns {boolean} */
function isTrustedAuthor(entry) {
  const login = String(entry.author?.login ?? '').toLowerCase()
  return TRUSTED_SHARED_LOGINS.has(login) || REVIEWER_HANDLE_SET.has(login)
}

/**
 * Walks backwards from `headSha` across conflict-free merges of `baseRef`
 * (`git show --format= --remerge-diff <merge>` prints nothing, per owner decision D303),
 * returning all commit SHAs whose reviewer verdicts carry over to `headSha`.
 * Fails closed to `[headSha]` on any git error or non-empty remerge diff.
 * @param {string} headSha
 * @param {string} baseRef
 * @param {{
 *   getParents: (sha: string) => string[],
 *   isAncestor: (ancestor: string, descendant: string) => boolean,
 *   getRemergeDiff: (sha: string) => string,
 * }} gitOps
 * @returns {string[]}
 */
export function collectAcceptedHeads(headSha, baseRef, gitOps) {
  if (!headSha) return []
  const accepted = new Set([headSha])
  let current = headSha
  for (let depth = 0; depth < 20; depth += 1) {
    let parents
    try {
      parents = gitOps.getParents(current)
    } catch {
      break
    }
    if (!Array.isArray(parents) || parents.length !== 2) break
    const [firstParent, secondParent] = parents
    if (!firstParent || !secondParent || accepted.has(firstParent)) break
    let isBaseMerge = false
    let remergeDiff = 'non-empty'
    try {
      isBaseMerge = gitOps.isAncestor(secondParent, baseRef)
      if (isBaseMerge) {
        remergeDiff = gitOps.getRemergeDiff(current)
      }
    } catch {
      break
    }
    if (!isBaseMerge || remergeDiff.trim() !== '') break
    accepted.add(firstParent)
    current = firstParent
  }
  return [...accepted]
}

/**
 * Returns true if a GitHub PR review applies to any accepted head commit
 * (current head or first-parent across conflict-free `integration/m2` merges).
 * When line 2 matches `Reviewer: <handle> at <sha>`, that SHA is authoritative (other hex tokens ignored).
 * Otherwise requires a non-empty `review.commit.oid` in `acceptedHeads` (no timestamp fallback).
 * @param {{ commit?: { oid?: string } | null, body?: string }} review
 * @param {ReadonlySet<string>} acceptedHeads
 * @returns {boolean}
 */
function reviewCoversAcceptedHead(review, acceptedHeads) {
  const acceptedLower = [...acceptedHeads].map((s) => s.toLowerCase()).filter((s) => s.length >= 7)
  if (acceptedLower.length === 0) return false
  const signed = parseSignedReviewerLine(review.body)
  if (signed) {
    return acceptedLower.some((sha) => sha.startsWith(signed.sha))
  }
  const reviewOid = typeof review.commit?.oid === 'string' ? review.commit.oid.trim() : ''
  return reviewOid.length > 0 && acceptedHeads.has(reviewOid)
}

/**
 * Returns true if a PR verdict comment unambiguously references an accepted head SHA.
 * When line 2 matches `Reviewer: <handle> at <sha>`, that SHA is authoritative and other
 * hex-looking tokens in the body (e.g. GitHub review URLs) are ignored.
 * Otherwise requires explicit 7-40 char hex SHA matching `acceptedHeads` with no conflicting SHA.
 * @param {{ body?: string }} comment
 * @param {ReadonlySet<string>} acceptedHeads
 * @returns {boolean}
 */
function commentCoversAcceptedHead(comment, acceptedHeads) {
  const body = String(comment.body ?? '')
  const acceptedLower = [...acceptedHeads].map((s) => s.toLowerCase()).filter((s) => s.length >= 7)
  if (acceptedLower.length === 0) return false
  const signed = parseSignedReviewerLine(body)
  if (signed) {
    return acceptedLower.some((sha) => sha.startsWith(signed.sha))
  }
  const hexTokens = []
  for (const match of body.matchAll(HEX_SHA_RE)) {
    if (match[1]) hexTokens.push(match[1].toLowerCase())
  }
  if (hexTokens.length === 0) return false
  const matchesAccepted = (tok) => acceptedLower.some((sha) => sha.startsWith(tok))
  const hasMatch = hexTokens.some(matchesAccepted)
  const hasConflict = hexTokens.some((tok) => !matchesAccepted(tok))
  return hasMatch && !hasConflict
}

/**
 * Checks whether the complete set of cloud CI jobs (`checks`, all 5 `gates (...)` matrix jobs,
 * `api-diff`, `secret-scan`) are green on the PR head. `host` does NOT gate review (#73); a
 * SKIPPED `install` job (scheduled only for integration/main pushes and PRs into main) is ignored.
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]} checks
 * @returns {boolean}
 */
export function areCloudChecksGreen(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return false
  const succeeded = new Set()
  for (const check of checks) {
    const name = String(check.name || check.context || '')
    if (name === 'host' || name === 'main-via-pr' || name === 'host-scope') continue
    const outcome = String(check.conclusion || check.status || '').toUpperCase()
    // A SKIPPED non-required job (e.g. `install`, only scheduled for main; `ci` from retarget-to-main)
    // does not gate review. Red or pending still blocks; a SKIPPED required check never counts.
    if (outcome === 'SKIPPED' && !REQUIRED_CHECK_NAMES.has(name)) continue
    if (outcome !== 'SUCCESS') return false
    succeeded.add(name)
  }
  return hasCompleteCheckSet(succeeded)
}

/**
 * Checks whether all CI checks on the PR head are green and the complete cloud check set
 * plus `host` are satisfied. Per #73, a PR-level `host` check that was `SKIPPED` counts as
 * satisfied; a red or pending `host` check does NOT.
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]} checks
 * @returns {boolean}
 */
export function areChecksGreen(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return false
  const satisfied = new Set()
  for (const check of checks) {
    const outcome = String(check.conclusion || check.status || '').toUpperCase()
    const name = String(check.name || check.context || '')
    if (outcome === 'SUCCESS') {
      satisfied.add(name)
      continue
    }
    if (outcome === 'SKIPPED' && (name === 'host' || !REQUIRED_CHECK_NAMES.has(name))) {
      satisfied.add(name)
      continue
    }
    return false
  }
  return hasCompleteCheckSet(satisfied, ['host'])
}

/**
 * Short list of checks that keep `areCloudChecksGreen` false, for alarm messages.
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null }[]} checks
 * @returns {string}
 */
export function describeNonGreenChecks(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return 'no checks reported'
  const bad = []
  for (const check of checks) {
    const name = String(check.name || check.context || '')
    if (name === 'host' || name === 'main-via-pr' || name === 'host-scope') continue
    const outcome = String(check.conclusion || check.status || '').toUpperCase()
    if (outcome === 'SUCCESS' || (outcome === 'SKIPPED' && !REQUIRED_CHECK_NAMES.has(name))) continue
    bad.push(`${name}=${outcome || 'PENDING'}`)
  }
  return bad.length > 0 ? bad.join(', ') : 'required check set incomplete'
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
 *   coordinatorSession?: string | null,
 *   ciHeld?: boolean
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
  opts = {},
) {
  const skipIdleCheck = opts.skipIdleCheck === true
  const activeBases = Array.isArray(opts.activeBases) && opts.activeBases.length > 0 ? opts.activeBases : [baseBranch]
  const lastSentAt = state.lastSentAt ?? {}
  const baseCiHoldByBranch = { ...state.baseCiHoldByBranch }
  const alertedBaseFailKeys = { ...state.alertedBaseFailKeys }
  const lastSeenBaseShaByBranch = { ...state.lastSeenBaseShaByBranch }
  const baseAdvancedAtByBranch = { ...state.baseAdvancedAtByBranch }
  const prevMergeReadySinceByPr = state.mergeReadySinceByPr ?? {}
  const nextMergeReadySinceByPr = {}
  const coordinatorSession = snapshot.coordinatorSession ?? null
  const ciHeld = snapshot.ciHeld === true
  let anyMergeReady = false
  const sessionByTitle = new Map(snapshot.sessions.map((s) => [s.title, s]))
  /** @type {{ title: string, status: string }[] | null} null = reviewer status unknown */
  const reviewerSessions = Array.isArray(snapshot.reviewerSessions) ? snapshot.reviewerSessions : null
  const lanesWithOpenPr = new Set()
  const rawActions = []

  // (B) Per-branch base push CI hold: set on failure, persists across in_progress/unavailable,
  // cleared ONLY on explicit SUCCESS. Coordinator alert is deduped permanently once per full SHA.
  // Also track integration/m2 SHA advances to remind L10 to refresh the M2 audit matrix.
  const baseCi = snapshot.basePushCi ?? null
  const baseCiOutcome = String(baseCi?.conclusion ?? '').toUpperCase()
  // While CI is held, red base CI reflects the outage, not the code: no hold, no alert.
  const baseCiRed = !ciHeld && Boolean(baseCi && RED_CHECK_OUTCOMES.has(baseCiOutcome))
  if (baseCi && baseCi.headSha) {
    const seen = baseAdvancedAtByBranch[baseBranch]
    if (!seen || seen.sha !== baseCi.headSha) baseAdvancedAtByBranch[baseBranch] = { sha: baseCi.headSha, at: nowMs }
    const prevBaseSha = lastSeenBaseShaByBranch[baseBranch]
    if (!prevBaseSha) {
      // Seed initial baseline without emitting a reminder.
      lastSeenBaseShaByBranch[baseBranch] = baseCi.headSha
    } else if (prevBaseSha !== baseCi.headSha && baseBranch === M2_BASE) {
      // Emit M2 audit-matrix reminder; caller advances lastSeenBaseShaByBranch ONLY on successful delivery (or already delivered).
      rawActions.push({
        action: 'ping-lane-audit-refresh',
        key: `audit-refresh:${baseBranch}:${baseCi.headSha}`,
        onceForever: true,
        advanceBaseSha: baseCi.headSha,
        baseBranch,
        target: 'dsh-gem-10',
        message: `Reminder: ${baseBranch} advanced to ${baseCi.headSha.slice(0, 7)}. Run tools/audit-matrix (CONDUCTABLE_AUDIT_MATRIX) to refresh the audit matrix.`,
        reason: `${baseBranch} advanced from ${prevBaseSha.slice(0, 7)} to ${baseCi.headSha.slice(0, 7)}`,
      })
    } else if (prevBaseSha !== baseCi.headSha) {
      lastSeenBaseShaByBranch[baseBranch] = baseCi.headSha
    }
  }
  if (baseCiRed && baseCi && baseCi.headSha) {
    baseCiHoldByBranch[baseBranch] = baseCi.headSha
    const fullBaseSha = baseCi.headSha
    const shortBaseSha = fullBaseSha.slice(0, 7)
    if (coordinatorSession) rawActions.push({
      action: 'ping-coordinator',
      key: `base-ci-failed:${baseBranch}:${fullBaseSha}`,
      onceForever: true,
      target: coordinatorSession,
      message: `Alert: latest push CI on ${baseBranch} (${shortBaseSha}) failed (${baseCiOutcome}). Holding lane self-merges until ${baseBranch} is green.`,
      reason: `latest push CI on ${baseBranch} (${shortBaseSha}) concluded ${baseCiOutcome}`,
    })
  } else if (baseCiOutcome === 'SUCCESS') {
    delete baseCiHoldByBranch[baseBranch]
  }
  if (!ciHeld && coordinatorSession && baseCi && baseBranch.startsWith('integration/')) {
    const skippedBySha = new Map()
    if (Array.isArray(baseCi.hostSkippedRuns)) {
      for (const entry of baseCi.hostSkippedRuns) {
        if (entry && typeof entry.headSha === 'string' && entry.headSha && entry.hostSkippedReason) {
          if (!skippedBySha.has(entry.headSha)) skippedBySha.set(entry.headSha, String(entry.hostSkippedReason))
        }
      }
    }
    if (baseCi.headSha && baseCi.hostSkippedReason && !skippedBySha.has(baseCi.headSha)) {
      skippedBySha.set(baseCi.headSha, String(baseCi.hostSkippedReason))
    }
    for (const [fullBaseSha, reason] of skippedBySha.entries()) {
      const shortBaseSha = fullBaseSha.slice(0, 7)
      rawActions.push({
        action: 'ping-coordinator',
        key: `base-host-skipped:${baseBranch}:${fullBaseSha}`,
        onceForever: true,
        target: coordinatorSession,
        message: `Notice: host was skipped (NOT_VERIFIED) on ${baseBranch} (${shortBaseSha}): ${reason}.`,
        reason: `host skipped on ${baseBranch} (${shortBaseSha}): ${reason}`,
      })
    }
  }
  const activeHoldSha = baseCiHoldByBranch[baseBranch] ?? null

  for (const pr of snapshot.prs) {
    const shortHead = pr.headRefOid.slice(0, 7)
    const laneTitle = mapBranchToLaneSession(pr.headRefName)
    if (laneTitle) lanesWithOpenPr.add(laneTitle)
    const laneSession = laneTitle ? sessionByTitle.get(laneTitle) : undefined
    const laneIdle = laneSession?.status === 'waiting'
    const baseReviewers = selectApplicableReviewers(pr.files, pr.requestedCodexReviewer ?? null)
    const overrideRes = opts.reviewerOverrides
      ? applyReviewerOverrides(pr.number, baseReviewers, opts.reviewerOverrides)
      : { reviewers: baseReviewers, applied: [], warnings: [] }
    const reviewers = overrideRes.reviewers
    for (const ov of overrideRes.applied) {
      rawActions.push({
        action: 'reviewer-override',
        prNumber: pr.number,
        baseBranch,
        key: `reviewer-override:${baseBranch}:pr#${pr.number}:${ov.replace}->${ov.with}`,
        target: 'pr-loop',
        message: `PR #${pr.number}: replace=${ov.replace} with=${ov.with}`,
        reason: `applied coordinator reviewer override on PR #${pr.number} (${ov.replace} -> ${ov.with})`,
        override: ov,
      })
    }

    const acceptedHeads = new Set(
      [pr.headRefOid, ...(Array.isArray(pr.acceptedHeads) ? pr.acceptedHeads : [])].filter(
        (s) => typeof s === 'string' && s.length > 0,
      ),
    )

    // Combine current-head (or conflict-free sync-merge carried-over) PR reviews and VERDICT comments
    const currentHeadVerdicts = [
      ...pr.reviews
        .filter((r) => classifyReviewVerdict(r) !== 'comment' && reviewCoversAcceptedHead(r, acceptedHeads))
        .map((r) => ({
          source: /** @type {'review'} */ ('review'),
          author: r.author,
          body: r.body,
          verdict: classifyReviewVerdict(r),
          submittedAt: r.submittedAt,
        })),
      ...(pr.comments ?? [])
        .filter((c) => classifyCommentVerdict(c) !== 'comment' && commentCoversAcceptedHead(c, acceptedHeads))
        .map((c) => ({
          source: /** @type {'comment'} */ ('comment'),
          author: c.author,
          body: c.body,
          verdict: classifyCommentVerdict(c),
          submittedAt: c.createdAt,
        })),
    ]

    // Assign each current-head verdict to at most ONE explicit reviewer
    const replacedReviewers = new Set(
      overrideRes.applied.map((o) => o.replace).filter((r) => !reviewers.includes(r)),
    )
    const byReviewer = new Map()
    const byReplacedReviewer = new Map()
    const unattributedVerdicts = []
    for (const v of currentHeadVerdicts) {
      const attribution = attributeReviewer(v, reviewers)
      if (attribution && reviewers.includes(attribution.reviewer)) {
        const list = byReviewer.get(attribution.reviewer) ?? []
        list.push({ ...v, explicit: attribution.explicit })
        byReviewer.set(attribution.reviewer, list)
      } else if (attribution && replacedReviewers.has(attribution.reviewer)) {
        const list = byReplacedReviewer.get(attribution.reviewer) ?? []
        list.push({ ...v, explicit: attribution.explicit })
        byReplacedReviewer.set(attribution.reviewer, list)
      } else {
        unattributedVerdicts.push(v)
      }
    }

    // (a) Current head awaiting review from any applicable reviewer -> ping reviewer
    //     once cloud checks (checks, gates, api-diff, secret-scan) are green (host does not gate review).
    const cloudChecksGreen = areCloudChecksGreen(pr.checks)
    let allReviewersApprovedCurrentHead = reviewers.length > 0
    let latestFindingsAt = 0
    const latestApprovedByReviewer = new Map()
    /** @type {string[]} required reviewers with no verdict on the current (or carried-over) head */
    const missingReviewers = []

    for (const reviewer of reviewers) {
      const matching = (byReviewer.get(reviewer) ?? []).toSorted(
        (a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt),
      )
      const latest = matching.at(-1)

      if (!latest) {
        allReviewersApprovedCurrentHead = false
        if (cloudChecksGreen || ciHeld) {
          const prefix = reviewer.startsWith('dsh-codex-') ? 'New task, ignore earlier task context. ' : ''
          const heldNote = ciHeld && !cloudChecksGreen ? ' Cloud CI is held: review by reading plus local runs.' : ''
          rawActions.push({
            action: 'ping-reviewer',
            key: `review:pr#${pr.number}:${reviewer}:${shortHead}`,
            target: reviewer,
            message: `${prefix}Reminder: PR #${pr.number} (head ${shortHead}, branch ${pr.headRefName} -> ${baseBranch}) has commits awaiting review.${heldNote}`,
            reason: `PR #${pr.number} head ${shortHead} awaiting review by ${reviewer}${heldNote ? ' (CI held)' : ''}`,
          })
        }
        missingReviewers.push(reviewer)
      } else if (latest.verdict === 'request-changes') {
        allReviewersApprovedCurrentHead = false
        const ms = Date.parse(latest.submittedAt)
        if (Number.isFinite(ms) && ms > latestFindingsAt) latestFindingsAt = ms
      } else if (latest.verdict !== 'approve') {
        allReviewersApprovedCurrentHead = false
      } else {
        latestApprovedByReviewer.set(reviewer, latest)
      }
    }

    // Review-wait alarm (one per PR head): required verdicts missing for >= STALL_REVIEW_WAIT_MS while a
    // reviewer session is idle. Independent of the CI gate above; skipped only when a check is red
    // (the lane owns that) or no reviewer is idle (then the queue, not the loop, is the bottleneck).
    if (coordinatorSession && missingReviewers.length > 0 && !hasRedNonHostChecks(pr.checks)) {
      const headAt = Date.parse(pr.lastCommitAt ?? '')
      const idleReviewers = reviewerSessions
        ? reviewerSessions.filter((s) => s.status === 'waiting').map((s) => s.title).toSorted()
        : null
      if (Number.isFinite(headAt) && nowMs - headAt >= STALL_REVIEW_WAIT_MS && (idleReviewers === null || idleReviewers.length > 0)) {
        const waitedMin = Math.floor((nowMs - headAt) / 60000)
        const gateNote = cloudChecksGreen || ciHeld
          ? 'reviewer ping sent'
          : `reviewer ping NOT sent, cloud checks not green: ${describeNonGreenChecks(pr.checks)}`
        const idleNote = idleReviewers ? ` Idle reviewers: ${idleReviewers.join(', ')}.` : ''
        const suggestions = []
        if (idleReviewers) {
          const idleCodex = idleReviewers.filter((r) => r.startsWith('dsh-codex-review') && !reviewers.includes(r))
          for (const missing of missingReviewers) {
            if (missing.startsWith('dsh-codex-review') && !idleReviewers.includes(missing) && idleCodex.length > 0) {
              suggestions.push(`${pr.number} replace=${missing} with=${idleCodex[0]}`)
            }
          }
        }
        const suggestNote = suggestions.length > 0
          ? ` To rebalance, add to reviewer-overrides.txt: ${suggestions.join('; ')}.`
          : ''
        rawActions.push({
          action: 'ping-coordinator',
          key: `stall-review:pr#${pr.number}:${shortHead}`,
          target: coordinatorSession,
          message: `Stall: PR #${pr.number} head ${shortHead} (-> ${baseBranch}) has waited ${waitedMin} min without a verdict from ${missingReviewers.join(', ')} (${gateNote}).${idleNote}${suggestNote}`,
          reason: `PR #${pr.number} head ${shortHead} unreviewed by ${missingReviewers.join(', ')} for >= ${STALL_REVIEW_WAIT_MS / 60000} min`,
        })
      }
    }

    // A replaced reviewer's latest current-head verdict still blocks if it is REQUEST-CHANGES
    // (matches merge-pr: only a newer current-head APPROVE from that same replaced reviewer clears it;
    // the replacement reviewer's APPROVE does not).
    for (const replaced of replacedReviewers) {
      const matching = (byReplacedReviewer.get(replaced) ?? []).toSorted(
        (a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt),
      )
      const latest = matching.at(-1)
      if (latest?.verdict === 'request-changes') {
        allReviewersApprovedCurrentHead = false
        const ms = Date.parse(latest.submittedAt)
        if (Number.isFinite(ms) && ms > latestFindingsAt) latestFindingsAt = ms
      }
    }

    // Retain ANY unresolved unattributed REQUEST-CHANGES from a trusted author on the current head.
    // An unnamed APPROVE never clears it; only explicit newer APPROVEs from every required reviewer do.
    const unattributedRequests = unattributedVerdicts
      .filter((v) => v.verdict === 'request-changes' && isTrustedAuthor(v))
      .toSorted((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    const latestUnattributedReq = unattributedRequests.at(-1)
    if (latestUnattributedReq) {
      const reqMs = Date.parse(latestUnattributedReq.submittedAt)
      const allExplicitlyCleared =
        allReviewersApprovedCurrentHead &&
        reviewers.length > 0 &&
        reviewers.every((reviewer) => {
          const latest = latestApprovedByReviewer.get(reviewer)
          return Boolean(latest?.explicit) && Date.parse(latest.submittedAt) > reqMs
        })
      if (!allExplicitlyCleared) {
        allReviewersApprovedCurrentHead = false
        if (Number.isFinite(reqMs) && reqMs > latestFindingsAt) latestFindingsAt = reqMs
      }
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
    if (!ciHeld && laneTitle && laneIdle && hasRedNonHostChecks(pr.checks)) {
      rawActions.push({
        action: 'ping-lane-continue',
        key: `continue:pr#${pr.number}:${laneTitle}:${shortHead}`,
        target: laneTitle,
        message: CONTINUE_MESSAGE,
        reason: `PR #${pr.number} has red non-host checks and ${laneTitle} is waiting`,
      })
    }

    // Stall alarm: green + approved + MERGEABLE on the current head but still open after STALL_PR_MS
    // (needs CI, so it is inactive while CI is held). Measures from the later of approval, last commit
    // (for carried approvals), and final check completion (or persisted first-ready observation), and
    // resets whenever eligibility is lost.
    const isMergeReady =
      !ciHeld &&
      allReviewersApprovedCurrentHead &&
      latestFindingsAt === 0 &&
      areChecksGreen(pr.checks) &&
      pr.mergeable === 'MERGEABLE'

    const readyKey = `${baseBranch}:${pr.number}:${pr.headRefOid}`
    if (isMergeReady) {
      anyMergeReady = true
      const approvedAt = Math.max(...[...latestApprovedByReviewer.values()].map((v) => Date.parse(v.submittedAt)))
      const lastCommitAtMs = Date.parse(pr.lastCommitAt ?? '')
      const checkCompletedTimes = (pr.checks ?? [])
        .map((c) => Date.parse(String(c.completedAt ?? '')))
        .filter(Number.isFinite)
      const checksCompletedAt = checkCompletedTimes.length > 0 ? Math.max(...checkCompletedTimes) : Number.NaN
      const candidates = [approvedAt, lastCommitAtMs, checksCompletedAt].filter(Number.isFinite)
      const computedReadyAt = candidates.length > 0 ? Math.max(...candidates) : nowMs
      const hasPrev = Object.hasOwn(prevMergeReadySinceByPr, readyKey)
      const persistedSince = hasPrev ? prevMergeReadySinceByPr[readyKey] : undefined
      // If previously observed ineligible on this head (persistedSince === null), start at nowMs on re-entry;
      // if continuously eligible, preserve persistedSince; if unseen, infer from computedReadyAt.
      const readySince =
        persistedSince === null
          ? nowMs
          : typeof persistedSince === 'number' && Number.isFinite(persistedSince)
            ? Math.max(persistedSince, computedReadyAt)
            : computedReadyAt
      nextMergeReadySinceByPr[readyKey] = readySince

      if (coordinatorSession && Number.isFinite(readySince) && nowMs - readySince >= STALL_PR_MS) {
        rawActions.push({
          action: 'ping-coordinator',
          key: `stall-merge:pr#${pr.number}:${shortHead}`,
          target: coordinatorSession,
          message: `Stall: PR #${pr.number} head ${shortHead} is green and approved but unmerged for ${Math.floor((nowMs - readySince) / 60000)} min.`,
          reason: `PR #${pr.number} green+approved unmerged >= ${STALL_PR_MS / 60000} min`,
        })
      }
    } else if (!ciHeld) {
      // Explicit ineligible marker for this open head so re-entry starts at nowMs instead of backdating
      nextMergeReadySinceByPr[readyKey] = null
    }

    // (c) Green + clean + known lane branch (L1–L10) + authorized base + no coordinator-only files ->
    // auto-enqueue for merge train (even while the lane is busy), and ping idle lane with `enqueue <N>`
    // instead of `gh pr merge` (or hold if baseBranch push CI is red).
    // Non-lane branches, unknown lane numbers, and coordinator-only paths are excluded and wait for coordinator.
    // While CI is held, merges/enqueues are held too (owner decision).
    const laneNumMatch = LANE_BRANCH_RE.exec(pr.headRefName)
    const isKnownLane = Boolean(laneNumMatch && KNOWN_LANE_NUMBERS.has(Number(laneNumMatch[1])))
    if (
      !ciHeld &&
      isAuthorizedBase(baseBranch) &&
      laneTitle &&
      isKnownLane &&
      allReviewersApprovedCurrentHead &&
      latestFindingsAt === 0 &&
      areChecksGreen(pr.checks) &&
      pr.mergeable === 'MERGEABLE' &&
      !touchesCoordinatorOnlyPaths(pr.files)
    ) {
      if (activeHoldSha) {
        if (laneTitle && laneIdle) {
          const shortBaseSha = activeHoldSha.slice(0, 7)
          rawActions.push({
            action: 'ping-lane-continue',
            key: `hold-merge:pr#${pr.number}:${laneTitle}:${shortBaseSha}`,
            target: laneTitle,
            message: `Hold merge-train enqueue on PR #${pr.number}: ${baseBranch} push CI is held after failure at ${shortBaseSha}. Wait until ${baseBranch} is explicitly green.`,
            reason: `holding enqueue on PR #${pr.number} because ${baseBranch} hold is active (${shortBaseSha})`,
          })
        }
      } else {
        rawActions.push({
          action: 'enqueue-pr',
          prNumber: pr.number,
          baseBranch,
          key: `enqueue:${baseBranch}:pr#${pr.number}:${shortHead}`,
          target: 'merge-train',
          message: `enqueue ${pr.number} --base ${baseBranch}`,
          reason: `PR #${pr.number} (${baseBranch}) is green and approved; auto-enqueue for merge train`,
        })
        if (laneTitle && laneIdle) {
          const baseFlag = baseBranch === M2_BASE ? '' : ` --base ${baseBranch}`
          rawActions.push({
            action: 'ping-lane-merge',
            key: `merge:${baseBranch}:pr#${pr.number}:${laneTitle}:${shortHead}`,
            target: laneTitle,
            message: `Reminder: PR #${pr.number} (head ${shortHead}) is green and approved. Enqueue it for the merge train with: node tools/merge-pr/cli.mjs enqueue ${pr.number}${baseFlag}`,
            reason: `PR #${pr.number} is green, approved, clean, and ${laneTitle} is waiting`,
          })
        }
      }
    }
  }

  // (d) & (3b) Idle lanes with no open PR or ending with 'NEED: next brief'
  const laneSessions = snapshot.sessions
    .filter((s) => LANE_TITLE_RE.test(s.title) && s.status === 'waiting')
    .toSorted((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))

  // Stall alarm: mergeable work exists but the base has not advanced for STALL_BASE_MS.
  const baseSeen = baseAdvancedAtByBranch[baseBranch]
  if (coordinatorSession && anyMergeReady && baseSeen && nowMs - baseSeen.at >= STALL_BASE_MS) {
    rawActions.push({
      action: 'ping-coordinator',
      key: `stall-base:${baseBranch}:${baseSeen.sha}`,
      target: coordinatorSession,
      message: `Stall: ${baseBranch} has not advanced for ${Math.floor((nowMs - baseSeen.at) / 60000)} min (at ${baseSeen.sha.slice(0, 7)}) while PRs are green and approved.`,
      reason: `${baseBranch} idle >= ${STALL_BASE_MS / 60000} min with merge-ready PRs`,
    })
  }

  if (!skipIdleCheck) {
    const baseListText = activeBases.join(' or ')
    for (const lane of coordinatorSession ? laneSessions : []) {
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
          target: coordinatorSession,
          message: `Reminder: ${lane.title} is idle (${needsBrief ? 'last output ends with NEED: next brief' : `no open PR to ${baseListText}`}).`,
          reason: `${lane.title} waiting (${cause})`,
        })
      }
    }
  }

  const decisions = rawActions.map((item) => {
    const deduped = item.onceForever
      ? typeof alertedBaseFailKeys[item.key] === 'number' || typeof lastSentAt[item.key] === 'number'
      : typeof lastSentAt[item.key] === 'number' && nowMs - lastSentAt[item.key] < cooldownMs
    return { ...item, deduped }
  })

  return {
    decisions,
    lanesWithOpenPr: [...lanesWithOpenPr],
    nextBaseCiHoldByBranch: baseCiHoldByBranch,
    nextLastSeenBaseShaByBranch: lastSeenBaseShaByBranch,
    nextBaseAdvancedAtByBranch: baseAdvancedAtByBranch,
    nextMergeReadySinceByPr,
  }
}

/**
 * Resolves conflict-free sync-merge carry-over SHAs for open PRs using a local bare git cache
 * (stored under `DEFAULT_STATE_DIR/repo.git` off external volumes for macOS launchd compatibility).
 * Fails closed to `[pr.headRefOid]` on any git/network error.
 * @param {{ repo: string, baseBranch: string, prs: readonly { number: number, headRefOid: string }[], gitDir?: string }} opts
 * @returns {Map<number, string[]>}
 */
function resolveAcceptedHeadsLive({ repo, baseBranch, prs, gitDir = DEFAULT_GIT_CACHE_DIR }) {
  const result = new Map()
  if (prs.length === 0) return result
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  try {
    if (!existsSync(gitDir)) {
      mkdirSync(dirname(gitDir), { recursive: true })
      execFileSync('gh', ['repo', 'clone', repo, gitDir, '--', '--bare'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
        env: gitEnv,
      })
    }
    const baseRef = `refs/remotes/origin/${baseBranch}`
    const refspecs = [
      `+${baseBranch}:${baseRef}`,
      ...prs.map((pr) => `+refs/pull/${pr.number}/head:refs/remotes/origin/pr-${pr.number}`),
    ]
    execFileSync('git', ['--git-dir', gitDir, 'fetch', '--quiet', 'origin', ...refspecs], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: EXEC_TIMEOUT_MS,
      env: gitEnv,
    })
    const gitOps = {
      getParents(sha) {
        const out = execFileSync('git', ['--git-dir', gitDir, 'rev-list', '--parents', '-n', '1', sha], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: EXEC_TIMEOUT_MS,
          env: gitEnv,
        }).trim()
        return out.split(/\s+/).slice(1)
      },
      isAncestor(ancestor, descendant) {
        try {
          execFileSync('git', ['--git-dir', gitDir, 'merge-base', '--is-ancestor', ancestor, descendant], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: EXEC_TIMEOUT_MS,
            env: gitEnv,
          })
          return true
        } catch {
          return false
        }
      },
      getRemergeDiff(sha) {
        return execFileSync('git', ['--git-dir', gitDir, 'show', '--format=', '--remerge-diff', sha], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: EXEC_TIMEOUT_MS,
          env: gitEnv,
        })
      },
    }
    for (const pr of prs) {
      result.set(pr.number, collectAcceptedHeads(pr.headRefOid, baseRef, gitOps))
    }
  } catch {
    // Fail closed: callers fall back to [pr.headRefOid]
  }
  return result
}

/**
 * Fetches live open PRs targeting `baseBranch` via `gh` (including PR reviews, comments,
 * and conflict-free sync-merge `acceptedHeads`).
 * @param {{ repo: string, baseBranch: string, gitDir?: string }} opts
 */
export function fetchLivePrs({ repo, baseBranch, gitDir = DEFAULT_GIT_CACHE_DIR }) {
  const listRaw = execFileSync(
    'gh',
    ['pr', 'list', '--repo', repo, '--base', baseBranch, '--state', 'open', '--limit', '50', '--json', 'number'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
  )
  const prNumbers = JSON.parse(listRaw)
    .map((p) => Number(p.number))
    .filter((n) => Number.isInteger(n) && n > 0)

  const prs = prNumbers.map((num) => {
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

  const acceptedByPr = resolveAcceptedHeadsLive({ repo, baseBranch, prs, gitDir })
  return prs.map((pr) => ({
    ...pr,
    acceptedHeads: acceptedByPr.get(pr.number) ?? [pr.headRefOid],
  }))
}

/**
 * Fetches the latest push workflow run on `baseBranch` via `gh`.
 * @param {{ repo: string, baseBranch: string }} opts
 * @returns {{ headSha: string, status: string, conclusion: string | null } | null}
 */
/**
 * Fetches recent push workflow runs on `baseBranch`:
 * - Uses `runs[0]` as the latest push run for base CI hold & base-advance detection.
 * - On `integration/**` branches:
 *   - If a burst of pushes exceeds the initial 15-run window since `lastSeenRunId`, escalates
 *     to `--limit 100` to reach back to `lastSeenRunId`.
 *   - Persists unresolved/unfinished run IDs (`nextPendingRuns`) and polls every previously
 *     persisted pending run via `gh run view <id>` even after it falls outside the recent list.
 *   - Inspects completed `SUCCESS` runs' `host` check-run annotations via `--paginate --slurp`,
 *     retrying missing job IDs or transient API failures on the next cycle.
 * @param {{
 *   repo: string,
 *   baseBranch: string,
 *   checkedShas?: ReadonlySet<string>,
 *   pendingRuns?: readonly { databaseId: number, headSha: string }[],
 *   lastSeenRunId?: number,
 * }} opts
 */
export function fetchLatestBasePushCi({
  repo,
  baseBranch,
  checkedShas = new Set(),
  pendingRuns = [],
  lastSeenRunId = 0,
}) {
  try {
    const listRuns = (limit) => {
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
          String(limit),
          '--json',
          'databaseId,headSha,status,conclusion',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parsed : []
    }

    let runs = listRuns(15)
    if (
      baseBranch.startsWith('integration/') &&
      lastSeenRunId > 0 &&
      runs.length >= 15 &&
      runs.every((r) => Number(r?.databaseId ?? 0) > lastSeenRunId)
    ) {
      runs = listRuns(100)
    }
    if (runs.length === 0) return null
    const latest = runs[0]
    if (!latest || typeof latest.headSha !== 'string') return null

    const hostSkippedRuns = []
    const cleanCheckedShas = []
    /** @type {{ databaseId: number, headSha: string }[]} */
    const nextPendingRuns = []
    let latestHostSkippedReason = null
    let highestRunId = Number(lastSeenRunId) || 0

    for (const run of runs) {
      const id = Number(run?.databaseId ?? 0)
      if (Number.isInteger(id) && id > highestRunId) highestRunId = id
    }

    if (baseBranch.startsWith('integration/')) {
      const seenShas = new Set()
      const inspectCompletedSuccessRun = (databaseId, sha, jobsOverride = null) => {
        try {
          let jobs = jobsOverride
          if (!jobs) {
            const jobsRaw = execFileSync(
              'gh',
              ['run', 'view', String(databaseId), '--repo', repo, '--json', 'jobs'],
              { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
            )
            jobs = JSON.parse(jobsRaw)?.jobs ?? []
          }
          const hostJob = Array.isArray(jobs) ? jobs.find((j) => String(j.name ?? '') === 'host') : null
          const hostJobId = Number(hostJob?.databaseId ?? 0)
          if (!Number.isInteger(hostJobId) || hostJobId <= 0) {
            nextPendingRuns.push({ databaseId, headSha: sha })
            return
          }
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
          const annotations = Array.isArray(parsed) ? parsed.flat(Infinity) : []
          const found = annotations.find((a) => String(a?.title ?? '').trim().toLowerCase() === 'host skipped')
          if (found) {
            const reason = String(found.message ?? '').trim() || 'host skipped (no reason provided)'
            hostSkippedRuns.push({ headSha: sha, hostSkippedReason: reason })
            if (sha === latest.headSha) latestHostSkippedReason = reason
            // Keep pending until coordinator alert succeeds (checkedShas includes alertedBaseFailKeys next cycle)
            nextPendingRuns.push({ databaseId, headSha: sha })
          } else {
            cleanCheckedShas.push(sha)
          }
        } catch {
          // Transient API/read failure: keep pending so next cycle retries.
          nextPendingRuns.push({ databaseId, headSha: sha })
        }
      }

      for (const run of runs) {
        const sha = typeof run?.headSha === 'string' ? run.headSha : ''
        const databaseId = Number(run?.databaseId ?? 0)
        if (!sha || !Number.isInteger(databaseId) || databaseId <= 0 || seenShas.has(sha)) continue
        seenShas.add(sha)
        if (checkedShas.has(sha)) continue
        const status = String(run.status ?? '').toLowerCase()
        const conclusion = String(run.conclusion ?? '').toUpperCase()
        if (status !== 'completed') {
          nextPendingRuns.push({ databaseId, headSha: sha })
          continue
        }
        if (conclusion !== 'SUCCESS') {
          // Do not mark failed/cancelled runs as clean: a later rerun to SUCCESS must still be inspected.
          continue
        }
        inspectCompletedSuccessRun(databaseId, sha)
      }

      // Poll any previously persisted unfinished/unread runs that fell outside the recent list window.
      for (const prev of pendingRuns) {
        const sha = typeof prev?.headSha === 'string' ? prev.headSha : ''
        const databaseId = Number(prev?.databaseId ?? 0)
        if (!sha || !Number.isInteger(databaseId) || databaseId <= 0) continue
        if (seenShas.has(sha) || checkedShas.has(sha)) continue
        seenShas.add(sha)
        try {
          const viewRaw = execFileSync(
            'gh',
            ['run', 'view', String(databaseId), '--repo', repo, '--json', 'status,conclusion,jobs'],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
          )
          const details = JSON.parse(viewRaw)
          const status = String(details?.status ?? '').toLowerCase()
          const conclusion = String(details?.conclusion ?? '').toUpperCase()
          if (status !== 'completed') {
            nextPendingRuns.push({ databaseId, headSha: sha })
            continue
          }
          if (conclusion !== 'SUCCESS') {
            // Do not mark failed/cancelled runs as clean: a later rerun to SUCCESS must still be inspected.
            continue
          }
          inspectCompletedSuccessRun(databaseId, sha, Array.isArray(details?.jobs) ? details.jobs : [])
        } catch {
          nextPendingRuns.push({ databaseId, headSha: sha })
        }
      }
    }

    return {
      headSha: latest.headSha,
      status: String(latest.status ?? ''),
      conclusion: latest.conclusion ? String(latest.conclusion) : null,
      ...(latestHostSkippedReason ? { hostSkippedReason: latestHostSkippedReason } : {}),
      ...(hostSkippedRuns.length > 0 ? { hostSkippedRuns } : {}),
      ...(cleanCheckedShas.length > 0 ? { cleanCheckedShas } : {}),
      nextPendingRuns,
      highestRunId,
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
 * Lists reviewer sessions (`REVIEWER_HANDLES`) with their agent-deck status (`waiting` = idle).
 * @returns {{ title: string, status: string }[]}
 */
export function fetchLiveReviewerSessions() {
  const raw = execFileSync('agent-deck', ['list', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: AGENT_DECK_TIMEOUT_MS,
  })
  const handles = new Set(REVIEWER_HANDLES)
  return JSON.parse(raw)
    .filter((s) => handles.has(String(s.title ?? '')))
    .map((s) => ({ title: String(s.title), status: String(s.status ?? 'unknown') }))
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

/** @param {string} stateFile @returns {{ lastSentAt: Record<string, number>, baseCiHoldByBranch: Record<string, string>, alertedBaseFailKeys: Record<string, number> }} */
export function loadState(stateFile) {
  if (!existsSync(stateFile)) {
    return {
      lastSentAt: {},
      baseCiHoldByBranch: {},
      alertedBaseFailKeys: {},
      lastSeenBaseShaByBranch: {},
      baseAdvancedAtByBranch: {},
      mergeReadySinceByPr: {},
      checkedBaseHostSkipShas: {},
      pendingBaseHostSkipRuns: {},
      lastSeenBaseRunIdByBranch: {},
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    if (parsed && typeof parsed === 'object') {
      return {
        lastSentAt: parsed.lastSentAt && typeof parsed.lastSentAt === 'object' ? { ...parsed.lastSentAt } : {},
        baseCiHoldByBranch:
          parsed.baseCiHoldByBranch && typeof parsed.baseCiHoldByBranch === 'object'
            ? { ...parsed.baseCiHoldByBranch }
            : {},
        alertedBaseFailKeys:
          parsed.alertedBaseFailKeys && typeof parsed.alertedBaseFailKeys === 'object'
            ? { ...parsed.alertedBaseFailKeys }
            : {},
        lastSeenBaseShaByBranch:
          parsed.lastSeenBaseShaByBranch && typeof parsed.lastSeenBaseShaByBranch === 'object'
            ? { ...parsed.lastSeenBaseShaByBranch }
            : {},
        baseAdvancedAtByBranch:
          parsed.baseAdvancedAtByBranch && typeof parsed.baseAdvancedAtByBranch === 'object'
            ? { ...parsed.baseAdvancedAtByBranch }
            : {},
        mergeReadySinceByPr:
          parsed.mergeReadySinceByPr && typeof parsed.mergeReadySinceByPr === 'object'
            ? { ...parsed.mergeReadySinceByPr }
            : {},
        checkedBaseHostSkipShas:
          parsed.checkedBaseHostSkipShas && typeof parsed.checkedBaseHostSkipShas === 'object'
            ? { ...parsed.checkedBaseHostSkipShas }
            : {},
        pendingBaseHostSkipRuns:
          parsed.pendingBaseHostSkipRuns && typeof parsed.pendingBaseHostSkipRuns === 'object'
            ? { ...parsed.pendingBaseHostSkipRuns }
            : {},
        lastSeenBaseRunIdByBranch:
          parsed.lastSeenBaseRunIdByBranch && typeof parsed.lastSeenBaseRunIdByBranch === 'object'
            ? { ...parsed.lastSeenBaseRunIdByBranch }
            : {},
      }
    }
  } catch {
    // Corrupted state resets cleanly rather than crashing the launchd loop.
  }
  return {
    lastSentAt: {},
    baseCiHoldByBranch: {},
    alertedBaseFailKeys: {},
    lastSeenBaseShaByBranch: {},
    baseAdvancedAtByBranch: {},
    mergeReadySinceByPr: {},
    checkedBaseHostSkipShas: {},
    pendingBaseHostSkipRuns: {},
    lastSeenBaseRunIdByBranch: {},
  }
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
 * Idempotently enqueues a non-coordinator PR into the local merge-train queue directory
 * (`~/.local/share/conductable/merge-train/queue/pr-<N>.json`), matching `tools/merge-pr/queue.mjs`
 * `conductable-merge-train-entry/v1` format. Uses `O_CREAT | O_EXCL` (`wx`) so any existing
 * queue entry is preserved without race conditions.
 * @param {{ prNumber: number, trainDir?: string, nowMs?: number }} opts
 * @returns {{ status: 'enqueued' | 'already-queued', filePath: string }}
 */
export function enqueuePrForTrain({ prNumber, baseBranch = M2_BASE, trainDir = DEFAULT_TRAIN_DATA_DIR, nowMs = Date.now() }) {
  if (!isAuthorizedBase(baseBranch)) {
    throw new RangeError(`Unauthorized base branch for enqueue: ${baseBranch} (allowed: ${AUTHORIZED_BASES.join(', ')})`)
  }
  const qDir = join(trainDir, 'queue', baseSlug(baseBranch))
  mkdirSync(qDir, { recursive: true })
  const filePath = join(qDir, `pr-${prNumber}.json`)
  // Preserve any existing legacy flat queue entry for integration/m2 (including coordinator flags and original timestamp)
  if (baseBranch === M2_BASE) {
    const legacyPath = join(trainDir, 'queue', `pr-${prNumber}.json`)
    if (existsSync(legacyPath)) {
      return { status: 'already-queued', filePath: legacyPath }
    }
  }
  const entry = {
    kind: 'conductable-merge-train-entry/v1',
    prNumber,
    baseBranch,
    coordinator: false,
    confirmNeedsResolved: false,
    enqueuedAt: new Date(nowMs).toISOString(),
    enqueuedAtMs: nowMs,
    enqueuedSeq: 0,
  }
  try {
    writeFileSync(filePath, `${JSON.stringify(entry, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    return { status: 'enqueued', filePath }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
      return { status: 'already-queued', filePath }
    }
    throw err
  }
}

/**
 * Evaluates idle-lane reminders once across the union of open PRs on all monitored bases.
 * @param {{
 *   sessions: readonly { title: string, status: string, lastOutput?: string }[],
 *   lanesWithOpenPr: ReadonlySet<string>,
 *   activeBases: readonly string[],
 *   coordinatorSession: string | null,
 *   state: any,
 *   nowMs: number,
 *   cooldownMs: number,
 * }} ctx
 */
function evaluateIdleLanesAcrossBases({
  sessions,
  lanesWithOpenPr,
  activeBases,
  coordinatorSession,
  state,
  nowMs,
  cooldownMs,
}) {
  if (!coordinatorSession) return []
  const lastSentAt = state.lastSentAt ?? {}
  const laneSessions = sessions
    .filter((s) => LANE_TITLE_RE.test(s.title) && s.status === 'waiting')
    .toSorted((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0))
  const baseListText = activeBases.join(' or ')
  const rawActions = []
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
        target: coordinatorSession,
        message: `Reminder: ${lane.title} is idle (${needsBrief ? 'last output ends with NEED: next brief' : `no open PR to ${baseListText}`}).`,
        reason: `${lane.title} waiting (${cause})`,
      })
    }
  }
  return rawActions.map((item) => ({
    ...item,
    deduped: typeof lastSentAt[item.key] === 'number' && nowMs - lastSentAt[item.key] < cooldownMs,
  }))
}

export function runPrLoop(options = {}) {
  const dryRun = options.dryRun === true
  const repo = options.repo ?? 'windingwind/conductable'
  const baseBranches = options.baseBranches
    ? [...options.baseBranches]
    : options.baseBranch
      ? [options.baseBranch]
      : options.fetchPrs && !options.fetchPrsForBase
        ? [M2_BASE]
        : [...AUTHORIZED_BASES]
  for (const b of baseBranches) {
    if (!isAuthorizedBase(b)) {
      throw new RangeError(`Unauthorized base branch for pr-loop: ${b} (allowed: ${AUTHORIZED_BASES.join(', ')})`)
    }
  }
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE
  const logFile = options.logFile ?? DEFAULT_LOG_FILE
  const offFile = options.offFile ?? DEFAULT_OFF_FILE
  const trainDir = options.trainDir ?? (process.env.CONDUCTABLE_MERGE_TRAIN_DIR || DEFAULT_TRAIN_DATA_DIR)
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

  const state = loadState(stateFile)
  const fetchSessions = options.fetchSessions ?? fetchLiveLaneSessions
  const sendPing = options.sendPing ?? sendAgentDeckPing
  const enqueuePr = options.enqueuePr ?? enqueuePrForTrain
  const coordinatorSession =
    options.coordinatorSession === undefined ? resolveCoordinatorSession() : options.coordinatorSession
  const ciHeld = options.ciHeld === undefined ? resolveCiHeld() : options.ciHeld

  const overridesData = options.reviewerOverrides
    ? { overrides: options.reviewerOverrides, warnings: [] }
    : readReviewerOverrides(options.reviewerOverridesFile ?? join(trainDir, 'reviewer-overrides.txt'))
  for (const warning of overridesData.warnings) {
    console.error(`[pr-loop] warning: ${warning}`)
  }
  const reviewerOverrides = overridesData.overrides

  const sessions = fetchSessions()
  // Injected lane sessions (tests) default to "reviewer status unknown" instead of shelling out.
  const fetchReviewerSessions =
    options.fetchReviewerSessions ?? (options.fetchSessions ? () => null : fetchLiveReviewerSessions)
  let reviewerSessions = null
  try {
    reviewerSessions = fetchReviewerSessions()
  } catch (err) {
    console.error(`[pr-loop] warning: reviewer session status unavailable: ${err instanceof Error ? err.message : String(err)}`)
  }
  const allDecisions = []
  const lanesWithOpenPrAll = new Set()
  const mergedMergeReadySinceByPr = {}
  let totalPrCount = 0

  for (const baseBranch of baseBranches) {
    const checkedShas = new Set(
      Array.isArray(state.checkedBaseHostSkipShas?.[baseBranch]) ? state.checkedBaseHostSkipShas[baseBranch] : [],
    )
    const skipAlertPrefix = `base-host-skipped:${baseBranch}:`
    for (const key of Object.keys(state.alertedBaseFailKeys ?? {})) {
      if (key.startsWith(skipAlertPrefix)) checkedShas.add(key.slice(skipAlertPrefix.length))
    }
    const pendingRuns = Array.isArray(state.pendingBaseHostSkipRuns?.[baseBranch])
      ? state.pendingBaseHostSkipRuns[baseBranch]
      : []
    const lastSeenRunId = Number(state.lastSeenBaseRunIdByBranch?.[baseBranch] ?? 0)

    const prs = options.fetchPrsForBase
      ? options.fetchPrsForBase(baseBranch)
      : options.fetchPrs
        ? options.fetchPrs(baseBranch)
        : fetchLivePrs({ repo, baseBranch })
    totalPrCount += prs.length

    const basePushCi = options.fetchBasePushCiForBase
      ? options.fetchBasePushCiForBase(baseBranch, { checkedShas, pendingRuns, lastSeenRunId })
      : options.fetchBasePushCi
        ? options.fetchBasePushCi(baseBranch)
        : fetchLatestBasePushCi({ repo, baseBranch, checkedShas, pendingRuns, lastSeenRunId })

    if (Array.isArray(basePushCi?.cleanCheckedShas) && basePushCi.cleanCheckedShas.length > 0) {
      const existing = Array.isArray(state.checkedBaseHostSkipShas?.[baseBranch])
        ? state.checkedBaseHostSkipShas[baseBranch]
        : []
      const merged = [...new Set([...existing, ...basePushCi.cleanCheckedShas])].slice(-50)
      state.checkedBaseHostSkipShas = { ...state.checkedBaseHostSkipShas, [baseBranch]: merged }
    }
    if (Array.isArray(basePushCi?.nextPendingRuns)) {
      state.pendingBaseHostSkipRuns = {
        ...state.pendingBaseHostSkipRuns,
        [baseBranch]: basePushCi.nextPendingRuns.slice(-50),
      }
    }
    if (Number.isInteger(basePushCi?.highestRunId) && basePushCi.highestRunId > lastSeenRunId) {
      state.lastSeenBaseRunIdByBranch = {
        ...state.lastSeenBaseRunIdByBranch,
        [baseBranch]: basePushCi.highestRunId,
      }
    }

    const evaluated = evaluatePrLoop(
      { prs, sessions, reviewerSessions, basePushCi, coordinatorSession, ciHeld },
      state,
      nowMs,
      cooldownMs,
      baseBranch,
      { skipIdleCheck: true, activeBases: baseBranches, reviewerOverrides },
    )
    state.baseCiHoldByBranch = evaluated.nextBaseCiHoldByBranch
    state.lastSeenBaseShaByBranch = evaluated.nextLastSeenBaseShaByBranch
    state.baseAdvancedAtByBranch = evaluated.nextBaseAdvancedAtByBranch
    Object.assign(mergedMergeReadySinceByPr, evaluated.nextMergeReadySinceByPr)
    for (const lane of evaluated.lanesWithOpenPr) lanesWithOpenPrAll.add(lane)
    allDecisions.push(...evaluated.decisions)
  }

  state.mergeReadySinceByPr = mergedMergeReadySinceByPr
  allDecisions.push(
    ...evaluateIdleLanesAcrossBases({
      sessions,
      lanesWithOpenPr: lanesWithOpenPrAll,
      activeBases: baseBranches,
      coordinatorSession,
      state,
      nowMs,
      cooldownMs,
    }),
  )

  const records = []
  for (const decision of allDecisions) {
    let status = 'deduped'
    let retried = false
    let errorMessage
    if (decision.action === 'reviewer-override') {
      status = 'applied'
    } else if (!decision.deduped) {
      if (dryRun) {
        status = 'dry-run'
      } else if (decision.action === 'enqueue-pr') {
        try {
          const res = enqueuePr({
            prNumber: decision.prNumber,
            baseBranch: decision.baseBranch ?? M2_BASE,
            trainDir,
            nowMs,
          })
          status = res.status
          state.lastSentAt[decision.key] = nowMs
        } catch (err) {
          status = 'error'
          errorMessage = err instanceof Error ? err.message : String(err)
        }
      } else {
        const outcome = sendWithSingleTimeoutRetry(sendPing, decision.target, decision.message, retryBackoffMs, sleep)
        status = outcome.status
        retried = outcome.retried
        errorMessage = outcome.error
        if (status === 'sent') {
          state.lastSentAt[decision.key] = nowMs
          if (decision.onceForever) {
            state.alertedBaseFailKeys[decision.key] = nowMs
          }
          if (decision.advanceBaseSha) {
            state.lastSeenBaseShaByBranch[decision.baseBranch ?? M2_BASE] = decision.advanceBaseSha
          }
        }
      }
    } else if (decision.advanceBaseSha) {
      state.lastSeenBaseShaByBranch[decision.baseBranch ?? M2_BASE] = decision.advanceBaseSha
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
      appendLog(logFile, { timestamp, dryRun: false, action: 'noop', status: 'idle', prCount: totalPrCount })
    }
    saveState(stateFile, state)
  }

  return { timestamp, dryRun, off: false, prCount: totalPrCount, laneCount: sessions.length, records }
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
