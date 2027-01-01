/**
 * Machine-wide lock for suites that start real DSH hosts or real provider processes (host, probes,
 * real smoke, install). The self-hosted CI runner and every lane share one Mac; parallel real-host runs
 * under memory pressure made graceful shutdowns miss their deadline (SIGKILL) and failed unrelated PRs.
 * Deterministic suites do not take the lock and stay parallel.
 *
 * Mechanism: an atomic `mkdir` of the lock directory (macOS ships no flock(1)); `owner.json` inside
 * records pid, label and start time. A lock whose owner pid no longer exists is stale and is taken
 * over, so a killed run (e.g. a cancelled CI job) cannot block the machine. Trade-offs, recorded in
 * docs/assumptions.md A-15: pid reuse can keep a stale lock until the timeout; two waiters that
 * detect the same stale owner at the same instant are separated by re-reading the owner right before
 * takeover, which narrows but does not remove that window. Same-UID processes are trusted (AGENTS.md).
 */
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_LOCK_DIR = join(homedir(), '.local', 'share', 'conductable', 'host-suite.lock')
const OWNER_FILE = 'owner.json'
/** A lock directory without an owner file older than this is a crashed acquisition. */
const ORPHAN_GRACE_MS = 30_000

/** @param {number} pid */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
  }
}

/**
 * @param {string} lockDir
 * @returns {{ pid: number, label: string, startedAt: string } | undefined}
 */
function readOwner(lockDir) {
  try {
    return JSON.parse(readFileSync(join(lockDir, OWNER_FILE), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Waits until the lock is free, takes it and returns a release function (idempotent; removes the
 * lock only while this process still owns it).
 * @param {{
 *   label: string,
 *   lockDir?: string,
 *   timeoutMs?: number,
 *   pollMs?: number,
 *   pid?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   isAlive?: (pid: number) => boolean,
 *   log?: (message: string) => void,
 * }} options
 * @returns {Promise<() => void>}
 */
export async function acquireHostLock({
  label,
  lockDir = process.env.CONDUCTABLE_HOST_LOCK || DEFAULT_LOCK_DIR,
  timeoutMs = 60 * 60_000,
  pollMs = 2_000,
  pid = process.pid,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  isAlive = isProcessAlive,
  log = message => console.error(message),
}) {
  mkdirSync(dirname(lockDir), { recursive: true })
  const deadline = now() + timeoutMs
  let lastHolder = ''
  for (;;) {
    try {
      mkdirSync(lockDir)
      const owner = { pid, label, startedAt: new Date(now()).toISOString() }
      writeFileSync(join(lockDir, OWNER_FILE), JSON.stringify(owner))
      let released = false
      return () => {
        if (released) return
        released = true
        if (readOwner(lockDir)?.pid === pid) rmSync(lockDir, { recursive: true, force: true })
      }
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error
    }
    const owner = readOwner(lockDir)
    if (owner ? !isAlive(owner.pid) : isOrphan(lockDir, now)) {
      // Re-read right before takeover so a waiter that already replaced the stale owner is kept.
      const current = readOwner(lockDir)
      if (current?.pid === owner?.pid && current?.startedAt === owner?.startedAt) {
        log(`[host-lock] removing stale lock ${owner ? `of pid ${owner.pid} (${owner.label})` : '(no owner)'}`)
        rmSync(lockDir, { recursive: true, force: true })
      }
      continue
    }
    const holder = owner ? `pid ${owner.pid} (${owner.label}, since ${owner.startedAt})` : 'an acquiring process'
    if (now() >= deadline) throw new Error(`[host-lock] timed out after ${timeoutMs} ms waiting for ${lockDir}, held by ${holder}`)
    if (holder !== lastHolder) log(`[host-lock] ${label} waiting for ${holder}`)
    lastHolder = holder
    await sleep(pollMs)
  }
}

/** @param {string} lockDir @param {() => number} now */
function isOrphan(lockDir, now) {
  try {
    return now() - statSync(lockDir).mtimeMs > ORPHAN_GRACE_MS
  } catch {
    return false // vanished meanwhile: the next mkdir attempt decides
  }
}
