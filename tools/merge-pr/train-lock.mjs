/**
 * Machine-wide FIFO merge-train lock (`~/.local/share/conductable/merge-train.lock`).
 *
 * Reuses `scripts/lib/host-lock.mjs` atomic directory-rename semantics (owner file,
 * foreign-content refusal, stale PID detection, clear holder message) and adds a
 * sibling FIFO ticket queue (`<lockDir>.queue`) ordered by start time so waiting
 * lanes merge in order without livelocking behind `origin/integration/m2`.
 *
 * Zero external dependencies.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_TRAIN_LOCK_DIR = join(homedir(), '.local', 'share', 'conductable', 'merge-train.lock')
const OWNER_PATTERN = /^owner-[0-9a-f]{16}\.json$/
const TICKET_PATTERN = /^ticket-(\d{16})-(\d{8})\.json$/
const OWNER_KIND = 'conductable-merge-train-lock/v1'
const TICKET_KIND = 'conductable-merge-train-ticket/v1'

/** True when `kill(pid, 0)` reaches a live process. */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
  }
}

/** @param {unknown} error @param {string} code */
const hasCode = (error, code) => /** @type {NodeJS.ErrnoException} */ (error)?.code === code

/** @typedef {{ kind: string, pid: number, label: string, startedAt: string }} LockOwner */
/** @typedef {{ kind: string, pid: number, label: string, startedAt: string, startedAtMs: number }} QueueTicket */

/** @param {unknown} value @returns {value is LockOwner} */
function isOwner(value) {
  if (typeof value !== 'object' || value === null) return false
  const o = /** @type {Record<string, unknown>} */ (value)
  return (
    o.kind === OWNER_KIND &&
    Number.isInteger(o.pid) &&
    typeof o.label === 'string' &&
    typeof o.startedAt === 'string'
  )
}

/** @param {unknown} value @returns {value is QueueTicket} */
function isTicket(value) {
  if (typeof value !== 'object' || value === null) return false
  const t = /** @type {Record<string, unknown>} */ (value)
  return (
    t.kind === TICKET_KIND &&
    Number.isInteger(t.pid) &&
    typeof t.label === 'string' &&
    typeof t.startedAt === 'string' &&
    typeof t.startedAtMs === 'number'
  )
}

/** @param {string} path */
function removeEmptyDir(path) {
  try {
    rmdirSync(path)
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY') && !hasCode(error, 'EEXIST')) throw error
  }
}

/** @param {string} path @returns {boolean} */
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
 * Inspects the lock directory. Refuses foreign entries or non-owner files.
 * @param {string} lockDir
 * @returns {{ file: string, owner: LockOwner } | null | undefined}
 */
function inspectLock(lockDir) {
  let entries
  try {
    entries = readdirSync(lockDir)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw error
  }
  if (entries.length === 0) return null
  if (entries.length > 1 || !OWNER_PATTERN.test(entries[0])) {
    throw new Error(
      `[merge-train] ${lockDir} holds unexpected entries (${entries.join(', ')}); not a merge-train lock, refusing to touch it`,
    )
  }
  let text
  try {
    text = readFileSync(join(lockDir, entries[0]), 'utf8')
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw error
  }
  let owner
  try {
    owner = JSON.parse(text)
  } catch {
    owner = undefined
  }
  if (!isOwner(owner)) {
    throw new Error(
      `[merge-train] ${join(lockDir, entries[0])} is not an owner file written by this lock; refusing to touch it`,
    )
  }
  return { file: entries[0], owner }
}

/**
 * Lists live FIFO tickets sorted by start time, evicting stale dead-PID tickets.
 * Never deletes foreign files.
 * @param {string} queueDir
 * @param {(pid: number) => boolean} isAlive
 * @returns {{ file: string, ticket: QueueTicket }[]}
 */
function listLiveTickets(queueDir, isAlive) {
  let entries
  try {
    entries = readdirSync(queueDir)
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return []
    throw error
  }
  const live = []
  for (const name of entries.toSorted()) {
    if (!TICKET_PATTERN.test(name)) continue
    const fullPath = join(queueDir, name)
    let text
    try {
      text = readFileSync(fullPath, 'utf8')
    } catch (error) {
      if (hasCode(error, 'ENOENT')) continue
      throw error
    }
    let ticket
    try {
      ticket = JSON.parse(text)
    } catch {
      continue
    }
    if (!isTicket(ticket)) continue
    if (!isAlive(ticket.pid)) {
      unlinkIfPresent(fullPath)
      continue
    }
    live.push({ file: name, ticket })
  }
  return live
}

/**
 * Atomically allocates the next numbered FIFO ticket in `queueDir` using `O_CREAT | O_EXCL` (`wx`),
 * guaranteeing strict arrival order across separate processes even within the same millisecond.
 * @param {string} queueDir
 * @param {string} paddedMs
 * @param {QueueTicket} ticket
 * @returns {{ ticketFile: string, ticketPath: string }}
 */
function allocateTicketFile(queueDir, paddedMs, ticket) {
  const payload = JSON.stringify(ticket)
  let nextSeq = 1
  try {
    for (const name of readdirSync(queueDir)) {
      const match = TICKET_PATTERN.exec(name)
      if (match && match[1] === paddedMs) {
        const seq = Number(match[2])
        if (seq >= nextSeq) nextSeq = seq + 1
      }
    }
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }

  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const paddedSeq = String(nextSeq + attempt).padStart(8, '0')
    const ticketFile = `ticket-${paddedMs}-${paddedSeq}.json`
    const ticketPath = join(queueDir, ticketFile)
    try {
      writeFileSync(ticketPath, payload, { flag: 'wx' })
      return { ticketFile, ticketPath }
    } catch (error) {
      if (hasCode(error, 'EEXIST')) continue
      throw error
    }
  }
  throw new Error(`[merge-train] failed to allocate FIFO ticket slot in ${queueDir}`)
}

/**
 * Acquires the machine-wide merge-train lock in FIFO order by start time.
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
 * @returns {Promise<{ release(): void }>}
 */
export async function acquireTrainLock({
  label,
  lockDir = process.env.CONDUCTABLE_MERGE_TRAIN_LOCK || DEFAULT_TRAIN_LOCK_DIR,
  timeoutMs = 90 * 60_000,
  pollMs = 5_000,
  pid = process.pid,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  isAlive = isProcessAlive,
  log = (message) => console.error(message),
}) {
  mkdirSync(dirname(lockDir), { recursive: true })
  const queueDir = `${lockDir}.queue`
  mkdirSync(queueDir, { recursive: true })

  const id = randomBytes(8).toString('hex')
  const startedAtMs = now()
  const startedAt = new Date(startedAtMs).toISOString()
  const paddedMs = String(Math.max(0, Math.floor(startedAtMs))).padStart(16, '0')
  /** @type {QueueTicket} */
  const ticket = { kind: TICKET_KIND, pid, label, startedAt, startedAtMs }
  const { ticketFile, ticketPath } = allocateTicketFile(queueDir, paddedMs, ticket)

  const ownerFile = `owner-${id}.json`
  const staging = `${lockDir}.acquire-${id}`
  /** @type {LockOwner} */
  const owner = { kind: OWNER_KIND, pid, label, startedAt }
  const deadline = startedAtMs + timeoutMs
  let lastNotice = ''

  try {
    for (;;) {
      const liveQueue = listLiveTickets(queueDir, isAlive)
      const headTicket = liveQueue[0]
      const myIndex = liveQueue.findIndex((entry) => entry.file === ticketFile)

      if (!headTicket || headTicket.file === ticketFile) {
        mkdirSync(staging)
        writeFileSync(join(staging, ownerFile), JSON.stringify(owner))
        try {
          renameSync(staging, lockDir)
          unlinkIfPresent(ticketPath)
          return createRelease(lockDir, ownerFile)
        } catch (error) {
          unlinkIfPresent(join(staging, ownerFile))
          removeEmptyDir(staging)
          if (!hasCode(error, 'ENOTEMPTY') && !hasCode(error, 'EEXIST')) throw error
        }
      }

      const current = inspectLock(lockDir)
      if (!current) {
        if (!headTicket || headTicket.file === ticketFile) continue
        const ahead = headTicket.ticket
        const notice = `[merge-train] ${label} queued at #${myIndex + 1} behind pid ${ahead.pid} (${ahead.label}, since ${ahead.startedAt})`
        if (now() >= deadline) {
          throw new Error(`[merge-train] timed out after ${timeoutMs} ms waiting in queue for ${lockDir} (ahead: pid ${ahead.pid}, ${ahead.label})`)
        }
        if (notice !== lastNotice) {
          log(notice)
          lastNotice = notice
        }
        await sleep(pollMs)
        continue
      }

      const holder = current.owner
      if (!isAlive(holder.pid)) {
        if (unlinkIfPresent(join(lockDir, current.file))) {
          log(`[merge-train] took over stale lock of pid ${holder.pid} (${holder.label})`)
          removeEmptyDir(lockDir)
        }
        continue
      }

      const posSuffix = myIndex > 0 ? ` (queue position #${myIndex + 1})` : ''
      const description = `pid ${holder.pid} (${holder.label}, since ${holder.startedAt})`
      if (now() >= deadline) {
        throw new Error(`[merge-train] timed out after ${timeoutMs} ms waiting for ${lockDir}, held by ${description}`)
      }
      const notice = `[merge-train] ${label} waiting for ${description}${posSuffix}`
      if (notice !== lastNotice) {
        log(notice)
        lastNotice = notice
      }
      await sleep(pollMs)
    }
  } catch (err) {
    unlinkIfPresent(ticketPath)
    throw err
  }
}

/** @param {string} lockDir @param {string} ownerFile */
function createRelease(lockDir, ownerFile) {
  let released = false
  return {
    release() {
      if (released) return
      released = true
      if (unlinkIfPresent(join(lockDir, ownerFile))) removeEmptyDir(lockDir)
    },
  }
}
