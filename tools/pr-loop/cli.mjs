#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/pr-loop` (directive D303 §2).
 *
 * Usage:
 *   node tools/pr-loop/cli.mjs [--dry-run] [--repo windingwind/conductable] [--base integration/m2] [--state-file <path>] [--log-file <path>]
 */
import { resolve } from 'node:path'
import { DEFAULT_LOG_FILE, DEFAULT_STATE_FILE, runPrLoop } from './index.mjs'

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  let dryRun = false
  let repo = 'windingwind/conductable'
  let baseBranch = 'integration/m2'
  let stateFile = DEFAULT_STATE_FILE
  let logFile = DEFAULT_LOG_FILE

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--repo' && argv[i + 1]) {
      repo = argv[i + 1]
      i += 1
    } else if (arg === '--base' && argv[i + 1]) {
      baseBranch = argv[i + 1]
      i += 1
    } else if (arg === '--state-file' && argv[i + 1]) {
      stateFile = resolve(argv[i + 1])
      i += 1
    } else if (arg === '--log-file' && argv[i + 1]) {
      logFile = resolve(argv[i + 1])
      i += 1
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }

  return { dryRun, repo, baseBranch, stateFile, logFile }
}

try {
  const opts = parseArgs(process.argv.slice(2))
  const summary = runPrLoop(opts)
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
