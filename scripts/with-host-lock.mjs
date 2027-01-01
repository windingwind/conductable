// Runs one command while holding the machine-wide real-host lock (scripts/lib/host-lock.mjs).
// usage: node scripts/with-host-lock.mjs <label> <command> [args...]
// The command runs in its own process group, which is recorded in the lock: if this wrapper dies,
// the lock stays held until every process of the command has exited. SIGINT/SIGTERM/SIGHUP received
// by the wrapper are forwarded to that group.
// Exit code: the command's, 128+signal when it was killed by a signal, 2 on usage or lock errors.
import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { acquireHostLock } from './lib/host-lock.mjs'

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
child.on('exit', (code, signal) => {
  process.exit(signal ? 128 + constants.signals[signal] : (code ?? 1))
})
