// Runs one command while holding the machine-wide real-host lock (scripts/lib/host-lock.mjs).
// usage: node scripts/with-host-lock.mjs <label> <command> [args...]
// The command runs in its own process group, which is recorded in the lock: if this wrapper dies,
// the lock stays held until every process of the command has exited. When the command exits, the
// wrapper waits for leftover processes of that group (stopping them after a grace period) before it
// releases. SIGINT/SIGTERM/SIGHUP received by the wrapper are forwarded to that group.
// Exit code: the command's, 128+signal when it was killed by a signal, 2 on usage or lock errors.
import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { acquireHostLock, isProcessAlive } from './lib/host-lock.mjs'

const [label, command, ...args] = process.argv.slice(2)
if (!label || !command) {
  console.error('usage: with-host-lock.mjs <label> <command> [args...]')
  process.exit(2)
}

let lock
try {
  lock = await acquireHostLock({ label })
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
}
process.on('exit', () => lock.release())

const child = spawn(command, args, { stdio: 'inherit', detached: true })
if (child.pid !== undefined) lock.setCommandGroup(child.pid)
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
  process.on(signal, () => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, signal)
    } catch {
      // the group already exited
    }
  })
}
child.on('error', error => {
  console.error(`[host-lock] could not start ${command}: ${error.message}`)
  process.exit(2)
})
child.on('exit', async (code, signal) => {
  if (child.pid !== undefined) await drainGroup(child.pid)
  process.exit(signal ? 128 + constants.signals[signal] : (code ?? 1))
})

/**
 * Keeps the lock until every process of the command's group has exited. Leftovers (e.g. a host a
 * test failed to stop) are real-host load the lock exists to prevent: after a grace period they get
 * SIGTERM, then SIGKILL, with a warning naming the group. Processes that left the group (setsid) are
 * outside this guarantee (A-15).
 * @param {number} pgid
 */
async function drainGroup(pgid) {
  const GRACE_MS = Number(process.env.CONDUCTABLE_HOST_LOCK_GRACE_MS ?? 10_000)
  const steps = [
    { wait: GRACE_MS, signal: 'SIGTERM' },
    { wait: 5_000, signal: 'SIGKILL' },
    { wait: 5_000, signal: undefined },
  ]
  for (const { wait, signal } of steps) {
    const deadline = Date.now() + wait
    while (isProcessAlive(-pgid)) {
      if (Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    if (!isProcessAlive(-pgid)) return
    if (!signal) break
    console.error(`[host-lock] ${label}: processes of group ${pgid} still running after the command exited; sending ${signal}`)
    try {
      process.kill(-pgid, signal)
    } catch {
      return
    }
  }
  console.error(`[host-lock] ${label}: group ${pgid} did not exit; releasing the lock anyway`)
}
