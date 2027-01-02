/**
 * Deterministic guarded self-merge CLI engine (`tools/merge-pr`, owner decision D303).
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
import { join } from 'node:path'
import { applyReviewerOverrides, DEFAULT_TRAIN_DATA_DIR, readReviewerOverrides } from './queue.mjs'
import { acquireTrainLock, DEFAULT_TRAIN_LOCK_DIR } from './train-lock.mjs'

export { acquireTrainLock, DEFAULT_TRAIN_LOCK_DIR }

/** Allowlisted merge-train target bases in batch priority order (owner decision D310; never `main`). */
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
const DEFAULT_CI_TIMEOUT_MS = 45 * 60_000
const DEFAULT_CI_POLL_MS = 15_000
const DEFAULT_LOCK_TIMEOUT_MS = 90 * 60_000
const DEFAULT_LOCK_POLL_MS = 5_000
const DEFAULT_UPDATE_TIMEOUT_MS = 60_000
const DEFAULT_UPDATE_POLL_MS = 2_000
const PENDING_CHECK_OUTCOMES = new Set(['', 'QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED', 'EXPECTED'])
const COORDINATOR_ONLY_FILES = new Set(['tests/pending-gates.json', 'tests/suites.json'])
const COORDINATOR_ONLY_PREFIXES = [
  '.github/',
  'tests/architecture/',
  'scripts/architecture/',
  'packages/api-v1/',
]
const GATE_FILES = new Set(['tests/pending-gates.json', 'tests/suites.json'])
const GATE_PREFIXES = ['.github/', 'tests/architecture/', 'scripts/architecture/']
const FIRST_LINE_VERDICT_RE = /^VERDICT:\s*(APPROVE|REQUEST-CHANGES)\b/i
const SIGNED_REVIEWER_LINE_RE = /^Reviewer:\s*(dsh-[a-z0-9-]+)\s+at\s+([0-9a-f]{7,40})\b/i
const HEX_SHA_RE = /\b([0-9a-f]{7,40})\b/gi
const CODEX3_PATH_RE = /^(?:packages\/(?:session|messaging|organization|agent-tools|coordination|conductor|channel-[^/]+|ui|bundle|provider-[^/]+)\/|examples\/|\.github\/|scripts\/)/
const CODEX4_PATH_RE = /^(?:tests\/|docs\/|tools\/|fixtures\/|requirements\/)/
const CLAUDE_PATH_RE = /^(?:packages\/(?:session\/src\/access|organization|agent-tools)\/)|(?:credential|auth|secret|token|owner-secret|sdk-transport)/i
const LANE_BRANCH_RE = /^lane\/L(\d+)-/
const NEED_LINE_RE = /^\s*NEED:/m
const EXEC_TIMEOUT_MS = 30_000

const TRUSTED_SHARED_LOGINS = new Set(['windingwind'])
const REVIEWER_HANDLES = ['dsh-codex-review2', 'dsh-codex-review3', 'dsh-codex-review4', 'dsh-claude-review']
const REVIEWER_HANDLE_SET = new Set(REVIEWER_HANDLES)
const WORD_TOKEN_RE = /[a-z0-9_-]+/gi
const REVIEWER_SUBSTRING_RE = /dsh-[a-z0-9_-]*review/i

/** Per-lane file ownership prefixes (AGENTS.md, lane briefs, and wave-2 ADR-0008..0015). */
const LANE_OWNERSHIP = {
  1: ['packages/session/', 'packages/conductor/', 'tests/contracts/session', 'tests/contracts/provider/', 'tests/contracts/conductor', 'tests/host/session-restart/', 'tests/host/conductor/', 'tests/host/conductor-decisions/'],
  2: ['packages/provider-codex/', 'tests/contracts/provider-codex.test.ts', 'tests/integration/codex/', 'tests/probes/codex/', 'tests/smoke/codex.mjs', 'fixtures/traces/codex/', 'tests/host/codex/', 'tests/host/recovery/rec-02', 'docs/upstream-matrix.md'],
  3: ['packages/provider-claude/', 'packages/coordination/', 'tests/contracts/provider-claude.test.ts', 'tests/contracts/coordination', 'tests/integration/claude/', 'tests/probes/claude/', 'tests/smoke/claude.mjs', 'fixtures/traces/claude/', 'tests/host/claude/', 'tests/host/coordination/', 'tests/e2e/scenarios/e03', 'docs/upstream-matrix.md'],
  4: ['packages/provider-dsh/', 'packages/bundle/', 'tests/contracts/provider-dsh.test.ts', 'tests/host/dsh/', 'tests/host/storage/', 'tests/host/plugins/', 'tests/host/support/', 'tests/probes/dsh/', 'tests/smoke/dsh.mjs', 'tests/integration/support/', 'fixtures/traces/dsh/', 'docs/upstream/', 'docs/upstream-matrix.md', 'docs/install/', 'docs/adr/0014-', 'scripts/test-install.mjs', 'scripts/lib/install-', 'scripts/pack-all.mjs', 'tests/install/'],
  5: ['packages/organization/', 'packages/messaging/', 'packages/agent-tools/', 'tests/contracts/organization', 'tests/contracts/messaging', 'tests/contracts/agent-tools', 'tests/contracts/access-fixture', 'tests/security/org-messaging-security.test.ts', 'tests/host/agent-tools/', 'docs/adr/0015-'],
  6: ['packages/api-v1/', 'tests/architecture/', 'scripts/architecture/', 'tests/compat/', 'scripts/compat/', 'fixtures/legacy-plugins/'],
  7: ['packages/channel-telegram/', 'packages/channel-discord/', 'packages/channel-feishu/', 'tests/contracts/channel-', 'tests/smoke/channels.mjs', 'tests/host/channels/', 'tests/e2e/', 'tests/security/', 'tests/host/credentials/', 'docs/adr/0013-'],
  8: ['tests/e2e/', 'tests/host/e2e/', 'tests/scenarios/', 'tests/compat/comp01', 'scripts/compat/', 'fixtures/legacy-plugins/comp01', 'docs/install/'],
  9: ['tests/probes/', 'tests/host/recovery/', 'scripts/test-install.mjs'],
  10: ['docs/delivery/', 'tests/security/audit/', 'docs/PROGRESS.md', 'PROGRESS.md', 'tools/', 'packages/ui/', 'examples/provider/', 'examples/policy/', 'examples/custom-client/', 'tests/contracts/ui', 'tests/contracts/examples', 'tests/host/ui/'],
}
const ADR_INDEX_PATH = 'docs/adr/README.md'
const NEW_ADR_PATH_RE = /^docs\/adr\/\d{4}-[a-z0-9][a-z0-9-]*\.md$/i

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
 * Returns gate files touched by the PR (owner decision D300b/D303 requires a Codex approval
 * explicitly naming the gate change).
 * @param {readonly string[]} files
 * @returns {string[]}
 */
export function findGateFiles(files) {
  return files.filter((f) => GATE_FILES.has(f) || GATE_PREFIXES.some((prefix) => f.startsWith(prefix)))
}

/**
 * Checks whether a Codex approval body names each changed gate file as a complete
 * path token (exact changed path) or exact standalone basename (never a substring of
 * another path like `docs/pending-gates.json.example`).
 * @param {string} body
 * @param {readonly string[]} gateFiles
 * @returns {string[]} missing gate files not named in `body`
 */
function findUnnamedGateFiles(body, gateFiles) {
  const tokens = new Set(
    Array.from(String(body ?? '').matchAll(/[A-Za-z0-9_./-]+/g), (m) =>
      m[0].toLowerCase().replace(/^\.\//, '').replace(/\.+$/, ''),
    ).filter(Boolean),
  )
  return gateFiles.filter((file) => {
    const lowerFile = file.toLowerCase().replace(/^\.\//, '')
    const base = lowerFile.split('/').at(-1) ?? lowerFile
    return !tokens.has(lowerFile) && !tokens.has(base)
  })
}

/**
 * Checks lane branch recognition and file ownership for `lane/L<n>-*` branches.
 * Refuses unrecognized branch formats and unknown lane numbers (owner decision D303).
 * Any known lane (L1–L10) may edit its own `docs/assumptions/L<n>.md`, edit `docs/adr/README.md`,
 * and add a brand-new `docs/adr/NNNN-*.md` file (when `fileExistsOnBase(file) === false` and,
 * if `fileChangeTypes` is provided, its change type is `A`/`ADDED`). Editing an existing ADR is
 * permitted ONLY when the ADR prefix is explicitly owned by that lane in `LANE_OWNERSHIP` and its
 * change type is `M`/`MODIFIED`; deleting, renaming, or editing another lane's existing ADR stays
 * out of scope (fails closed if `fileExistsOnBase` is absent).
 * @param {string} branchName
 * @param {readonly string[]} files
 * @param {{
 *   fileExistsOnBase?: (relPath: string) => boolean,
 *   fileChangeTypes?: ReadonlyMap<string, string> | Record<string, string>,
 * }} [opts]
 * @returns {{ ok: boolean, unknownLane?: boolean, outOfScope: string[] }}
 */
export function checkLaneOwnership(branchName, files, { fileExistsOnBase, fileChangeTypes } = {}) {
  const match = LANE_BRANCH_RE.exec(branchName)
  if (!match) return { ok: false, unknownLane: true, outOfScope: [] }
  const laneNum = Number(match[1])
  const allowed = LANE_OWNERSHIP[laneNum]
  if (!allowed) return { ok: false, unknownLane: true, outOfScope: [] }
  const laneAssumptions = `docs/assumptions/L${laneNum}.md`
  const getChangeType = (file) => {
    if (!fileChangeTypes) return null
    const raw = fileChangeTypes instanceof Map ? fileChangeTypes.get(file) : fileChangeTypes[file]
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim().toUpperCase() : null
  }
  const outOfScope = files.filter((file) => {
    if (file === laneAssumptions || file === ADR_INDEX_PATH) return false
    const isOwned = allowed.some((prefix) => file === prefix || file.startsWith(prefix))
    if (NEW_ADR_PATH_RE.test(file)) {
      if (typeof fileExistsOnBase !== 'function') return true
      const changeType = getChangeType(file)
      if (fileExistsOnBase(file) === false) {
        if (changeType !== null && changeType !== 'A' && changeType !== 'ADDED') return true
        return false
      }
      // Existing ADR: only in-place modification (M/MODIFIED) of a lane-owned ADR is permitted;
      // deletions (D/DELETED), renames, or edits to other lanes' ADRs stay out of scope.
      return !(isOwned && (changeType === 'M' || changeType === 'MODIFIED'))
    }
    return !isOwned
  })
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
 * Parses a check-run timestamp, returning NaN for empty or zero-value sentinel timestamps.
 * @param {unknown} value
 * @returns {number}
 */
function parseCheckTimestamp(value) {
  const s = String(value ?? '').trim()
  if (!s || s.startsWith('0001-01-01')) return Number.NaN
  return Date.parse(s)
}

/** @param {{ conclusion?: string | null, status?: string | null }} check @returns {boolean} */
function isBlockingCheck(check) {
  const conclusion = String(check.conclusion ?? '').trim().toUpperCase()
  const status = String(check.status ?? '').trim().toUpperCase()
  const outcome = conclusion || status || 'PENDING'
  return outcome !== 'SUCCESS' && outcome !== 'SKIPPED'
}

/**
 * Compares two check runs with the same name to decide whether `next` supersedes `prev`.
 * - When both have valid timestamps: higher `startedAt` wins; on tied `startedAt`, higher valid
 *   `completedAt` wins (and an in-progress run without `completedAt` beats a completed one); on
 *   exact tie, a blocking (pending/failed) run is retained over `SUCCESS`/`SKIPPED`.
 * - When recency cannot be established (either entry lacks timestamps, e.g. a `QUEUED` run with
 *   zero timestamps): retain blocking checks rather than letting array order discard them.
 * @param {{ check: any, rankMs: number, completedMs: number, blocking: boolean, idx: number }} prev
 * @param {{ check: any, rankMs: number, completedMs: number, blocking: boolean, idx: number }} next
 * @returns {boolean}
 */
function checkSupersedes(prev, next) {
  if (Number.isFinite(next.rankMs) && Number.isFinite(prev.rankMs)) {
    if (next.rankMs !== prev.rankMs) return next.rankMs > prev.rankMs
    if (Number.isFinite(next.completedMs) && Number.isFinite(prev.completedMs)) {
      if (next.completedMs !== prev.completedMs) return next.completedMs > prev.completedMs
    } else if (!Number.isFinite(next.completedMs) && Number.isFinite(prev.completedMs)) {
      // Tied start time: an unfinished/in-progress run is not beaten by an already-completed one.
      return true
    } else if (Number.isFinite(next.completedMs) && !Number.isFinite(prev.completedMs)) {
      return false
    }
    if (next.blocking !== prev.blocking) return next.blocking
    const nextIsSuccess = String(next.check?.conclusion ?? '').trim().toUpperCase() === 'SUCCESS'
    const prevIsSuccess = String(prev.check?.conclusion ?? '').trim().toUpperCase() === 'SUCCESS'
    if (nextIsSuccess !== prevIsSuccess) return nextIsSuccess
    return next.idx > prev.idx
  }
  // Recency cannot be established: always retain blocking (pending/failed) runs over non-blocking ones,
  // and deterministically prefer SUCCESS over SKIPPED on untimestamped non-blocking ties.
  if (next.blocking !== prev.blocking) return next.blocking
  const nextIsSuccess = String(next.check?.conclusion ?? '').trim().toUpperCase() === 'SUCCESS'
  const prevIsSuccess = String(prev.check?.conclusion ?? '').trim().toUpperCase() === 'SUCCESS'
  if (nextIsSuccess !== prevIsSuccess) return nextIsSuccess
  return next.idx > prev.idx
}

/**
 * Deduplicates `statusCheckRollup` entries by check name in an order-independent way:
 * - Tracks untimestamped blocking checks (e.g. `QUEUED` with zero timestamps) independently
 *   of timestamped runs so no combination of older/newer timestamped runs can erase them.
 * - For timestamped runs of the same name, keeps the latest by `(startedAt, completedAt)`
 *   (unfinished beats completed on tied `startedAt`; blocking beats non-blocking on exact tie).
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null, startedAt?: string, completedAt?: string }[]} checks
 */
function latestChecksByName(checks) {
  const byName = new Map()
  const list = checks ?? []
  for (let idx = 0; idx < list.length; idx += 1) {
    const check = list[idx]
    const name = String(check.name || check.context || 'unknown')
    const startedMs = parseCheckTimestamp(check.startedAt)
    const completedMs = parseCheckTimestamp(check.completedAt)
    const rankMs = Number.isFinite(startedMs) ? startedMs : completedMs
    const blocking = isBlockingCheck(check)
    const candidate = { check, rankMs, completedMs, blocking, idx }

    let bucket = byName.get(name)
    if (!bucket) {
      bucket = { untimestampedBlocker: null, latest: null }
      byName.set(name, bucket)
    }
    if (!Number.isFinite(rankMs) && blocking) {
      if (!bucket.untimestampedBlocker) bucket.untimestampedBlocker = candidate
      continue
    }
    if (!bucket.latest || checkSupersedes(bucket.latest, candidate)) {
      bucket.latest = candidate
    }
  }
  const result = []
  for (const bucket of byName.values()) {
    if (bucket.untimestampedBlocker) result.push(bucket.untimestampedBlocker.check)
    if (bucket.latest) result.push(bucket.latest.check)
  }
  return result
}

/**
 * Evaluates PR or train-push check runs for the consolidated `#81` workflow:
 * - Every check run on the head must be `SUCCESS` or `SKIPPED` (no failed or pending checks).
 * - PR level (`allowSkippedHost: true`, default): requires `verify=SUCCESS`; `host` may be
 *   `SUCCESS` or `SKIPPED` (a red or pending `host` still fails/waits).
 * - `train/**` push runs (`allowSkippedHost: false`): requires `verify=SUCCESS` AND `host=SUCCESS`.
 *
 * @param {readonly { name?: string, context?: string, conclusion?: string | null, status?: string | null, startedAt?: string, completedAt?: string }[]} checks
 * @param {{ allowSkippedHost?: boolean }} [opts]
 * @returns {{ ok: boolean, missing: string[], failed: string[], pending: string[], failing: string[] }}
 */
export function evaluateChecks(checks, { allowSkippedHost = true } = {}) {
  const succeeded = new Set()
  const skipped = new Set()
  const failed = []
  const pending = []
  for (const check of latestChecksByName(checks)) {
    const name = String(check.name || check.context || 'unknown')
    const conclusion = String(check.conclusion ?? '').trim().toUpperCase()
    const status = String(check.status ?? '').trim().toUpperCase()
    const outcome = conclusion || status || 'PENDING'
    if (outcome === 'SUCCESS') {
      succeeded.add(name)
      continue
    }
    if (outcome === 'SKIPPED') {
      skipped.add(name)
      if (name === 'verify' || (!allowSkippedHost && name === 'host')) {
        failed.push(`${name}:SKIPPED`)
      }
      continue
    }
    if ((!conclusion && PENDING_CHECK_OUTCOMES.has(status)) || PENDING_CHECK_OUTCOMES.has(outcome)) {
      pending.push(`${name}:${outcome || 'PENDING'}`)
    } else {
      failed.push(`${name}:${outcome}`)
    }
  }
  const missing = []
  if (!succeeded.has('verify')) missing.push('verify')
  const hostPresent = succeeded.has('host') || skipped.has('host')
  if (allowSkippedHost) {
    if (!hostPresent) missing.push('host')
  } else if (!succeeded.has('host')) {
    missing.push('host')
  }
  const failing = [...failed, ...pending]
  return {
    ok: failed.length === 0 && pending.length === 0 && missing.length === 0,
    missing,
    failed,
    pending,
    failing,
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
 * Extracts the numeric GitHub check-run ID from a `statusCheckRollup` entry
 * (either `databaseId` or `/job/<id>` / `/check-runs/<id>` in `detailsUrl`).
 * @param {{ databaseId?: number | string | null, detailsUrl?: string | null, targetUrl?: string | null }} check
 * @returns {number | null}
 */
export function extractCheckRunId(check) {
  const direct = Number(check?.databaseId ?? 0)
  if (Number.isInteger(direct) && direct > 0) return direct
  const url = String(check?.detailsUrl ?? check?.targetUrl ?? '')
  const match = /\/(?:job|check-runs)\/(\d+)\b/.exec(url)
  if (!match?.[1]) return null
  const parsed = Number(match[1])
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null
}

/**
 * Validates and flattens a `gh api --paginate --slurp` check-run annotations payload.
 * Requires a non-empty array of page arrays containing plain objects (including `[[]]` for an empty page).
 * @param {unknown} parsed
 * @returns {{ ok: true, annotations: Record<string, unknown>[] } | { ok: false, error: string }}
 */
export function parsePaginatedAnnotations(parsed) {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, error: 'malformed paginated annotations response (expected array of pages)' }
  }
  const annotations = []
  for (const page of parsed) {
    if (!Array.isArray(page)) {
      return { ok: false, error: 'malformed paginated annotations response (non-array page element)' }
    }
    for (const item of page) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, error: 'malformed paginated annotations response (non-object annotation item)' }
      }
      annotations.push(/** @type {Record<string, unknown>} */ (item))
    }
  }
  return { ok: true, annotations }
}

/**
 * Verifies that a `host=SUCCESS` check run on a single PR does not carry a `host skipped`
 * warning annotation (#81). Fails closed when `host=SUCCESS` and the adapter lacks
 * `getCheckRunAnnotations`, the check-run ID is missing, or annotations are unreadable/malformed.
 * Intentional path-filtered `host=SKIPPED` is unaffected (returns `{ ok: true }`).
 * @param {readonly any[]} checks
 * @param {{ getCheckRunAnnotations?: (checkRunId: number) => { ok: boolean, annotations?: any[], error?: string } }} adapter
 * @returns {{ ok: boolean, reason?: string }}
 */
export function checkSinglePrHostAnnotations(checks, adapter) {
  const hostCheck = latestChecksByName(checks).find(
    (c) => String(c.name || c.context || '') === 'host',
  )
  if (!hostCheck) return { ok: true }
  const outcome = String(hostCheck.conclusion ?? hostCheck.status ?? '').trim().toUpperCase()
  if (outcome !== 'SUCCESS') return { ok: true }
  if (typeof adapter?.getCheckRunAnnotations !== 'function') {
    return {
      ok: false,
      reason: 'NOT_VERIFIED: host annotation lookup unavailable (cannot verify host skipped annotations)',
    }
  }
  const checkRunId = extractCheckRunId(hostCheck)
  if (!checkRunId) {
    return {
      ok: false,
      reason: 'NOT_VERIFIED: host check-run ID missing (cannot verify host skipped annotations)',
    }
  }
  const annRes = adapter.getCheckRunAnnotations(checkRunId)
  if (!annRes?.ok || !Array.isArray(annRes.annotations)) {
    return {
      ok: false,
      reason: `NOT_VERIFIED: unable to read host check-run annotations (${annRes?.error ?? 'malformed response'})`,
    }
  }
  const skippedReason = findHostSkippedReason(annRes.annotations)
  if (skippedReason) {
    return {
      ok: false,
      reason: `NOT_VERIFIED: host job was SKIPPED (${skippedReason})`,
    }
  }
  return { ok: true }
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
 * Resolves the set of SHAs accepted as equivalent to `headRefOid` under owner decision D303:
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
 * Parses an authoritative line-2 reviewer signature (`Reviewer: <handle> at <sha>`).
 * When present on a known reviewer handle, it overrides body-wide hex-token inference.
 * @param {string} body
 * @returns {{ reviewer: string, sha: string } | null}
 */
export function parseSignedReviewerLine(body) {
  const nonEmpty = String(body ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (nonEmpty.length < 2) return null
  const match = SIGNED_REVIEWER_LINE_RE.exec(nonEmpty[1] ?? '')
  if (!match) return null
  const reviewer = match[1].toLowerCase()
  const sha = match[2].toLowerCase()
  if (!REVIEWER_HANDLE_SET.has(reviewer)) return null
  return { reviewer, sha }
}

/**
 * Assigns a review or verdict comment to at most ONE explicit reviewer handle.
 * Requires exact normalized login membership for known reviewer accounts, an
 * authoritative line-2 `Reviewer: <handle> at <sha>` signature, or a complete
 * handle token (with hyphens part of the token) on a trusted shared account.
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

  const signed = parseSignedReviewerLine(body)
  if (signed) {
    return { reviewer: signed.reviewer, explicit: true }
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
 * - If line 2 carries an authoritative `Reviewer: <handle> at <sha>` signature, that SHA
 *   is authoritative for both reviews and comments (other hex/digit tokens such as review
 *   URLs are ignored, and a non-matching signed SHA is rejected).
 * - Otherwise, PR reviews require exact `commitOid` membership in `acceptedHeads`, and PR
 *   `VERDICT:` comments require an explicit 7–40 char hex SHA matching an accepted head
 *   with no conflicting non-accepted SHA.
 * @param {{ source: 'review' | 'comment', commitOid?: string, body?: string }} entry
 * @param {ReadonlySet<string>} acceptedHeads
 * @returns {boolean}
 */
function verdictCoversAcceptedHead(entry, acceptedHeads) {
  const acceptedLower = [...acceptedHeads].map((s) => s.toLowerCase())
  const signed = parseSignedReviewerLine(entry.body ?? '')
  if (signed) {
    return acceptedLower.some((sha) => sha.startsWith(signed.sha))
  }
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
export function evaluateVerdicts(pr, acceptedHeads, opts = {}) {
  const baseRequired = selectRequiredReviewers(pr.files)
  const overrideRes =
    opts.reviewerOverrides && Number.isInteger(pr.number)
      ? applyReviewerOverrides(pr.number, baseRequired, opts.reviewerOverrides)
      : { reviewers: baseRequired, applied: [], warnings: [] }
  const requiredReviewers = overrideRes.reviewers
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

  // Build the full asked reviewer set: required reviewers + every attributed reviewer who participated.
  // A reviewer explicitly substituted out by a coordinator override is NOT re-added for historical/stale
  // verdicts, unless they have an unresolved REQUEST-CHANGES on an accepted (current) head.
  const replacedReviewers = new Set(overrideRes.applied.map((o) => o.replace))
  const askedSet = new Set(requiredReviewers)
  const byReviewer = new Map()
  const unattributedCurrent = []

  for (const entry of entries) {
    const attribution = attributeReviewer(entry, requiredReviewers)
    if (attribution) {
      const list = byReviewer.get(attribution.reviewer) ?? []
      list.push({ ...entry, explicit: attribution.explicit })
      byReviewer.set(attribution.reviewer, list)
      if (!replacedReviewers.has(attribution.reviewer)) {
        askedSet.add(attribution.reviewer)
      }
    } else if (verdictCoversAcceptedHead(entry, acceptedHeads)) {
      unattributedCurrent.push(entry)
    }
  }

  for (const replaced of replacedReviewers) {
    const currentList = (byReviewer.get(replaced) ?? [])
      .filter((e) => verdictCoversAcceptedHead(e, acceptedHeads))
      .toSorted((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    const latestCurrent = currentList.at(-1)
    if (latestCurrent && latestCurrent.verdict === 'request-changes') {
      byReviewer.set(replaced, currentList)
      askedSet.add(replaced)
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
      return {
        ok: false,
        reason: 'open unattributed REQUEST-CHANGES on current head',
        approvedReviewers: [],
        appliedOverrides: overrideRes.applied,
        overrideWarnings: overrideRes.warnings,
      }
    }
  }

  if (missingOrBlocked.length > 0) {
    return {
      ok: false,
      reason: `unmet reviewer gates: ${missingOrBlocked.join(', ')}`,
      approvedReviewers,
      appliedOverrides: overrideRes.applied,
      overrideWarnings: overrideRes.warnings,
    }
  }

  if (approvedReviewers.length === 0) {
    return {
      ok: false,
      reason: 'no APPROVE verdict covering current head (or conflict-free sync-merge parent)',
      approvedReviewers,
      appliedOverrides: overrideRes.applied,
      overrideWarnings: overrideRes.warnings,
    }
  }

  // Owner decision D300b/D303: gate file changes require a Codex approval explicitly naming the gate change.
  const gateFiles = findGateFiles(pr.files)
  if (gateFiles.length > 0) {
    const codexApprovals = approvedReviewers
      .filter((r) => r.startsWith('dsh-codex-'))
      .map((r) => latestApprovedByReviewer.get(r))
      .filter(Boolean)
    const namedByAnyCodex = codexApprovals.some((entry) => findUnnamedGateFiles(entry.body, gateFiles).length === 0)
    if (!namedByAnyCodex) {
      return {
        ok: false,
        reason: `gate change approval must explicitly name affected gate files (${gateFiles.join(', ')})`,
        approvedReviewers,
        appliedOverrides: overrideRes.applied,
        overrideWarnings: overrideRes.warnings,
      }
    }
  }

  return {
    ok: true,
    approvedReviewers,
    appliedOverrides: overrideRes.applied,
    overrideWarnings: overrideRes.warnings,
  }
}

/** Creates the real `git` + `gh` adapter backed by `execFileSync`. */
export function createLiveAdapter({ repo, baseBranch, cwd }) {
  const execOpts = {
    ...(cwd ? { cwd } : {}),
    encoding: /** @type {const} */ ('utf8'),
    stdio: /** @type {const} */ (['ignore', 'pipe', 'pipe']),
    timeout: EXEC_TIMEOUT_MS,
  }
  let w2FetchOk = false
  return {
    fetch(prNumber) {
      w2FetchOk = false
      execFileSync(
        'git',
        ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`, `pull/${prNumber}/head`],
        execOpts,
      )
      if (baseBranch === M2_BASE) {
        try {
          execFileSync(
            'git',
            ['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${W2_BASE}:refs/remotes/origin/${W2_BASE}`],
            execOpts,
          )
          w2FetchOk = true
        } catch {
          // Fail closed: findW2BackflowCommits will return null when W2 could not be refreshed.
          w2FetchOk = false
        }
      }
    },
    findW2BackflowCommits(headRefOid) {
      if (!w2FetchOk) return null
      try {
        execFileSync('git', ['rev-parse', '--verify', `refs/remotes/origin/${W2_BASE}`], execOpts)
      } catch {
        return null
      }
      try {
        const out = execFileSync(
          'git',
          ['merge-base', '--all', headRefOid, `refs/remotes/origin/${W2_BASE}`],
          execOpts,
        )
        const bases = out
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
        const backflow = []
        for (const mb of bases) {
          let inM2 = false
          try {
            execFileSync('git', ['merge-base', '--is-ancestor', mb, `refs/remotes/origin/${M2_BASE}`], execOpts)
            inM2 = true
          } catch {
            inM2 = false
          }
          if (!inM2) backflow.push(mb)
        }
        return backflow
      } catch {
        return null
      }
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
    fileExistsOnBase(relPath) {
      try {
        const out = execFileSync('git', ['ls-tree', '--name-only', `origin/${baseBranch}`, '--', relPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: EXEC_TIMEOUT_MS,
        })
        return out.trim().length > 0
      } catch {
        // Fail closed on git errors or timeouts: never treat lookup failure as absence.
        return true
      }
    },
    listChangedFilesNoRenames(headRefOid) {
      try {
        const out = execFileSync(
          'git',
          ['diff', '--name-status', '--no-renames', `origin/${baseBranch}...${headRefOid}`],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: EXEC_TIMEOUT_MS,
          },
        )
        return { ok: true, entries: parseNameStatusDiff(out) }
      } catch {
        return { ok: false, entries: [] }
      }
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
      const rawFiles = Array.isArray(parsed.files) ? parsed.files : []
      const files = []
      /** @type {Record<string, string>} */
      const fileChangeTypes = {}
      for (const f of rawFiles) {
        const p = String(f?.path ?? '')
        if (!p) continue
        files.push(p)
        const ct = String(f?.changeType ?? f?.status ?? '').trim().toUpperCase()
        if (ct) fileChangeTypes[p] = ct
      }
      return {
        ...parsed,
        files,
        fileChangeTypes,
        reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
        comments: Array.isArray(parsed.comments) ? parsed.comments : [],
        checks: Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [],
      }
    },
    getCheckRunAnnotations(checkRunId) {
      try {
        const raw = execFileSync(
          'gh',
          ['api', '--paginate', '--slurp', `repos/${repo}/check-runs/${checkRunId}/annotations`],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
        )
        const parsed = JSON.parse(raw)
        return parsePaginatedAnnotations(parsed)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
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
 * Parses `git diff --name-status --no-renames` output into `{ status, path }` entries.
 * @param {string} raw
 * @returns {Array<{ status: string, path: string }>}
 */
export function parseNameStatusDiff(raw) {
  const entries = []
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const tabIdx = trimmed.indexOf('\t')
    if (tabIdx <= 0) continue
    const status = trimmed.slice(0, tabIdx).trim().toUpperCase()
    const path = trimmed.slice(tabIdx + 1).trim()
    if (status && path) entries.push({ status, path })
  }
  return entries
}

/**
 * Validates static PR guards (state, base branch, merge conflicts, ownership unless `--coordinator`,
 * unresolved `NEED:`). Returns a refusal result or null when all static guards pass.
 * @param {{
 *   pr: any,
 *   prNumber: number,
 *   baseBranch: string,
 *   coordinator: boolean,
 *   confirmNeedsResolved: boolean,
 *   fileExistsOnBase?: (relPath: string) => boolean,
 *   listChangedFilesNoRenames?: (headRefOid: string) => { ok: boolean, entries: Array<{ status: string, path: string }> },
 * }} ctx
 */
export function checkStaticGuards({
  pr,
  prNumber,
  baseBranch,
  coordinator,
  confirmNeedsResolved,
  fileExistsOnBase,
  listChangedFilesNoRenames,
  findW2BackflowCommits,
}) {
  if (!isAuthorizedBase(baseBranch)) {
    return {
      ok: false,
      action: /** @type {const} */ ('refused'),
      message: `merge-pr train only targets ${AUTHORIZED_BASES.join(', ')} (got ${baseBranch})`,
      headRefOid: pr.headRefOid,
    }
  }
  if (String(pr.state ?? '').toUpperCase() !== 'OPEN') {
    return { ok: false, action: /** @type {const} */ ('refused'), message: `PR #${prNumber} is ${pr.state}, not OPEN` }
  }
  if (pr.baseRefName !== baseBranch) {
    return {
      ok: false,
      action: /** @type {const} */ ('refused'),
      message: `PR #${prNumber} targets ${pr.baseRefName}, not ${baseBranch}`,
      headRefOid: pr.headRefOid,
    }
  }
  if (baseBranch === M2_BASE && typeof findW2BackflowCommits === 'function') {
    const backflow = findW2BackflowCommits(pr.headRefOid)
    if (backflow === null) {
      return {
        ok: false,
        action: /** @type {const} */ ('refused'),
        message: `cannot verify ${W2_BASE} backflow guard on PR #${prNumber}`,
        headRefOid: pr.headRefOid,
      }
    }
    if (backflow.length > 0) {
      return {
        ok: false,
        action: /** @type {const} */ ('refused'),
        message: `backflow refused: PR #${prNumber} targets ${M2_BASE} but head ${String(pr.headRefOid ?? '').slice(0, 7)} contains ${W2_BASE}-only commit(s): ${backflow.map((s) => s.slice(0, 7)).join(', ')}`,
        headRefOid: pr.headRefOid,
      }
    }
  }
  if (pr.mergeable === 'CONFLICTING') {
    return {
      ok: false,
      action: /** @type {const} */ ('refused'),
      message: `PR #${prNumber} has merge conflicts`,
      headRefOid: pr.headRefOid,
    }
  }

  if (!coordinator) {
    const coordFiles = findCoordinatorOnlyFiles(pr.files)
    if (coordFiles.length > 0) {
      return {
        ok: false,
        action: /** @type {const} */ ('refused'),
        message: `coordinator merge required (protected files changed: ${coordFiles.join(', ')})`,
        headRefOid: pr.headRefOid,
      }
    }

    let effectiveFiles = [...pr.files]
    const fileChangeTypes = new Map(
      pr.fileChangeTypes instanceof Map
        ? pr.fileChangeTypes.entries()
        : Object.entries(pr.fileChangeTypes ?? {}),
    )
    if (typeof listChangedFilesNoRenames === 'function') {
      const diffRes = listChangedFilesNoRenames(pr.headRefOid)
      if (!diffRes.ok) {
        return {
          ok: false,
          action: /** @type {const} */ ('refused'),
          message: `cannot verify file changes without renames on PR #${prNumber}`,
          headRefOid: pr.headRefOid,
        }
      }
      const fileSet = new Set(effectiveFiles)
      for (const entry of diffRes.entries) {
        fileSet.add(entry.path)
        fileChangeTypes.set(entry.path, entry.status)
      }
      effectiveFiles = [...fileSet]
    }

    const ownership = checkLaneOwnership(String(pr.headRefName ?? ''), effectiveFiles, {
      fileExistsOnBase,
      fileChangeTypes,
    })
    if (!ownership.ok) {
      const reason = ownership.unknownLane
        ? `unknown lane branch "${pr.headRefName}" (cannot verify lane ownership for self-merge)`
        : `lane ownership violation on ${pr.headRefName} (out-of-scope files: ${ownership.outOfScope.join(', ')})`
      return {
        ok: false,
        action: /** @type {const} */ ('refused'),
        message: reason,
        headRefOid: pr.headRefOid,
      }
    }
  }

  if (!confirmNeedsResolved && hasUnresolvedNeed(pr)) {
    return {
      ok: false,
      action: /** @type {const} */ ('refused'),
      message: `unresolved NEED: found in PR #${prNumber} body/comments (re-run with --confirm-needs-resolved once coordinator resolves it)`,
      headRefOid: pr.headRefOid,
    }
  }

  return null
}

/**
 * Runs the guarded merge train for PR `<prNumber>`:
 * - On `--dry-run`: runs all guards once without taking the lock or mutating remote state.
 * - On live run: acquires the machine-wide FIFO merge-train lock, pre-checks guards/verdicts,
 *   updates the branch if behind `origin/<baseBranch>`, polls CI on that head (up to 45 min),
 *   aborts immediately on any failed check, re-checks up-to-date/verdicts/ownership/CI,
 *   merges with `--match-head-commit`, and releases the lock in `finally`.
 *
 * @param {{
 *   prNumber: number,
 *   dryRun?: boolean,
 *   coordinator?: boolean,
 *   confirmNeedsResolved?: boolean,
 *   repo?: string,
 *   baseBranch?: string,
 *   lockDir?: string,
 *   lockTimeoutMs?: number,
 *   lockPollMs?: number,
 *   ciTimeoutMs?: number,
 *   ciPollMs?: number,
 *   updateTimeoutMs?: number,
 *   updatePollMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (message: string) => void,
 *   acquireLock?: typeof acquireTrainLock,
 *   adapter?: ReturnType<typeof createLiveAdapter>,
 * }} options
 * @returns {Promise<{ ok: boolean, action: 'merged' | 'dry-run-merge' | 'updated' | 'refused', message: string, headRefOid?: string }>}
 */
export async function runMergePr(options) {
  const {
    prNumber,
    dryRun = false,
    coordinator = false,
    confirmNeedsResolved = false,
    repo = 'windingwind/conductable',
    baseBranch = AUTHORIZED_SELF_MERGE_BASE,
    lockDir = process.env.CONDUCTABLE_MERGE_TRAIN_LOCK || DEFAULT_TRAIN_LOCK_DIR,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    lockPollMs = DEFAULT_LOCK_POLL_MS,
    ciTimeoutMs = DEFAULT_CI_TIMEOUT_MS,
    ciPollMs = DEFAULT_CI_POLL_MS,
    updateTimeoutMs = DEFAULT_UPDATE_TIMEOUT_MS,
    updatePollMs = DEFAULT_UPDATE_POLL_MS,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log = (message) => console.error(message),
    acquireLock = acquireTrainLock,
  } = options

  if (!isAuthorizedBase(baseBranch)) {
    return {
      ok: false,
      action: 'refused',
      message: `merge-pr train only targets ${AUTHORIZED_BASES.join(', ')} (got ${baseBranch})`,
    }
  }

  const trainDir = options.trainDir ?? (process.env.CONDUCTABLE_MERGE_TRAIN_DIR || DEFAULT_TRAIN_DATA_DIR)
  const overridesData = options.reviewerOverrides
    ? { overrides: options.reviewerOverrides, warnings: [] }
    : readReviewerOverrides(options.reviewerOverridesFile ?? join(trainDir, 'reviewer-overrides.txt'))
  for (const w of overridesData.warnings) log(`[merge-pr] warning: ${w}`)
  const reviewerOverrides = overridesData.overrides

  const adapter = options.adapter ?? createLiveAdapter({ repo, baseBranch })
  const baseRef = `origin/${baseBranch}`

  if (dryRun) {
    adapter.fetch(prNumber)
    const pr = adapter.viewPr(prNumber)
    const staticFailure = checkStaticGuards({ pr, prNumber, baseBranch, coordinator, confirmNeedsResolved, fileExistsOnBase: adapter.fileExistsOnBase, listChangedFilesNoRenames: adapter.listChangedFilesNoRenames, findW2BackflowCommits: adapter.findW2BackflowCommits })
    if (staticFailure) return staticFailure

    if (!adapter.isAncestor(baseRef, pr.headRefOid)) {
      return {
        ok: false,
        action: 'updated',
        message: `behind ${baseRef} (dry-run: would acquire merge-train lock, run gh pr update-branch, and wait for CI)`,
        headRefOid: pr.headRefOid,
      }
    }

    const checkResult = evaluateChecks(pr.checks)
    if (!checkResult.ok) {
      const parts = []
      if (checkResult.missing.length > 0) parts.push(`missing=[${checkResult.missing.join(', ')}]`)
      if (checkResult.failed.length > 0) parts.push(`failed=[${checkResult.failed.join(', ')}]`)
      if (checkResult.pending.length > 0) parts.push(`pending=[${checkResult.pending.join(', ')}]`)
      return {
        ok: false,
        action: 'refused',
        message: `checks not green on ${pr.headRefOid.slice(0, 7)}: ${parts.join('; ')}`,
        headRefOid: pr.headRefOid,
      }
    }

    const dryHostAnn = checkSinglePrHostAnnotations(pr.checks, adapter)
    if (!dryHostAnn.ok) {
      return {
        ok: false,
        action: 'refused',
        message: `${dryHostAnn.reason} on ${pr.headRefOid.slice(0, 7)}`,
        headRefOid: pr.headRefOid,
      }
    }

    const acceptedHeads = collectAcceptedHeads(pr.headRefOid, baseRef, adapter)
    const verdictResult = evaluateVerdicts(pr, acceptedHeads, { reviewerOverrides })
    if (!verdictResult.ok) {
      return {
        ok: false,
        action: 'refused',
        message: `review gate failed on ${pr.headRefOid.slice(0, 7)}: ${verdictResult.reason}`,
        headRefOid: pr.headRefOid,
      }
    }

    return {
      ok: true,
      action: 'dry-run-merge',
      message: `dry-run OK: would run gh pr merge ${prNumber} --squash --match-head-commit ${pr.headRefOid} (approved by ${verdictResult.approvedReviewers.join(', ')})`,
      headRefOid: pr.headRefOid,
    }
  }

  // Live merge train: acquire machine-wide FIFO lock, then update -> wait CI -> re-check -> merge -> release
  const lock = await acquireLock({
    label: `PR #${prNumber}`,
    lockDir,
    timeoutMs: lockTimeoutMs,
    pollMs: lockPollMs,
    now,
    sleep,
    log,
  })

  try {
    adapter.fetch(prNumber)
    let pr = adapter.viewPr(prNumber)

    // Pre-check static guards and verdicts before updating or waiting for CI
    const initialStaticFailure = checkStaticGuards({ pr, prNumber, baseBranch, coordinator, confirmNeedsResolved, fileExistsOnBase: adapter.fileExistsOnBase, listChangedFilesNoRenames: adapter.listChangedFilesNoRenames, findW2BackflowCommits: adapter.findW2BackflowCommits })
    if (initialStaticFailure) return initialStaticFailure

    const initialAccepted = collectAcceptedHeads(pr.headRefOid, baseRef, adapter)
    const initialVerdicts = evaluateVerdicts(pr, initialAccepted, { reviewerOverrides })
    if (!initialVerdicts.ok) {
      return {
        ok: false,
        action: 'refused',
        message: `review gate failed on ${pr.headRefOid.slice(0, 7)}: ${initialVerdicts.reason}`,
        headRefOid: pr.headRefOid,
      }
    }

    // Never blindly retry a red CI/host run via update-branch (owner decision D303)
    const initialChecks = evaluateChecks(pr.checks)
    if (initialChecks.failed.length > 0) {
      return {
        ok: false,
        action: 'refused',
        message: `CI failed on ${pr.headRefOid.slice(0, 7)} before update: failed=[${initialChecks.failed.join(', ')}]`,
        headRefOid: pr.headRefOid,
      }
    }

    // (1) Update branch if behind origin/<baseBranch>
    if (!adapter.isAncestor(baseRef, pr.headRefOid)) {
      const prevHead = pr.headRefOid
      log(`[merge-train] PR #${prNumber} (${prevHead.slice(0, 7)}) is behind ${baseRef}; running gh pr update-branch`)
      adapter.updateBranch(prNumber)

      const updateDeadline = now() + updateTimeoutMs
      for (;;) {
        pr = adapter.viewPr(prNumber)
        if (pr.headRefOid && pr.headRefOid !== prevHead) break
        if (now() >= updateDeadline) {
          return {
            ok: false,
            action: 'refused',
            message: `PR #${prNumber} head did not advance after gh pr update-branch (still ${prevHead.slice(0, 7)})`,
            headRefOid: prevHead,
          }
        }
        await sleep(updatePollMs)
      }

      adapter.fetch(prNumber)
      const postUpdateStatic = checkStaticGuards({ pr, prNumber, baseBranch, coordinator, confirmNeedsResolved, fileExistsOnBase: adapter.fileExistsOnBase, listChangedFilesNoRenames: adapter.listChangedFilesNoRenames, findW2BackflowCommits: adapter.findW2BackflowCommits })
      if (postUpdateStatic) return postUpdateStatic

      // Verify the update-branch merge carried over verdicts (conflict-free); fail fast if not
      const postUpdateAccepted = collectAcceptedHeads(pr.headRefOid, baseRef, adapter)
      const postUpdateVerdicts = evaluateVerdicts(pr, postUpdateAccepted, { reviewerOverrides })
      if (!postUpdateVerdicts.ok) {
        return {
          ok: false,
          action: 'refused',
          message: `review gate failed after update-branch on ${pr.headRefOid.slice(0, 7)}: ${postUpdateVerdicts.reason}`,
          headRefOid: pr.headRefOid,
        }
      }
    }

    // (2) Wait for CI on targetHead (poll until green, red, or timeout)
    const targetHead = pr.headRefOid
    const ciDeadline = now() + ciTimeoutMs
    let lastCiStatus = ''
    for (;;) {
      if (String(pr.state ?? '').toUpperCase() !== 'OPEN') {
        return {
          ok: false,
          action: 'refused',
          message: `PR #${prNumber} became ${pr.state} while waiting for CI`,
          headRefOid: targetHead,
        }
      }
      if (pr.headRefOid !== targetHead) {
        return {
          ok: false,
          action: 'refused',
          message: `PR #${prNumber} head changed externally from ${targetHead.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)} while waiting for CI`,
          headRefOid: pr.headRefOid,
        }
      }

      const checkResult = evaluateChecks(pr.checks)
      if (checkResult.failed.length > 0) {
        return {
          ok: false,
          action: 'refused',
          message: `CI failed on ${targetHead.slice(0, 7)}: failed=[${checkResult.failed.join(', ')}]`,
          headRefOid: targetHead,
        }
      }
      if (checkResult.ok) {
        const pollHostAnn = checkSinglePrHostAnnotations(pr.checks, adapter)
        if (!pollHostAnn.ok) {
          return {
            ok: false,
            action: 'refused',
            message: `${pollHostAnn.reason} on ${targetHead.slice(0, 7)}`,
            headRefOid: targetHead,
          }
        }
        break
      }

      const statusLine = `[merge-train] PR #${prNumber} waiting for CI on ${targetHead.slice(0, 7)}: pending=[${checkResult.pending.join(', ')}] missing=[${checkResult.missing.join(', ')}]`
      if (now() >= ciDeadline) {
        return {
          ok: false,
          action: 'refused',
          message: `timed out after ${ciTimeoutMs} ms waiting for CI on ${targetHead.slice(0, 7)}: pending=[${checkResult.pending.join(', ')}] missing=[${checkResult.missing.join(', ')}]`,
          headRefOid: targetHead,
        }
      }
      if (statusLine !== lastCiStatus) {
        log(statusLine)
        lastCiStatus = statusLine
      }
      await sleep(ciPollMs)
      pr = adapter.viewPr(prNumber)
    }

    // (3) Final re-check of up-to-date, static guards, CI, and verdicts before merging
    adapter.fetch(prNumber)
    pr = adapter.viewPr(prNumber)
    const finalStaticFailure = checkStaticGuards({ pr, prNumber, baseBranch, coordinator, confirmNeedsResolved, fileExistsOnBase: adapter.fileExistsOnBase, listChangedFilesNoRenames: adapter.listChangedFilesNoRenames, findW2BackflowCommits: adapter.findW2BackflowCommits })
    if (finalStaticFailure) return finalStaticFailure

    if (pr.headRefOid !== targetHead) {
      return {
        ok: false,
        action: 'refused',
        message: `PR #${prNumber} head changed from ${targetHead.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)} before merge`,
        headRefOid: pr.headRefOid,
      }
    }
    if (!adapter.isAncestor(baseRef, pr.headRefOid)) {
      return {
        ok: false,
        action: 'refused',
        message: `PR #${prNumber} (${pr.headRefOid.slice(0, 7)}) fell behind ${baseRef} while waiting for CI`,
        headRefOid: pr.headRefOid,
      }
    }
    const finalChecks = evaluateChecks(pr.checks)
    if (!finalChecks.ok) {
      const parts = []
      if (finalChecks.failed.length > 0) parts.push(`failed=[${finalChecks.failed.join(', ')}]`)
      if (finalChecks.pending.length > 0) parts.push(`pending=[${finalChecks.pending.join(', ')}]`)
      if (finalChecks.missing.length > 0) parts.push(`missing=[${finalChecks.missing.join(', ')}]`)
      return {
        ok: false,
        action: 'refused',
        message: `checks not green on ${pr.headRefOid.slice(0, 7)}: ${parts.join('; ')}`,
        headRefOid: pr.headRefOid,
      }
    }

    const finalHostAnn = checkSinglePrHostAnnotations(pr.checks, adapter)
    if (!finalHostAnn.ok) {
      return {
        ok: false,
        action: 'refused',
        message: `${finalHostAnn.reason} on ${pr.headRefOid.slice(0, 7)}`,
        headRefOid: pr.headRefOid,
      }
    }

    const finalAccepted = collectAcceptedHeads(pr.headRefOid, baseRef, adapter)
    const finalVerdicts = evaluateVerdicts(pr, finalAccepted, { reviewerOverrides })
    if (!finalVerdicts.ok) {
      return {
        ok: false,
        action: 'refused',
        message: `review gate failed on ${pr.headRefOid.slice(0, 7)}: ${finalVerdicts.reason}`,
        headRefOid: pr.headRefOid,
      }
    }

    // (4) Merge with --match-head-commit
    adapter.mergePr(prNumber, pr.headRefOid)
    return {
      ok: true,
      action: 'merged',
      message: `merged #${prNumber} ${pr.headRefOid.slice(0, 7)}`,
      headRefOid: pr.headRefOid,
    }
  } finally {
    lock.release()
  }
}
