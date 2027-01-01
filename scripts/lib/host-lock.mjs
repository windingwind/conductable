/**
 * Machine-wide lock for suites that start real DSH hosts or real provider processes (host, probes,
 * real smoke, install). The self-hosted CI runner and every lane share one Mac; parallel real-host runs
 * under memory pressure made graceful shutdowns miss their deadline (SIGKILL) and failed unrelated PRs.
 * Deterministic suites do not take the lock and stay parallel.
 *
 * Layout: the lock is a directory holding exactly one `owner-<id>.json` (pid of the wrapper, process
 * group of the wrapped command, label, start time). Nothing else may live there; a directory with other
 * entries is refused, never cleaned.
 * - Acquire: create `<lock>.acquire-<id>/owner-<id>.json`, then rename that directory onto the lock path.
 *   rename(2) is atomic and fails when the lock exists with content, so a lock never exists without its
 *   owner (an empty lock directory, left by an interrupted takeover or release, is replaced by rename).
 * - Takeover: an owner whose wrapper pid and command process group are both gone is stale. A waiter
 *   unlinks that specific owner file; only one unlink can succeed, and only that waiter removes the now
 *   empty directory. A waiter that loses the unlink simply retries.
 * - Release: unlink our own owner file, then remove the directory if it is empty.
 * Owner files carry `kind: conductable-host-suite-lock/v1`; a matching file name with other content is foreign.
 * Trade-offs (docs/assumptions.md A-15): pid/pgid reuse can keep a stale lock until the timeout; the
 * command's process group is recorded right after spawn, so a wrapper killed in that instant leaves
 * the lock to the wrapper pid check alone; same-UID processes are trusted (AGENTS.md).
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_LOCK_DIR = join(homedir(), '.local', 'share', 'conductable', 'host-suite.lock')
const OWNER_PATTERN = /^owner-[0-9a-f]{16}\.json$/
/** Marks owner files written by this module; anything else in the lock path is foreign. */
const OWNER_KIND = 'conductable-host-suite-lock/v1'

/** True when `kill(target, 0)` reaches a process (target < 0 addresses a process group). */
export function isProcessAlive(target) {
  try {
    process.kill(target, 0)
    return true
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
  }
}

/**
 * @typedef {{ kind: string, pid: number, pgid?: number, label: string, startedAt: string }} Owner
 */

/**
 * Reads the lock directory. Returns undefined when it does not exist, null for an empty directory, or
 * the owner entry; throws for any foreign content (extra entries, or a file that is not a valid owner).
 * Owner files are only ever written complete (staged, then renamed), so a partial read is foreign.
 * @param {string} lockDir
 * @returns {{ file: string, owner: Owner } | null | undefined}
 */
function inspect(lockDir) {
  let entries
  try {
    entries = readdirSync(lockDir)
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined
    throw error
  }
  if (entries.length === 0) return null
  if (entries.length > 1 || !OWNER_PATTERN.test(entries[0])) {
    throw new Error(`[host-lock] ${lockDir} holds unexpected entries (${entries.join(', ')}); not a host lock, refusing to touch it`)
  }
  let owner
  try {
    owner = JSON.parse(readFileSync(join(lockDir, entries[0]), 'utf8'))
  } catch {
    owner = undefined
  }
  if (!isOwner(owner)) {
    throw new Error(`[host-lock] ${join(lockDir, entries[0])} is not an owner file written by this lock; refusing to touch it`)
  }
  return { file: entries[0], owner }
}

/** @param {unknown} value @returns {value is Owner} */
function isOwner(value) {
  if (typeof value !== 'object' || value === null) return false
  const o = /** @type {Record<string, unknown>} */ (value)
  return o.kind === OWNER_KIND && Number.isInteger(o.pid) && typeof o.label === 'string' && typeof o.startedAt === 'string' &&
    (o.pgid === undefined || Number.isInteger(o.pgid))
}

/** @param {string} path */
function removeEmptyDir(path) {
  try {
    rmdirSync(path)
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error
  }
}

/** @param {string} path @returns {boolean} true when this call removed the file */
function unlinkIfPresent(path) {
  try {
    unlinkSync(path)
    return true
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Waits until the lock is free and takes it.
 * @param {{
 *   label: string,
 *   lockDir?: string,
 *   timeoutMs?: number,
 *   pollMs?: number,
 *   pid?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   isAlive?: (target: number) => boolean,
 *   log?: (message: string) => void,
 *   beforeTakeover?: () => Promise<void> | void,
 * }} options `beforeTakeover` is a test seam that runs between deciding and performing a takeover.
 * @returns {Promise<{ setCommandGroup(pgid: number): void, release(): void }>}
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
  beforeTakeover = () => {},
}) {
  mkdirSync(dirname(lockDir), { recursive: true })
  const id = randomBytes(8).toString('hex')
  const ownerFile = `owner-${id}.json`
  const staging = `${lockDir}.acquire-${id}`
  /** @type {Owner} */
  const owner = { kind: OWNER_KIND, pid, label, startedAt: new Date(now()).toISOString() }
  const deadline = now() + timeoutMs
  let lastHolder = ''
  for (;;) {
    mkdirSync(staging)
    writeFileSync(join(staging, ownerFile), JSON.stringify(owner))
    try {
      renameSync(staging, lockDir)
      return handle(lockDir, ownerFile, owner)
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code
      unlinkIfPresent(join(staging, ownerFile))
      removeEmptyDir(staging)
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error
    }
    const current = inspect(lockDir)
    if (current === undefined || current === null) continue // freed meanwhile, or an empty leftover that rename replaces
    const holderOwner = current.owner
    if (!isAlive(holderOwner.pid) && !(holderOwner.pgid && isAlive(-holderOwner.pgid))) {
      await beforeTakeover()
      // Only the waiter whose unlink succeeds removes the directory; losers retry.
      if (unlinkIfPresent(join(lockDir, current.file))) {
        log(`[host-lock] took over stale lock of pid ${holderOwner.pid} (${holderOwner.label})`)
        removeEmptyDir(lockDir)
      }
      continue
    }
    const holder = `pid ${holderOwner.pid} (${holderOwner.label}, since ${holderOwner.startedAt})`
    if (now() >= deadline) throw new Error(`[host-lock] timed out after ${timeoutMs} ms waiting for ${lockDir}, held by ${holder}`)
    if (holder !== lastHolder) log(`[host-lock] ${label} waiting for ${holder}`)
    lastHolder = holder
    await sleep(pollMs)
  }
}

/** @param {string} lockDir @param {string} ownerFile @param {Owner} owner */
function handle(lockDir, ownerFile, owner) {
  const path = join(lockDir, ownerFile)
  let released = false
  return {
    /** Records the wrapped command's process group so the lock stays held while it runs. */
    setCommandGroup(pgid) {
      if (released) return
      owner.pgid = pgid
      // Staged outside the lock directory and renamed over the owner file: readers never see a partial file.
      const staged = `${lockDir}.${ownerFile}.tmp`
      writeFileSync(staged, JSON.stringify(owner))
      renameSync(staged, path)
    },
    release() {
      if (released) return
      released = true
      if (unlinkIfPresent(path)) removeEmptyDir(lockDir)
    },
  }
}
