/**
 * Machine-wide lock for suites that start real DSH hosts or real provider processes (host, probes,
 * real smoke, install). The self-hosted CI runner and every lane share one Mac; parallel real-host runs
 * under memory pressure made graceful shutdowns miss their deadline (SIGKILL) and failed unrelated PRs.
 * Deterministic suites do not take the lock and stay parallel.
 *
 * Layout: the lock is a directory holding exactly one `owner-<id>.json`
 * `{ kind, pid, pgid, label, startedAt }`, where `pgid` is the process group the locked work runs in
 * (scripts/with-host-lock.mjs makes the lock holder a group leader, so the record is complete when it
 * is published and is never rewritten). Nothing else may live there: any other entry, or a file that is
 * not a valid owner record, is refused and never deleted.
 * - Acquire: create `<lock>.acquire-<id>/owner-<id>.json`, then rename that directory onto the lock path.
 *   rename(2) is atomic and fails when the lock exists with content, so a lock never exists without its
 *   owner (an empty lock directory, left by an interrupted takeover or release, is replaced by rename).
 * - Takeover: an owner whose pid and process group are both gone is stale. A waiter unlinks that
 *   specific owner file; only one unlink can succeed, and only that waiter removes the empty directory.
 *   A waiter that loses the unlink retries.
 * - Release: unlink our own owner file, then remove the directory if it is empty.
 * Trade-offs (docs/assumptions.md A-15): pid/pgid reuse can keep a stale lock until the timeout;
 * processes that leave the group (setsid) are not covered; same-UID processes are trusted (AGENTS.md).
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

/** @typedef {{ kind: string, pid: number, pgid: number, label: string, startedAt: string }} Owner */

/** @param {unknown} error @param {string} code */
const hasCode = (error, code) => /** @type {NodeJS.ErrnoException} */ (error)?.code === code

/** @param {unknown} value @returns {value is Owner} */
function isOwner(value) {
  if (typeof value !== 'object' || value === null) return false
  const o = /** @type {Record<string, unknown>} */ (value)
  return o.kind === OWNER_KIND && Number.isInteger(o.pid) && Number.isInteger(o.pgid) &&
    typeof o.label === 'string' && typeof o.startedAt === 'string'
}

/**
 * Reads the lock directory. Returns undefined when it does not exist or changed while being read,
 * null for an empty directory, or the owner entry. Throws for foreign content (extra entries, or a
 * file that is not a valid owner record; owner files are only ever published complete by rename).
 * @param {string} lockDir
 * @param {() => void} afterList test seam between listing and reading
 * @returns {{ file: string, owner: Owner } | null | undefined}
 */
function inspect(lockDir, afterList) {
  let entries
  try {
    entries = readdirSync(lockDir)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw error
  }
  if (entries.length === 0) return null
  if (entries.length > 1 || !OWNER_PATTERN.test(entries[0])) {
    throw new Error(`[host-lock] ${lockDir} holds unexpected entries (${entries.join(', ')}); not a host lock, refusing to touch it`)
  }
  afterList()
  let text
  try {
    text = readFileSync(join(lockDir, entries[0]), 'utf8')
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined // released or taken over meanwhile
    throw error
  }
  let owner
  try {
    owner = JSON.parse(text)
  } catch {
    owner = undefined
  }
  if (!isOwner(owner)) {
    throw new Error(`[host-lock] ${join(lockDir, entries[0])} is not an owner file written by this lock; refusing to touch it`)
  }
  return { file: entries[0], owner }
}

/** @param {string} path */
function removeEmptyDir(path) {
  try {
    rmdirSync(path)
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY') && !hasCode(error, 'EEXIST')) throw error
  }
}

/** @param {string} path @returns {boolean} true when this call removed the file */
function unlinkIfPresent(path) {
  try {
    unlinkSync(path)
    return true
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false
    throw error
  }
}

/**
 * Waits until the lock is free and takes it.
 * @param {{
 *   label: string,
 *   pgid: number,
 *   lockDir?: string,
 *   timeoutMs?: number,
 *   pollMs?: number,
 *   pid?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   isAlive?: (target: number) => boolean,
 *   log?: (message: string) => void,
 *   beforeTakeover?: () => Promise<void> | void,
 *   afterList?: () => void,
 * }} options `pgid`: the process group the locked work runs in (the caller must lead it).
 *   `beforeTakeover` and `afterList` are test seams.
 * @returns {Promise<{ release(): void }>}
 */
export async function acquireHostLock({
  label,
  pgid,
  lockDir = process.env.CONDUCTABLE_HOST_LOCK || DEFAULT_LOCK_DIR,
  timeoutMs = 60 * 60_000,
  pollMs = 2_000,
  pid = process.pid,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  isAlive = isProcessAlive,
  log = message => console.error(message),
  beforeTakeover = () => {},
  afterList = () => {},
}) {
  mkdirSync(dirname(lockDir), { recursive: true })
  const id = randomBytes(8).toString('hex')
  const ownerFile = `owner-${id}.json`
  const staging = `${lockDir}.acquire-${id}`
  /** @type {Owner} */
  const owner = { kind: OWNER_KIND, pid, pgid, label, startedAt: new Date(now()).toISOString() }
  const deadline = now() + timeoutMs
  let lastHolder = ''
  for (;;) {
    mkdirSync(staging)
    writeFileSync(join(staging, ownerFile), JSON.stringify(owner))
    try {
      renameSync(staging, lockDir)
      return release(lockDir, ownerFile)
    } catch (error) {
      unlinkIfPresent(join(staging, ownerFile))
      removeEmptyDir(staging)
      if (!hasCode(error, 'ENOTEMPTY') && !hasCode(error, 'EEXIST')) throw error
    }
    const current = inspect(lockDir, afterList)
    if (!current) continue // freed meanwhile, or an empty leftover that rename replaces
    const holder = current.owner
    if (!isAlive(holder.pid) && !isAlive(-holder.pgid)) {
      await beforeTakeover()
      // Only the waiter whose unlink succeeds removes the directory; losers retry.
      if (unlinkIfPresent(join(lockDir, current.file))) {
        log(`[host-lock] took over stale lock of pid ${holder.pid} (${holder.label})`)
        removeEmptyDir(lockDir)
      }
      continue
    }
    const description = `pid ${holder.pid} (${holder.label}, since ${holder.startedAt})`
    if (now() >= deadline) throw new Error(`[host-lock] timed out after ${timeoutMs} ms waiting for ${lockDir}, held by ${description}`)
    if (description !== lastHolder) log(`[host-lock] ${label} waiting for ${description}`)
    lastHolder = description
    await sleep(pollMs)
  }
}

/** @param {string} lockDir @param {string} ownerFile */
function release(lockDir, ownerFile) {
  let released = false
  return {
    release() {
      if (released) return
      released = true
      if (unlinkIfPresent(join(lockDir, ownerFile))) removeEmptyDir(lockDir)
    },
  }
}
