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
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { STATUSES, writeEvidence } from './lib/evidence.mjs'

const TARGETS = {
  dsh: { requirement: 'R01', test: 'PROV-01' },
  codex: { requirement: 'R01', test: 'PROV-02' },
  claude: { requirement: 'R01', test: 'PROV-03' },
  channels: { requirement: 'R06', test: 'E04-channels' },
}
const EXIT_CODES = { PASS: 0, FAIL: 1, BLOCKED: 3, NOT_VERIFIED: 3, NOT_APPLICABLE: 3 }
const SEVERITY = { PASS: 0, NOT_APPLICABLE: 0, NOT_VERIFIED: 1, BLOCKED: 1, FAIL: 2 }
/** Result fields a driver may set; target identity and mode always come from the dispatcher. */
const RESULT_FIELDS = ['status', 'runId', 'expected', 'actual', 'versions', 'environment', 'trace', 'sideEffects', 'notes']

class SmokeDriverError extends Error {
  name = 'SmokeDriverError'
}

const target = process.argv[2]
const declared = TARGETS[target]
if (!declared) {
  console.error(`unknown smoke target: ${target} (expected one of ${Object.keys(TARGETS).join(', ')})`)
  process.exit(2)
}
const { outcome, exitStatus, driver } = await runTarget(target, declared)
const runId = outcome.runId ?? new Date().toISOString().replace(/[:.]/g, '-')
const { dir } = writeEvidence({ ...outcome, ...declared, runId, mode: 'real' })
let finalStatus =
  exitStatus && SEVERITY[exitStatus] > SEVERITY[outcome.status] ? exitStatus : outcome.status
if (typeof driver?.postWriteVerify === 'function') {
  const verified = await driver.postWriteVerify(dir)
  if (verified && verified.ok === false) {
    // Wipe tainted run directory, write a minimal secret-free FAIL manifest with a fixed safe command
    // (never reading process.argv), sweep any non-manifest files, then run finalCheck before exiting 1.
    rmSync(dir, { recursive: true, force: true })
    writeEvidence({
      ...declared,
      runId,
      command: `pnpm test:smoke:${target}`,
      mode: 'real',
      status: 'FAIL',
      expected: null,
      actual: { canaryScanClean: false, redactedOnCanaryHit: true },
      trace: [],
      sideEffects: null,
      notes: 'secret leak detected',
    })
    for (const entry of readdirSync(dir)) {
      if (entry !== 'manifest.json') rmSync(join(dir, entry), { recursive: true, force: true })
    }
    const finalVerified = await driver.postWriteVerify(dir, { finalCheck: true })
    if (finalVerified && finalVerified.ok === false) {
      rmSync(dir, { recursive: true, force: true })
      console.error(`[smoke:${target}] FAIL (exit=FAIL): secret leak detected; final verification failed and removed tainted directory.`)
      process.exit(EXIT_CODES.FAIL)
    }
    console.error(`[smoke:${target}] FAIL (exit=FAIL): secret leak detected; scrubbed run directory and kept minimal FAIL manifest. Evidence: ${dir}`)
    process.exit(EXIT_CODES.FAIL)
  }
}
console.error(`[smoke:${target}] ${finalStatus === 'FAIL' ? 'FAIL' : outcome.status} (exit=${finalStatus}). Evidence: ${dir}`)
process.exit(EXIT_CODES[finalStatus])

/** Runs the target's driver; a missing driver is NOT_VERIFIED and a throwing driver is FAIL. */
async function runTarget(name, ids) {
  const driverPath = resolve('tests/smoke', `${name}.mjs`)
  if (!existsSync(driverPath)) {
    return { outcome: { status: 'NOT_VERIFIED', notes: `no driver at tests/smoke/${name}.mjs` } }
  }
  try {
    const driver = await import(pathToFileURL(driverPath).href)
    checkDriverIds(driver, ids, name)
    const raw = await driver.run()
    const exitStatus = STATUSES.includes(raw?.exitStatus) ? raw.exitStatus : undefined
    return { outcome: checkResult(raw, name), exitStatus, driver }
  } catch (error) {
    // Only the error class and message are recorded: drivers must keep secrets out of messages.
    const actual = error instanceof Error ? `${error.name}: ${error.message}` : 'non-Error value thrown'
    return { outcome: { status: 'FAIL', actual, notes: 'driver threw' } }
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
  if (result.status === 'PASS' && !(isObservation(result.expected) && isObservation(result.actual))) {
    throw new SmokeDriverError(`tests/smoke/${name}.mjs reported PASS without JSON expected/actual observations`)
  }
  return Object.fromEntries(RESULT_FIELDS.filter(field => field in result).map(field => [field, result[field]]))
}

/** True for a non-null value that survives the JSON evidence manifest unchanged. */
function isObservation(value) {
  if (value == null) return false
  try {
    return isDeepStrictEqual(JSON.parse(JSON.stringify(value)), value)
  } catch {
    return false
  }
}
