#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/ic-dryrun`.
 *
 * Usage:
 *   node tools/ic-dryrun/cli.mjs [--base origin/integration/m2] [--out docs/delivery/ic-dryrun.md] [--gates]
 */
import { resolve } from 'node:path'
import { runIcDryRun } from './index.mjs'

/**
 * @param {readonly string[]} argv
 */
function parseArgs(argv) {
  let baseRef = 'origin/integration/m2'
  let outputPath = 'docs/delivery/ic-dryrun.md'
  let skipFetch = false
  let skipInstall = false
  let gates = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--base' && argv[i + 1]) {
      baseRef = argv[i + 1]
      i += 1
    } else if (arg === '--out' && argv[i + 1]) {
      outputPath = argv[i + 1]
      i += 1
    } else if (arg === '--skip-fetch') {
      skipFetch = true
    } else if (arg === '--skip-install') {
      skipInstall = true
    } else if (arg === '--gates') {
      gates = true
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }

  return { repoRoot: resolve('.'), baseRef, outputPath, skipFetch, skipInstall, gates }
}

try {
  const opts = parseArgs(process.argv.slice(2))
  const result = runIcDryRun(opts)
  const conflicts = result.merges.filter(m => m.status !== 'merged').length
  const failedSuites = result.suites.filter(s => s.status === 'FAIL').length
  process.stdout.write(
    `IC dry-run complete -> ${result.outputPath} (head=${result.combinedHead.slice(0, 7)}, merges=${result.merges.length}, conflicts=${conflicts}, failedSuites=${failedSuites})\n`,
  )
  if (result.installError) {
    process.stderr.write(`${result.installError}\n`)
    process.exit(1)
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
