// Real-environment smoke entry point (spec p.37). Dispatches each target to its lane-owned driver in
// tests/smoke/<target>.mjs and records the driver's result as evidence. A target without a driver
// records NOT_VERIFIED. Drivers run real hosts/providers only; a mock run must never report PASS.
//
// Driver contract (see tests/smoke/README.md):
//   export const requirement: string            e.g. 'R01'
//   export const test: string                   e.g. 'PROV-02'
//   export async function run(): Promise<SmokeResult>
//   SmokeResult = { status, expected, actual, versions?, environment?, trace?, sideEffects?, notes? }
// Exit codes: PASS 0, FAIL 1, unknown target 2, BLOCKED / NOT_VERIFIED / NOT_APPLICABLE 3.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { STATUSES, writeEvidence } from './lib/evidence.mjs'

const TARGETS = {
  dsh: { requirement: 'R01', test: 'PROV-01' },
  codex: { requirement: 'R01', test: 'PROV-02' },
  claude: { requirement: 'R01', test: 'PROV-03' },
  channels: { requirement: 'R06', test: 'E04-channels' },
}
const EXIT_CODES = { PASS: 0, FAIL: 1, BLOCKED: 3, NOT_VERIFIED: 3, NOT_APPLICABLE: 3 }

class SmokeDriverError extends Error {
  name = 'SmokeDriverError'
}

const target = process.argv[2]
const declared = TARGETS[target]
if (!declared) {
  console.error(`unknown smoke target: ${target} (expected one of ${Object.keys(TARGETS).join(', ')})`)
  process.exit(2)
}
const outcome = await runTarget(target, declared)
const { dir } = writeEvidence({ ...declared, mode: 'real', ...outcome })
console.error(`[smoke:${target}] ${outcome.status}. Evidence: ${dir}`)
process.exit(EXIT_CODES[outcome.status])

/** Runs the target's driver; a missing driver is NOT_VERIFIED and a throwing driver is FAIL. */
async function runTarget(name, ids) {
  const driverPath = resolve('tests/smoke', `${name}.mjs`)
  if (!existsSync(driverPath)) {
    return { status: 'NOT_VERIFIED', notes: `no driver at tests/smoke/${name}.mjs` }
  }
  try {
    const driver = await import(pathToFileURL(driverPath).href)
    checkDriverIds(driver, ids, name)
    return checkResult(await driver.run(), name)
  } catch (error) {
    // Only the error class and message are recorded: drivers must keep secrets out of messages.
    return { status: 'FAIL', actual: `${error.name}: ${error.message}`, notes: 'driver threw' }
  }
}

function checkDriverIds(driver, ids, name) {
  if (driver.requirement !== ids.requirement || driver.test !== ids.test) {
    throw new SmokeDriverError(`tests/smoke/${name}.mjs must export requirement ${ids.requirement} and test ${ids.test}`)
  }
}

function checkResult(result, name) {
  if (!STATUSES.includes(result?.status)) {
    throw new SmokeDriverError(`tests/smoke/${name}.mjs returned an invalid status`)
  }
  if (result.status === 'PASS' && (result.expected == null || result.actual == null)) {
    throw new SmokeDriverError(`tests/smoke/${name}.mjs reported PASS without expected/actual observations`)
  }
  return result
}
