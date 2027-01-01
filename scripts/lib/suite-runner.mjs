/**
 * Gate suite runner core. A gate passes only when its suite exists, ran, and produced at least one
 * passing test with no failures, skips or todos. Suites may be empty only while explicitly listed in
 * `tests/pending-gates.json`; that exemption must be removed as soon as the suite gains tests, and a
 * non-listed suite without tests fails (coverage disappeared). Why: an empty or skipped suite is not
 * evidence (AGENTS.md Execution 5; Codex W0 review M3).
 *
 * All I/O is injected so the decision logic is unit-tested without spawning vitest.
 */

/** Exit codes shared with scripts/ci-gate.sh. */
export const EXIT = Object.freeze({ PASS: 0, FAIL: 1, USAGE: 2, PENDING: 3 })

/**
 * @typedef {{ kind: 'run', files: string[] } | { kind: 'pending' } | { kind: 'error', message: string }} Discovery
 * @typedef {{
 *   suites: Record<string, string[]>,
 *   pending: string[],
 *   glob(pattern: string): string[],
 *   spawn(suite: string, reportPath: string): number,
 *   readReport(path: string): unknown,
 *   removeFile(path: string): void,
 *   writeMarker(path: string): void,
 *   log(message: string): void,
 * }} RunnerDeps
 */

/**
 * Decides whether a suite runs, is an allowed pending gate, or is misconfigured.
 * @param {string} suite
 * @param {Pick<RunnerDeps, 'suites' | 'pending' | 'glob'>} deps
 * @returns {Discovery}
 */
export function discover(suite, { suites, pending, glob }) {
  const patterns = suites[suite]
  if (!patterns) return { kind: 'error', message: `unknown suite: ${suite}` }
  const files = patterns.flatMap(glob).filter(file => !file.includes('node_modules'))
  const isPending = pending.includes(suite)
  if (files.length === 0) {
    return isPending ? { kind: 'pending' } : { kind: 'error', message: `${suite} has no tests and is not a pending gate (coverage disappeared)` }
  }
  if (isPending) return { kind: 'error', message: `${suite} now has tests: remove it from tests/pending-gates.json` }
  return { kind: 'run', files }
}

const COUNTERS = ['numTotalTests', 'numPassedTests', 'numFailedTests', 'numPendingTests', 'numTodoTests']
const MUST_BE_ZERO = ['numFailedTests', 'numPendingTests', 'numTodoTests']

/**
 * Returns the problems found in a vitest JSON report; empty means the run is valid evidence.
 * A passing run has a positive total equal to the passed count and every other counter exactly 0.
 * @param {unknown} report
 * @returns {string[]}
 */
export function validateReport(report) {
  const values = /** @type {Record<string, unknown>} */ (report ?? {})
  const malformed = COUNTERS.filter(name => !Number.isInteger(values[name]) || /** @type {number} */ (values[name]) < 0)
  if (malformed.length > 0) return [`report lacks non-negative integer counters: ${malformed.join(', ')}`]
  const count = (/** @type {string} */ name) => /** @type {number} */ (values[name])
  const problems = []
  if (count('numTotalTests') === 0) problems.push('no test ran')
  else if (count('numPassedTests') !== count('numTotalTests')) {
    problems.push(`${count('numPassedTests')} of ${count('numTotalTests')} tests passed`)
  }
  for (const name of MUST_BE_ZERO) {
    if (count(name) !== 0) problems.push(`${name}=${count(name)}`)
  }
  return problems
}

/**
 * Runs one gate end to end and returns its exit code.
 * @param {string} suite
 * @param {RunnerDeps} deps
 * @returns {number}
 */
export function runSuite(suite, deps) {
  const reportPath = `artifacts/tmp/vitest-${suite}.json`
  const markerPath = pendingMarkerPath(suite)
  deps.removeFile(markerPath)
  const discovery = discover(suite, deps)
  if (discovery.kind === 'error') return fail(deps, suite, discovery.message)
  if (discovery.kind === 'pending') {
    deps.writeMarker(markerPath)
    deps.log(`[${suite}] NOT_VERIFIED: pending gate, no tests yet.`)
    return EXIT.PENDING
  }
  deps.removeFile(reportPath)
  const childStatus = deps.spawn(suite, reportPath)
  if (childStatus !== 0) return fail(deps, suite, `vitest exited with ${childStatus}`)
  const problems = validateReport(deps.readReport(reportPath))
  return problems.length === 0 ? EXIT.PASS : fail(deps, suite, problems.join('; '))
}

/** Path of the marker proving that exit 3 came from pending discovery, not from a child process. */
export function pendingMarkerPath(suite) {
  return `artifacts/tmp/gate-${suite}.pending`
}

const JS_ENTRYPOINT_RE = /\.[cm]?js$/i

/**
 * Resolves ordered pnpm launch candidates: `env.npm_execpath` when set and present, followed by
 * `corepack pnpm`. Never falls back to a bare `pnpm` on PATH, which may be missing or unpinned.
 * @param {string[]} pnpmArgs
 * @param {{ env: Record<string, string | undefined>, nodeExecPath: string, fileExists(path: string): boolean }} options
 * @returns {{ candidates: Array<{ command: string, args: string[], label: string }>, skipped: string[] }}
 */
export function resolvePnpmCandidates(pnpmArgs, { env, nodeExecPath, fileExists }) {
  const candidates = []
  const skipped = []
  const rawExec = env.npm_execpath?.trim()
  if (rawExec) {
    if (!fileExists(rawExec)) skipped.push(`npm_execpath not found: ${rawExec}`)
    else if (JS_ENTRYPOINT_RE.test(rawExec)) {
      candidates.push({ command: nodeExecPath, args: [rawExec, ...pnpmArgs], label: `npm_execpath (${rawExec})` })
    } else {
      candidates.push({ command: rawExec, args: [...pnpmArgs], label: `npm_execpath (${rawExec})` })
    }
  }
  candidates.push({ command: 'corepack', args: ['pnpm', ...pnpmArgs], label: 'corepack pnpm' })
  return { candidates, skipped }
}

/**
 * Invokes pnpm via `env.npm_execpath` when available, otherwise `corepack pnpm`.
 * Logs a clear diagnostic and returns `EXIT.FAIL` when neither candidate can be launched.
 * @param {string[]} pnpmArgs
 * @param {{
 *   env: Record<string, string | undefined>,
 *   nodeExecPath: string,
 *   fileExists(path: string): boolean,
 *   spawnSync(command: string, args: string[]): { status: number | null, error?: Error },
 *   log(message: string): void,
 * }} deps
 * @returns {number}
 */
export function spawnPnpm(pnpmArgs, deps) {
  const { candidates, skipped } = resolvePnpmCandidates(pnpmArgs, deps)
  const failures = [...skipped]
  for (const candidate of candidates) {
    const result = deps.spawnSync(candidate.command, candidate.args)
    if (!result.error) return result.status ?? EXIT.FAIL
    failures.push(`${candidate.label}: ${result.error.message}`)
  }
  deps.log(`unable to launch pnpm (${failures.join('; ')}); run via 'corepack pnpm' or ensure corepack is on PATH`)
  return EXIT.FAIL
}

function fail(deps, suite, message) {
  deps.log(`[${suite}] FAIL: ${message}`)
  return EXIT.FAIL
}
