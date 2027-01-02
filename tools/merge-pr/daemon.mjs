/**
 * Launchd-driven merge-train daemon cycle (`tools/merge-pr/daemon.mjs`, owner decision D310).
 *
 * Invoked every 3 minutes by `dev.conductable.merge-train` (StartInterval=180):
 *   1. If `<trainDir>/OFF` exists, exits as a complete no-op.
 *   2. Processes allowlisted bases in strict order: `integration/m2` first, then forward-syncs
 *      `integration/m2` -> `integration/w2` with a merge commit (no auto-resolve; alarms coordinator
 *      on conflict), then processes `integration/w2`.
 *   3. Each base uses its own queue (`<trainDir>/queue/<baseSlug>/pr-<N>.json`, plus legacy flat
 *      `queue/pr-<N>.json` for `integration/m2`) and priority file (`priority-<baseSlug>.txt`,
 *      with `priority-<short>.txt` and legacy `priority.txt` fallback for `integration/m2`).
 *   4. Appends structured JSON lines to `<trainDir>/train-daemon.log`.
 *
 * Zero external dependencies; no LLM calls.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLiveBatchAdapter, isAllowHostSkipPermitted, runBatchMergeTrain } from './batch.mjs'
import { AUTHORIZED_BASES, isAuthorizedBase, M2_BASE, W2_BASE } from './index.mjs'
import {
  DEFAULT_TRAIN_DATA_DIR,
  dequeuePr,
  listQueuedEntries,
  orderQueuedEntries,
  readPriorityConfig,
  resolvePriorityFileForBase,
} from './queue.mjs'
import { acquireTrainLock, DEFAULT_TRAIN_LOCK_DIR } from './train-lock.mjs'

/** @param {string} logFile @param {Record<string, unknown>} record */
function appendLog(logFile, record) {
  mkdirSync(dirname(logFile), { recursive: true })
  appendFileSync(logFile, `${JSON.stringify(record)}\n`)
}

/** @param {string} stateFile */
function loadForwardSyncState(stateFile) {
  if (!existsSync(stateFile)) return { lastAlarmKey: null, lastAlarmAt: 0 }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
    return {
      lastAlarmKey: typeof parsed?.lastAlarmKey === 'string' ? parsed.lastAlarmKey : null,
      lastAlarmAt: typeof parsed?.lastAlarmAt === 'number' ? parsed.lastAlarmAt : 0,
    }
  } catch {
    return { lastAlarmKey: null, lastAlarmAt: 0 }
  }
}

/** @param {string} stateFile @param {{ lastAlarmKey: string | null, lastAlarmAt: number }} state */
function saveForwardSyncState(stateFile, state) {
  mkdirSync(dirname(stateFile), { recursive: true })
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

const FORWARD_SYNC_ALARM_COOLDOWN_MS = 30 * 60_000

/**
 * Forward-syncs `integration/m2` into `integration/w2` with a merge commit while holding the
 * machine-wide merge-train lock. Never auto-resolves conflicts: alarms the coordinator instead.
 *
 * @param {{
 *   dryRun?: boolean,
 *   repo?: string,
 *   repoRoot?: string,
 *   trainDir?: string,
 *   lockDir?: string,
 *   lockTimeoutMs?: number,
 *   lockPollMs?: number,
 *   coordinatorSession?: string | null,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (msg: string) => void,
 *   acquireLock?: typeof acquireTrainLock,
 *   adapter?: any,
 * }} [options]
 */
export async function runForwardSyncCycle(options = {}) {
  const trainDir = options.trainDir ?? process.env.CONDUCTABLE_MERGE_TRAIN_DIR ?? DEFAULT_TRAIN_DATA_DIR
  const dryRun = options.dryRun === true
  const repo = options.repo ?? 'windingwind/conductable'
  const lockDir = options.lockDir ?? process.env.CONDUCTABLE_MERGE_TRAIN_LOCK ?? DEFAULT_TRAIN_LOCK_DIR
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)))
  const log = options.log ?? ((msg) => console.error(msg))
  const acquireLock = options.acquireLock ?? acquireTrainLock
  const coordinatorSession =
    options.coordinatorSession === undefined
      ? (process.env['CONDUCTABLE_COORDINATOR_SESSION']?.trim() || null)
      : options.coordinatorSession
  const adapter =
    options.adapter ?? createLiveBatchAdapter({ repo, baseBranch: W2_BASE, repoRoot: options.repoRoot, trainDir })

  if (typeof adapter.forwardSyncBranch !== 'function') {
    return { status: 'skipped', reason: 'adapter does not implement forwardSyncBranch' }
  }

  const lock = await acquireLock({
    label: `forward-sync ${M2_BASE} -> ${W2_BASE}`,
    lockDir,
    timeoutMs: options.lockTimeoutMs ?? 90 * 60_000,
    pollMs: options.lockPollMs ?? 5_000,
    now,
    sleep,
    log,
  })
  try {
    const syncRes = adapter.forwardSyncBranch({ fromBranch: M2_BASE, toBranch: W2_BASE, dryRun })
    if (syncRes.status === 'conflict') {
      const stateFile = join(trainDir, 'forward-sync-state.json')
      const state = loadForwardSyncState(stateFile)
      const alarmKey = `${syncRes.fromSha}:${syncRes.toSha}`
      const nowMs = now()
      const shouldAlarm =
        state.lastAlarmKey !== alarmKey || nowMs - state.lastAlarmAt >= FORWARD_SYNC_ALARM_COOLDOWN_MS
      let alarmed = false
      if (!dryRun && shouldAlarm && coordinatorSession && typeof adapter.notifyLane === 'function') {
        const msg = `Alert: forward-sync merge ${M2_BASE} (${String(syncRes.fromSha ?? '').slice(0, 7)}) -> ${W2_BASE} (${String(syncRes.toSha ?? '').slice(0, 7)}) conflicted on [${(syncRes.conflictFiles ?? []).join(', ') || 'unknown files'}]. No auto-resolve performed; manual resolution required.`
        try {
          adapter.notifyLane(coordinatorSession, msg)
          alarmed = true
          saveForwardSyncState(stateFile, { lastAlarmKey: alarmKey, lastAlarmAt: nowMs })
        } catch (err) {
          log(`[merge-train] warning: failed to alarm coordinator: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      return { ...syncRes, alarmed }
    }
    return syncRes
  } finally {
    lock.release()
  }
}

/**
 * Executes one merge-train daemon cycle across allowlisted bases (`integration/m2` first,
 * then forward-sync `integration/m2` -> `integration/w2`, then `integration/w2`).
 * @param {{
 *   dryRun?: boolean,
 *   repo?: string,
 *   repoRoot?: string,
 *   baseBranch?: string,
 *   baseBranches?: readonly string[],
 *   skipForwardSync?: boolean,
 *   trainDir?: string,
 *   offFile?: string,
 *   priorityFile?: string,
 *   logFile?: string,
 *   lockDir?: string,
 *   coordinatorSession?: string | null,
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
 *   adapterForBase?: (baseBranch: string) => any,
 * }} [options]
 */
export async function runTrainDaemonCycle(options = {}) {
  const trainDir = options.trainDir ?? process.env.CONDUCTABLE_MERGE_TRAIN_DIR ?? DEFAULT_TRAIN_DATA_DIR
  const offFile = options.offFile ?? join(trainDir, 'OFF')
  const logFile = options.logFile ?? join(trainDir, 'train-daemon.log')
  const dryRun = options.dryRun === true
  const now = options.now ?? Date.now
  const timestamp = new Date(now()).toISOString()

  // Determine bases to process, always enforcing the allowlist (never `main`) and keeping integration/m2 first
  const requestedBases = options.baseBranches
    ? [...options.baseBranches]
    : options.baseBranch
      ? [options.baseBranch]
      : [...AUTHORIZED_BASES]
  for (const b of requestedBases) {
    if (!isAuthorizedBase(b)) {
      throw new RangeError(`Unauthorized base branch for merge-train daemon: ${b} (allowed: ${AUTHORIZED_BASES.join(', ')})`)
    }
  }
  const orderedBases = AUTHORIZED_BASES.filter((b) => requestedBases.includes(b))

  if (existsSync(offFile)) {
    if (!dryRun) {
      appendLog(logFile, { timestamp, dryRun: false, action: 'noop', status: 'off', offFile })
    }
    return { timestamp, dryRun, off: true, queued: [], merged: [], evicted: [], skipped: [], byBase: {}, message: 'train daemon OFF' }
  }

  /** @type {Record<string, any>} */
  const byBase = {}
  const allQueued = []
  const allMerged = []
  const allEvicted = []
  const allSkipped = []
  let forwardSync = null
  let anyBatchOk = true

  const runBaseBatch = async (baseBranch) => {
    const rawEntries = listQueuedEntries(trainDir, baseBranch)
    const priorityFile =
      options.priorityFile && orderedBases.length === 1
        ? options.priorityFile
        : resolvePriorityFileForBase(trainDir, baseBranch)
    const { priorityNumbers, allowHostSkip } = readPriorityConfig(priorityFile)
    const orderedEntries = orderQueuedEntries(rawEntries, priorityNumbers)

    if (orderedEntries.length === 0) {
      byBase[baseBranch] = { ok: true, queued: [], merged: [], evicted: [], skipped: [], message: 'queue empty' }
      return
    }

    const prNumbers = orderedEntries.map((e) => e.prNumber)
    const prOptionsByNumber = new Map(
      orderedEntries.map((e) => [
        e.prNumber,
        { coordinator: e.coordinator, confirmNeedsResolved: e.confirmNeedsResolved },
      ]),
    )
    const baseAdapter =
      typeof options.adapterForBase === 'function' ? options.adapterForBase(baseBranch) : options.adapter

    const result = await runBatchMergeTrain({
      ...options,
      baseBranch,
      adapter: baseAdapter,
      trainDir,
      allowHostSkip: Boolean(options.allowHostSkip ?? allowHostSkip) && isAllowHostSkipPermitted(baseBranch),
      prNumbers,
      prOptionsByNumber,
      onMerged(pr) {
        if (!dryRun) dequeuePr({ prNumber: pr.number, baseBranch, trainDir })
      },
      onEvicted(pr) {
        if (!dryRun) dequeuePr({ prNumber: pr.number, baseBranch, trainDir })
      },
    })

    if (!dryRun) {
      for (const s of result.skipped ?? []) {
        if (/is (?:MERGED|CLOSED), not OPEN/i.test(String(s.reason ?? ''))) {
          dequeuePr({ prNumber: s.number, baseBranch, trainDir })
        }
      }
      appendLog(logFile, {
        timestamp,
        dryRun: false,
        action: 'batch',
        baseBranch,
        ok: result.ok,
        queued: prNumbers,
        merged: result.merged,
        evicted: result.evicted,
        skipped: result.skipped,
        ...(result.appliedReviewerOverrides?.length
          ? { appliedReviewerOverrides: result.appliedReviewerOverrides }
          : {}),
        ...(result.reviewerOverrideWarnings?.length
          ? { reviewerOverrideWarnings: result.reviewerOverrideWarnings }
          : {}),
        message: result.message,
      })
    }

    byBase[baseBranch] = { queued: prNumbers, ...result }
    allQueued.push(...prNumbers)
    allMerged.push(...(result.merged ?? []))
    allEvicted.push(...(result.evicted ?? []))
    allSkipped.push(...(result.skipped ?? []))
    if (!result.ok) anyBatchOk = false
  }

  // 1. Always batch integration/m2 first
  if (orderedBases.includes(M2_BASE)) {
    await runBaseBatch(M2_BASE)
  }

  // 2. Forward-sync integration/m2 -> integration/w2 whenever both bases are active
  if (!options.skipForwardSync && orderedBases.includes(M2_BASE) && orderedBases.includes(W2_BASE)) {
    const syncAdapter =
      typeof options.adapterForBase === 'function' ? options.adapterForBase(W2_BASE) : options.adapter
    forwardSync = await runForwardSyncCycle({
      ...options,
      trainDir,
      adapter: syncAdapter,
    })
    if (!dryRun && forwardSync && forwardSync.status !== 'up-to-date' && forwardSync.status !== 'skipped') {
      appendLog(logFile, {
        timestamp,
        dryRun: false,
        action: 'forward-sync',
        ...forwardSync,
      })
    }
  }

  // 3. Batch integration/w2 next — UNLESS forward-sync did not succeed (hold W2, preserve queue)
  const FORWARD_SYNC_OK_STATUSES = new Set(['up-to-date', 'synced', 'dry-run-sync', 'skipped'])
  if (orderedBases.includes(W2_BASE)) {
    if (forwardSync && !FORWARD_SYNC_OK_STATUSES.has(forwardSync.status)) {
      const heldQueued = listQueuedEntries(trainDir, W2_BASE).map((e) => e.prNumber)
      byBase[W2_BASE] = {
        ok: false,
        held: true,
        queued: heldQueued,
        merged: [],
        evicted: [],
        skipped: [],
        message: `held: forward-sync ${forwardSync.status} (${forwardSync.reason ?? 'manual resolution required'})`,
      }
      allQueued.push(...heldQueued)
      anyBatchOk = false
    } else {
      await runBaseBatch(W2_BASE)
    }
  }

  if (allQueued.length === 0 && anyBatchOk) {
    if (!dryRun) {
      appendLog(logFile, { timestamp, dryRun: false, action: 'noop', status: 'idle', queuedCount: 0, forwardSync })
    }
    return {
      timestamp,
      dryRun,
      off: false,
      ok: true,
      queued: [],
      merged: [],
      evicted: [],
      skipped: [],
      byBase,
      forwardSync,
      message: 'queue empty',
    }
  }

  return {
    timestamp,
    dryRun,
    off: false,
    ok: anyBatchOk,
    queued: allQueued,
    merged: allMerged,
    evicted: allEvicted,
    skipped: allSkipped,
    byBase,
    forwardSync,
    message: orderedBases.map((b) => `${b}: ${byBase[b]?.message ?? 'idle'}`).join('; '),
  }
}
