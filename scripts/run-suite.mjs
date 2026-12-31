// Runs one vitest suite. A suite with zero test files is NOT a pass: it exits 3 and prints
// NOT_VERIFIED so CI and release gates cannot mistake an empty suite for success.
import { spawnSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'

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
const r = spawnSync('pnpm', ['exec', 'vitest', 'run', '--project', suite, ...process.argv.slice(3)], { stdio: 'inherit' })
process.exit(r.status ?? 1)
