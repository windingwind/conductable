#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/merge-pr` (PROCESS.md §§4–6 guarded self-merge).
 *
 * Usage:
 *   node tools/merge-pr/cli.mjs <N> [--dry-run] [--confirm-needs-resolved] [--repo windingwind/conductable]
 */
import { runMergePr } from './index.mjs'

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  let prNumber = null
  let dryRun = false
  let confirmNeedsResolved = false
  let repo = 'windingwind/conductable'
  let baseBranch = 'integration/m2'

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--confirm-needs-resolved') {
      confirmNeedsResolved = true
    } else if (arg === '--repo' && argv[i + 1]) {
      repo = argv[i + 1]
      i += 1
    } else if (arg === '--base' && argv[i + 1]) {
      baseBranch = argv[i + 1]
      i += 1
    } else if (/^\d+$/.test(arg ?? '') && prNumber === null) {
      prNumber = Number(arg)
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }

  if (prNumber === null || !Number.isInteger(prNumber) || prNumber <= 0) {
    throw new RangeError(
      'Usage: node tools/merge-pr/cli.mjs <PR-number> [--dry-run] [--confirm-needs-resolved] [--repo <owner/repo>]',
    )
  }

  return { prNumber, dryRun, confirmNeedsResolved, repo, baseBranch }
}

try {
  const opts = parseArgs(process.argv.slice(2))
  const result = runMergePr(opts)
  if (result.ok) {
    process.stdout.write(`${result.message}\n`)
    process.exit(0)
  }
  process.stderr.write(`${result.message}\n`)
  process.exit(1)
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
