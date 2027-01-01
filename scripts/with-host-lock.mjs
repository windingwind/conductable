// Runs one command while holding the machine-wide real-host lock (scripts/lib/host-lock.mjs).
// usage: node scripts/with-host-lock.mjs <label> <command> [args...]
// Exit code: the command's, 128+signal when it was killed by a signal, 2 on usage or lock errors.
//
// Two processes: this front process re-runs itself as a detached holder, which leads a new process
// group. The holder takes the lock with its own pid as both pid and pgid, so the owner record is
// complete when published, then runs the command inside that group. The lock therefore stays held
// while any process of the command runs, even if the front or the holder is killed. After the
// command exits, the holder waits for leftover group members (stopping them after a grace period)
// before releasing. SIGINT/SIGTERM/SIGHUP received by the front are forwarded to the group.
import { spawn, spawnSync } from 'node:child_process'
import { constants } from 'node:os'
import { acquireHostLock, isProcessAlive } from './lib/host-lock.mjs'

const HOLDER_ENV = 'CONDUCTABLE_HOST_LOCK_HOLDER'
const [label, command, ...args] = process.argv.slice(2)
if (!label || !command) {
  console.error('usage: with-host-lock.mjs <label> <command> [args...]')
  process.exit(2)
}

/** @param {number | null} code @param {NodeJS.Signals | null} signal */
const exitCode = (code, signal) => (signal ? 128 + constants.signals[signal] : (code ?? 1))

if (process.env[HOLDER_ENV] === '1') await runHolder()
else runFront()

function runFront() {
  const holder = spawn(process.execPath, [import.meta.filename, ...process.argv.slice(2)], {
    stdio: 'inherit',
    detached: true,
    env: { ...process.env, [HOLDER_ENV]: '1' },
  })
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
    process.on(signal, () => {
      try {
        if (holder.pid !== undefined) process.kill(-holder.pid, signal)
      } catch {
        // the group already exited
      }
    })
  }
  holder.on('error', error => {
    console.error(`[host-lock] could not start the lock holder: ${error.message}`)
    process.exit(2)
  })
  holder.on('exit', (code, signal) => process.exit(exitCode(code, signal)))
}

async function runHolder() {
  const SIGNALS = /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])
  // While waiting for the lock, a signal cancels the run: nothing was started, so just exit.
  /** @param {NodeJS.Signals} signal */
  const cancel = signal => process.exit(128 + constants.signals[signal])
  for (const signal of SIGNALS) process.on(signal, cancel)
  let lock
  try {
    lock = await acquireHostLock({ label, pgid: process.pid })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
  process.on('exit', () => lock.release())
  // From here the signals reach the whole group (forwarded by the front, or sent by a terminal/CI):
  // the command handles them, and the holder stays alive to drain the group and release the lock.
  for (const signal of SIGNALS) {
    process.off(signal, cancel)
    process.on(signal, () => {})
  }
  const child = spawn(command, args, { stdio: 'inherit' })
  child.on('error', error => {
    console.error(`[host-lock] could not start ${command}: ${error.message}`)
    process.exit(2)
  })
  child.on('exit', async (code, signal) => {
    await drainGroup(process.pid)
    process.exit(exitCode(code, signal))
  })
}

/** Other live members of our process group. @param {number} pgid @returns {number[]} */
function groupMembers(pgid) {
  const result = spawnSync('pgrep', ['-g', String(pgid)], { encoding: 'utf8' })
  return result.stdout
    .split('\n')
    .map(Number)
    .filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid && isProcessAlive(pid))
}

/**
 * Keeps the lock until every other process of the group has exited. Leftovers (e.g. a host a test
 * failed to stop) are real-host load the lock exists to prevent: after a grace period they get
 * SIGTERM, then SIGKILL, with a warning. Processes that left the group (setsid) are outside this
 * guarantee (A-15).
 * @param {number} pgid
 */
async function drainGroup(pgid) {
  const graceMs = Number(process.env.CONDUCTABLE_HOST_LOCK_GRACE_MS ?? 10_000)
  const steps = [
    { wait: graceMs, signal: 'SIGTERM' },
    { wait: 5_000, signal: 'SIGKILL' },
    { wait: 5_000, signal: undefined },
  ]
  for (const { wait, signal } of steps) {
    const deadline = Date.now() + wait
    let members = groupMembers(pgid)
    while (members.length > 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
      members = groupMembers(pgid)
    }
    if (members.length === 0) return
    if (!signal) break
    console.error(`[host-lock] ${label}: ${members.length} process(es) of group ${pgid} still running after the command exited (${members.join(', ')}); sending ${signal}`)
    for (const pid of members) {
      try {
        process.kill(pid, signal)
      } catch {
        // already gone
      }
    }
  }
  console.error(`[host-lock] ${label}: group ${pgid} did not drain; releasing the lock anyway`)
}
