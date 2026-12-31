// Runs one vitest suite. A suite with zero test files is NOT a pass: it exits 3 and prints
// NOT_VERIFIED so CI and release gates cannot mistake an empty suite for success.
import { spawnSync } from 'node:child_process'
import { globSync, mkdirSync, readFileSync } from 'node:fs'

const suites = JSON.parse(readFileSync(new URL('../tests/suites.json', import.meta.url), 'utf8'))
const suite = process.argv[2]
const patterns = suites[suite]
if (!patterns) {
  console.error(`unknown suite: ${suite} (expected one of ${Object.keys(suites).join(', ')})`)
  process.exit(2)
}
const files = patterns.flatMap(p => globSync(p)).filter(f => !f.includes('node_modules'))
if (files.length === 0) {
  console.error(`[${suite}] NOT_VERIFIED: no tests exist for this gate yet.`)
  process.exit(3)
}
// A populated suite must execute at least one test and may not skip any: a skipped or empty
// suite is not evidence (Codex W0 review M3).
mkdirSync('artifacts/tmp', { recursive: true })
const report = `artifacts/tmp/vitest-${suite}.json`
const r = spawnSync(
  'pnpm',
  ['exec', 'vitest', 'run', '--project', suite, '--reporter=default', '--reporter=json', `--outputFile.json=${report}`, ...process.argv.slice(3)],
  { stdio: 'inherit' },
)
if (r.status !== 0) process.exit(r.status ?? 1)
const { numTotalTests, numPendingTests, numTodoTests } = JSON.parse(readFileSync(report, 'utf8'))
if (numTotalTests === 0) {
  console.error(`[${suite}] FAIL: suite files exist but no test executed.`)
  process.exit(1)
}
if (numPendingTests + numTodoTests > 0) {
  console.error(`[${suite}] FAIL: ${numPendingTests} skipped and ${numTodoTests} todo tests; remove skips or mark the gate NOT_VERIFIED explicitly.`)
  process.exit(1)
}
