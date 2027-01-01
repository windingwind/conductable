/**
 * Launchd-driven merge-train daemon cycle (`tools/merge-pr/daemon.mjs`).
 *
 * Invoked every 3 minutes by `dev.conductable.merge-train` (StartInterval=180):
 *   1. If `<trainDir>/OFF` exists, exits as a complete no-op.
 *   2. Reads queued PRs from `<trainDir>/queue/pr-<N>.json` and orders them using
 *      `<trainDir>/priority.txt` (top first; unlisted PRs follow in enqueue order).
 *   3. Runs `runBatchMergeTrain` with per-PR `coordinator`/`confirmNeedsResolved` flags,
 *      automatically dequeuing merged and evicted PRs (and also dequeuing any PR that is
 *      already MERGED or CLOSED on GitHub).
 *   4. Appends structured JSON lines to `<trainDir>/train-daemon.log`.
 *
 * Zero external dependencies; no LLM calls.
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runBatchMergeTrain } from './batch.mjs'
import {
  DEFAULT_TRAIN_DATA_DIR,
  dequeuePr,
  listQueuedEntries,
  orderQueuedEntries,
  readPriorityConfig,
} from './queue.mjs'

/** @param {string} logFile @param {Record<string, unknown>} record */
function appendLog(logFile, record) {
  mkdirSync(dirname(logFile), { recursive: true })
  appendFileSync(logFile, `${JSON.stringify(record)}\n`)
}

/**
 * Executes one merge-train daemon cycle.
 * @param {{
 *   dryRun?: boolean,
 *   repo?: string,
 *   repoRoot?: string,
 *   baseBranch?: string,
 *   trainDir?: string,
 *   offFile?: string,
 *   priorityFile?: string,
 *   logFile?: string,
 *   lockDir?: string,
 *   ciTimeoutMs?: number,
 *   ciPollMs?: number,
 *   lockTimeoutMs?: number,
 *   lockPollMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (msg: string) => void,
 *   makeBatchId?: () => string,
 *   acquireLock?: any,
 *   adapter?: any,
 * }} [options]
 */
export async function runTrainDaemonCycle(options = {}) {
  const trainDir = options.trainDir ?? process.env.CONDUCTABLE_MERGE_TRAIN_DIR ?? DEFAULT_TRAIN_DATA_DIR
  const offFile = options.offFile ?? join(trainDir, 'OFF')
  const priorityFile = options.priorityFile ?? join(trainDir, 'priority.txt')
  const logFile = options.logFile ?? join(trainDir, 'train-daemon.log')
  const dryRun = options.dryRun === true
  const now = options.now ?? Date.now
  const timestamp = new Date(now()).toISOString()

  if (existsSync(offFile)) {
    if (!dryRun) {
      appendLog(logFile, { timestamp, dryRun: false, action: 'noop', status: 'off', offFile })
    }
    return { timestamp, dryRun, off: true, queued: [], merged: [], evicted: [], skipped: [], message: 'train daemon OFF' }
  }

  const rawEntries = listQueuedEntries(trainDir)
  const { priorityNumbers, allowHostSkip } = readPriorityConfig(priorityFile)
  const orderedEntries = orderQueuedEntries(rawEntries, priorityNumbers)

  if (orderedEntries.length === 0) {
    if (!dryRun) {
      appendLog(logFile, { timestamp, dryRun: false, action: 'noop', status: 'idle', queuedCount: 0 })
    }
    return { timestamp, dryRun, off: false, queued: [], merged: [], evicted: [], skipped: [], message: 'queue empty' }
  }

  const prNumbers = orderedEntries.map((e) => e.prNumber)
  const prOptionsByNumber = new Map(
    orderedEntries.map((e) => [
      e.prNumber,
      { coordinator: e.coordinator, confirmNeedsResolved: e.confirmNeedsResolved },
    ]),
  )

  const result = await runBatchMergeTrain({
    ...options,
    trainDir,
    allowHostSkip: Boolean(options.allowHostSkip ?? allowHostSkip),
    prNumbers,
    prOptionsByNumber,
    onMerged(pr) {
      if (!dryRun) dequeuePr({ prNumber: pr.number, trainDir })
    },
    onEvicted(pr) {
      if (!dryRun) dequeuePr({ prNumber: pr.number, trainDir })
    },
  })

  // Clean up any queued PR that is already MERGED or CLOSED
  if (!dryRun) {
    for (const s of result.skipped ?? []) {
      if (/is (?:MERGED|CLOSED), not OPEN/i.test(String(s.reason ?? ''))) {
        dequeuePr({ prNumber: s.number, trainDir })
      }
    }
    appendLog(logFile, {
      timestamp,
      dryRun: false,
      action: 'batch',
      ok: result.ok,
      queued: prNumbers,
      merged: result.merged,
      evicted: result.evicted,
      skipped: result.skipped,
      message: result.message,
    })
  }

  return {
    timestamp,
    dryRun,
    off: false,
    queued: prNumbers,
    ...result,
  }
}
