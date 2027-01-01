/**
 * Persistent queue and coordinator priority-file management for the merge-train daemon
 * (`~/.local/share/conductable/merge-train/`).
 *
 * - Lanes enqueue PRs with `node tools/merge-pr/cli.mjs enqueue <N>` (or coordinator with `--coordinator`).
 * - Queue files live under `<trainDir>/queue/pr-<N>.json`.
 * - Coordinator priority file `<trainDir>/priority.txt` lists PR numbers (one per line, top first;
 *   comments `#...` and blank lines ignored; optional `#` prefix allowed). Unlisted PRs follow in
 *   exact enqueue order.
 *
 * Zero external dependencies.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_TRAIN_DATA_DIR = join(homedir(), '.local', 'share', 'conductable', 'merge-train')
export const DEFAULT_TRAIN_OFF_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'OFF')
export const DEFAULT_TRAIN_LOG_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'train-daemon.log')
export const DEFAULT_PRIORITY_FILE = join(DEFAULT_TRAIN_DATA_DIR, 'priority.txt')

const ENTRY_KIND = 'conductable-merge-train-entry/v1'
const ENTRY_FILE_RE = /^pr-(\d+)\.json$/
let nextLocalSeq = 0

/**
 * @typedef {{
 *   kind: string,
 *   prNumber: number,
 *   coordinator: boolean,
 *   confirmNeedsResolved: boolean,
 *   enqueuedAt: string,
 *   enqueuedAtMs: number,
 *   enqueuedSeq: number,
 * }} QueueEntry
 */

/** @param {string} trainDir */
export function queueDirFor(trainDir = DEFAULT_TRAIN_DATA_DIR) {
  return join(trainDir, 'queue')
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
  coordinator = false,
  confirmNeedsResolved = false,
  trainDir = DEFAULT_TRAIN_DATA_DIR,
  now = Date.now,
}) {
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new RangeError(`Invalid PR number: ${prNumber}`)
  }
  const qDir = queueDirFor(trainDir)
  mkdirSync(qDir, { recursive: true })
  const filePath = join(qDir, `pr-${prNumber}.json`)

  let existing = null
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      if (isQueueEntry(parsed)) existing = parsed
    } catch {
      existing = null
    }
  }

  const nowMs = now()
  /** @type {QueueEntry} */
  const entry = {
    kind: ENTRY_KIND,
    prNumber,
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
 * Removes PR `<prNumber>` from `<trainDir>/queue/`. Returns true if it was present.
 * @param {{ prNumber: number, trainDir?: string }} opts
 * @returns {boolean}
 */
export function dequeuePr({ prNumber, trainDir = DEFAULT_TRAIN_DATA_DIR }) {
  const filePath = join(queueDirFor(trainDir), `pr-${prNumber}.json`)
  try {
    unlinkSync(filePath)
    return true
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return false
    throw err
  }
}

/**
 * Lists all valid queued entries in enqueue order (`enqueuedAtMs`, `enqueuedSeq`, `prNumber`).
 * @param {string} [trainDir]
 * @returns {QueueEntry[]}
 */
export function listQueuedEntries(trainDir = DEFAULT_TRAIN_DATA_DIR) {
  const qDir = queueDirFor(trainDir)
  let names
  try {
    names = readdirSync(qDir)
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return []
    throw err
  }
  /** @type {QueueEntry[]} */
  const entries = []
  for (const name of names) {
    if (!ENTRY_FILE_RE.test(name)) continue
    try {
      const parsed = JSON.parse(readFileSync(join(qDir, name), 'utf8'))
      if (isQueueEntry(parsed)) entries.push(parsed)
    } catch {
      // Ignore corrupt or concurrently-unlinked files
    }
  }
  return entries.toSorted(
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
