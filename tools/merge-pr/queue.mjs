/**
 * Persistent per-base queue and coordinator priority-file management for the merge-train daemon
 * (`~/.local/share/conductable/merge-train/`, owner decision D310).
 *
 * - Lanes enqueue PRs with `node tools/merge-pr/cli.mjs enqueue <N> [--base integration/m2|integration/w2]`
 *   (or coordinator with `--coordinator`).
 * - Queue files live under `<trainDir>/queue/<baseSlug>/pr-<N>.json` (with legacy flat
 *   `<trainDir>/queue/pr-<N>.json` read and preserved for `integration/m2`).
 * - Coordinator priority files resolve `<trainDir>/priority-<baseSlug>.txt` ->
 *   `<trainDir>/priority-<short>.txt` -> legacy `<trainDir>/priority.txt` (`integration/m2` only).
 *
 * Zero external dependencies.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AUTHORIZED_BASES, baseSlug, isAuthorizedBase, M2_BASE } from './index.mjs'

export const DEFAULT_TRAIN_DATA_DIR = join(homedir(), '.local', 'share', 'conductable', 'merge-train')
export const DEFAULT_TRAIN_OFF_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'OFF')
export const DEFAULT_TRAIN_LOG_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'train-daemon.log')
export const DEFAULT_PRIORITY_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'priority.txt')
export const DEFAULT_REVIEWER_OVERRIDES_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'reviewer-overrides.txt')

const KNOWN_REVIEWER_HANDLES = new Set(['dsh-codex-review2', 'dsh-codex-review3', 'dsh-codex-review4', 'dsh-claude-review'])
const OVERRIDE_LINE_RE = /^#?(\d+)\s+replace=([^\s#]+)\s+with=([^\s#]+)$/

const ENTRY_KIND = 'conductable-merge-train-entry/v1'
const ENTRY_FILE_RE = /^pr-(\d+)\.json$/
let nextLocalSeq = 0

/**
 * @typedef {{
 *   kind: string,
 *   prNumber: number,
 *   baseBranch?: string,
 *   coordinator: boolean,
 *   confirmNeedsResolved: boolean,
 *   enqueuedAt: string,
 *   enqueuedAtMs: number,
 *   enqueuedSeq: number,
 * }} QueueEntry
 */

/** @param {string} [trainDir] @param {string} [baseBranch] */
export function queueDirFor(trainDir = DEFAULT_TRAIN_DATA_DIR, baseBranch) {
  if (!baseBranch) return join(trainDir, 'queue')
  if (!isAuthorizedBase(baseBranch)) {
    throw new RangeError(`Unauthorized base branch for queue: ${baseBranch} (allowed: ${AUTHORIZED_BASES.join(', ')})`)
  }
  return join(trainDir, 'queue', baseSlug(baseBranch))
}

/**
 * Resolves the priority file path for `baseBranch`, checking:
 *   1. `priority-<baseSlug>.txt` (e.g. `priority-integration-m2.txt`, `priority-integration-w2.txt`)
 *   2. `priority-<shortName>.txt` (e.g. `priority-m2.txt`, `priority-w2.txt`)
 *   3. Legacy `priority.txt` for `integration/m2` only.
 * @param {string} trainDir
 * @param {string} baseBranch
 * @returns {string}
 */
export function resolvePriorityFileForBase(trainDir = DEFAULT_TRAIN_DATA_DIR, baseBranch = M2_BASE) {
  if (!isAuthorizedBase(baseBranch)) {
    throw new RangeError(`Unauthorized base branch for priority file: ${baseBranch} (allowed: ${AUTHORIZED_BASES.join(', ')})`)
  }
  const slugPath = join(trainDir, `priority-${baseSlug(baseBranch)}.txt`)
  if (existsSync(slugPath)) return slugPath
  if (baseBranch.startsWith('integration/')) {
    const shortPath = join(trainDir, `priority-${baseBranch.slice('integration/'.length)}.txt`)
    if (existsSync(shortPath)) return shortPath
  }
  if (baseBranch === M2_BASE) {
    const legacyPath = join(trainDir, 'priority.txt')
    if (existsSync(legacyPath)) return legacyPath
  }
  return slugPath
}

/** @param {unknown} value @returns {value is QueueEntry} */
function isQueueEntry(value) {
  if (typeof value !== 'object' || value === null) return false
  const e = /** @type {Record<string, unknown>} */ (value)
  return (
    e.kind === ENTRY_KIND &&
    Number.isInteger(e.prNumber) &&
    /** @type {number} */ (e.prNumber) > 0 &&
    typeof e.coordinator === 'boolean' &&
    typeof e.confirmNeedsResolved === 'boolean' &&
    typeof e.enqueuedAt === 'string' &&
    typeof e.enqueuedAtMs === 'number' &&
    typeof e.enqueuedSeq === 'number'
  )
}

/**
 * Enqueues PR `<prNumber>` into `<trainDir>/queue/pr-<N>.json`.
 * Preserves original enqueue timestamp/sequence if the PR is already queued.
 * @param {{
 *   prNumber: number,
 *   coordinator?: boolean,
 *   confirmNeedsResolved?: boolean,
 *   trainDir?: string,
 *   now?: () => number,
 * }} opts
 * @returns {QueueEntry}
 */
export function enqueuePr({
  prNumber,
  baseBranch = M2_BASE,
  coordinator = false,
  confirmNeedsResolved = false,
  trainDir = DEFAULT_TRAIN_DATA_DIR,
  now = Date.now,
}) {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new RangeError(`Invalid PR number: ${prNumber}`)
  }
  if (!isAuthorizedBase(baseBranch)) {
    throw new RangeError(`Unauthorized base branch: ${baseBranch} (allowed: ${AUTHORIZED_BASES.join(', ')})`)
  }
  const qDir = queueDirFor(trainDir, baseBranch)
  mkdirSync(qDir, { recursive: true })
  const filePath = join(qDir, `pr-${prNumber}.json`)

  let existing = null
  const legacyPath = baseBranch === M2_BASE ? join(queueDirFor(trainDir), `pr-${prNumber}.json`) : null
  for (const candidate of [filePath, ...(legacyPath ? [legacyPath] : [])]) {
    if (!existsSync(candidate)) continue
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
      if (isQueueEntry(parsed)) {
        existing = parsed
        break
      }
    } catch {
      // Ignore corrupt entry and continue
    }
  }

  const nowMs = now()
  /** @type {QueueEntry} */
  const entry = {
    kind: ENTRY_KIND,
    prNumber,
    baseBranch,
    coordinator: Boolean(coordinator || existing?.coordinator),
    confirmNeedsResolved: Boolean(confirmNeedsResolved || existing?.confirmNeedsResolved),
    enqueuedAt: existing?.enqueuedAt ?? new Date(nowMs).toISOString(),
    enqueuedAtMs: existing?.enqueuedAtMs ?? nowMs,
    enqueuedSeq: existing?.enqueuedSeq ?? (nextLocalSeq += 1),
  }
  writeFileSync(filePath, `${JSON.stringify(entry, null, 2)}\n`)
  return entry
}

/**
 * Removes PR `<prNumber>` from the per-base queue (and legacy flat queue for `integration/m2`,
 * or all authorized bases when `baseBranch` is omitted). Returns true if any entry was removed.
 * @param {{ prNumber: number, baseBranch?: string, trainDir?: string }} opts
 * @returns {boolean}
 */
export function dequeuePr({ prNumber, baseBranch, trainDir = DEFAULT_TRAIN_DATA_DIR }) {
  const candidates = []
  if (baseBranch) {
    candidates.push(join(queueDirFor(trainDir, baseBranch), `pr-${prNumber}.json`))
    if (baseBranch === M2_BASE) candidates.push(join(queueDirFor(trainDir), `pr-${prNumber}.json`))
  } else {
    for (const base of AUTHORIZED_BASES) {
      candidates.push(join(queueDirFor(trainDir, base), `pr-${prNumber}.json`))
    }
    candidates.push(join(queueDirFor(trainDir), `pr-${prNumber}.json`))
  }
  let removed = false
  for (const filePath of candidates) {
    try {
      unlinkSync(filePath)
      removed = true
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') throw err
    }
  }
  return removed
}

/**
 * Reads valid queue entries from a single directory.
 * @param {string} dir
 * @param {string} defaultBase
 * @returns {QueueEntry[]}
 */
function readQueueDir(dir, defaultBase) {
  let names
  try {
    names = readdirSync(dir)
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return []
    throw err
  }
  /** @type {QueueEntry[]} */
  const entries = []
  for (const name of names) {
    if (!ENTRY_FILE_RE.test(name)) continue
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'))
      if (isQueueEntry(parsed)) entries.push({ ...parsed, baseBranch: parsed.baseBranch ?? defaultBase })
    } catch {
      // Ignore corrupt or concurrently-unlinked files
    }
  }
  return entries
}

/**
 * Lists all valid queued entries for `baseBranch` (defaults to `integration/m2`, including
 * legacy flat `queue/pr-<N>.json` files for backwards compatibility) in enqueue order.
 * @param {string} [trainDir]
 * @param {string} [baseBranch]
 * @returns {QueueEntry[]}
 */
export function listQueuedEntries(trainDir = DEFAULT_TRAIN_DATA_DIR, baseBranch = M2_BASE) {
  const byPr = new Map()
  if (baseBranch === M2_BASE) {
    for (const entry of readQueueDir(queueDirFor(trainDir), M2_BASE)) {
      byPr.set(entry.prNumber, entry)
    }
  }
  for (const entry of readQueueDir(queueDirFor(trainDir, baseBranch), baseBranch)) {
    byPr.set(entry.prNumber, entry)
  }
  return [...byPr.values()].toSorted(
    (a, b) => a.enqueuedAtMs - b.enqueuedAtMs || a.enqueuedSeq - b.enqueuedSeq || a.prNumber - b.prNumber,
  )
}

/**
 * Reads coordinator priority config from `priority.txt`:
 * - PR numbers (one per line, top first; blank lines and `#` comments ignored; optional `#` prefix allowed).
 * - Optional directive line `allow-host-skip` permitting the merge train to merge batches whose
 *   `host` check carried a `host skipped` warning annotation (NOT_VERIFIED).
 * @param {string} [priorityFile]
 * @returns {{ priorityNumbers: number[], allowHostSkip: boolean }}
 */
export function readPriorityConfig(priorityFile = DEFAULT_PRIORITY_FILE) {
  if (!existsSync(priorityFile)) return { priorityNumbers: [], allowHostSkip: false }
  const raw = readFileSync(priorityFile, 'utf8')
  const seen = new Set()
  const priorityNumbers = []
  let allowHostSkip = false
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const withoutComment = /^#\d+\b/.test(trimmed)
      ? trimmed.replace(/\s+#.*$/, '').trim()
      : trimmed.replace(/#.*$/, '').trim()
    if (!withoutComment) continue
    if (withoutComment.toLowerCase() === 'allow-host-skip') {
      allowHostSkip = true
      continue
    }
    const match = /^#?(\d+)$/.exec(withoutComment)
    if (!match) continue
    const num = Number(match[1])
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num)
      priorityNumbers.push(num)
    }
  }
  return { priorityNumbers, allowHostSkip }
}

/**
 * Reads coordinator priority PR numbers from `priority.txt` (one PR number per line, top first).
 * @param {string} [priorityFile]
 * @returns {number[]}
 */
export function readPriorityList(priorityFile = DEFAULT_PRIORITY_FILE) {
  return readPriorityConfig(priorityFile).priorityNumbers
}

/**
 * Orders queued entries by coordinator `priorityNumbers` (top first), with any unlisted
 * queued entries following in their exact enqueue order.
 * @param {readonly QueueEntry[]} entries
 * @param {readonly number[]} priorityNumbers
 * @returns {QueueEntry[]}
 */
export function orderQueuedEntries(entries, priorityNumbers) {
  const byEnqueue = [...entries].toSorted(
    (a, b) => a.enqueuedAtMs - b.enqueuedAtMs || a.enqueuedSeq - b.enqueuedSeq || a.prNumber - b.prNumber,
  )
  const byNumber = new Map(byEnqueue.map((e) => [e.prNumber, e]))
  /** @type {QueueEntry[]} */
  const result = []
  const placed = new Set()

  for (const num of priorityNumbers) {
    const entry = byNumber.get(num)
    if (entry && !placed.has(num)) {
      result.push(entry)
      placed.add(num)
    }
  }
  for (const entry of byEnqueue) {
    if (!placed.has(entry.prNumber)) {
      result.push(entry)
      placed.add(entry.prNumber)
    }
  }
  return result
}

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
