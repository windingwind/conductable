// Runs one command while holding the machine-wide real-host lock (scripts/lib/host-lock.mjs).
// usage: node scripts/with-host-lock.mjs <label> <command> [args...]
// Exit code: the command's, 128+signal when it was killed by a signal, 2 on usage or lock errors.
import { spawnSync } from 'node:child_process'
import { constants } from 'node:os'
import { acquireHostLock } from './lib/host-lock.mjs'

const [label, command, ...args] = process.argv.slice(2)
if (!label || !command) {
  console.error('usage: with-host-lock.mjs <label> <command> [args...]')
  process.exit(2)
}

let release
try {
  release = await acquireHostLock({ label })
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
}
process.on('exit', release)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => process.exit(128 + constants.signals[signal]))
}

const result = spawnSync(command, args, { stdio: 'inherit' })
if (result.error) {
  console.error(`[host-lock] could not start ${command}: ${result.error.message}`)
  process.exit(2)
}
process.exit(result.signal ? 128 + constants.signals[result.signal] : (result.status ?? 1))
