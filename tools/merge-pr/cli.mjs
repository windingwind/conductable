#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/merge-pr` (owner decision D303 guarded merge train).
 *
 * Single-PR mode:
 *   node tools/merge-pr/cli.mjs <N> [--dry-run] [--coordinator] [--confirm-needs-resolved] [--base integration/m2] [--repo windingwind/conductable] [--ci-timeout-min 45] [--lock-dir <path>]
 *
 * Batched merge-train mode (combines queued PRs onto `train/<batch-id>`, tests once, bisects on red):
 *   node tools/merge-pr/cli.mjs --batch [PR1 PR2 ...] [--dry-run] [--coordinator] [--confirm-needs-resolved] [--repo windingwind/conductable] [--ci-timeout-min 45] [--lock-dir <path>]
 */
import { resolve } from 'node:path'
import { runBatchMergeTrain } from './batch.mjs'
import { DEFAULT_TRAIN_LOCK_DIR, runMergePr } from './index.mjs'

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  const prNumbers = []
  let batch = false
  let dryRun = false
  let coordinator = false
  let confirmNeedsResolved = false
  let repo = 'windingwind/conductable'
  let baseBranch = 'integration/m2'
  let lockDir = process.env.CONDUCTABLE_MERGE_TRAIN_LOCK || DEFAULT_TRAIN_LOCK_DIR
  let ciTimeoutMs = 45 * 60_000
  let lockTimeoutMs = 90 * 60_000

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--batch') {
      batch = true
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--coordinator') {
      coordinator = true
    } else if (arg === '--confirm-needs-resolved') {
      confirmNeedsResolved = true
    } else if (arg === '--repo' && argv[i + 1]) {
      repo = argv[i + 1]
      i += 1
    } else if (arg === '--base' && argv[i + 1]) {
      baseBranch = argv[i + 1]
      i += 1
    } else if (arg === '--lock-dir' && argv[i + 1]) {
      lockDir = resolve(argv[i + 1])
      i += 1
    } else if (arg === '--ci-timeout-min' && argv[i + 1]) {
      const mins = Number(argv[i + 1])
      if (!Number.isFinite(mins) || mins <= 0) {
        throw new RangeError(`Invalid --ci-timeout-min value: ${argv[i + 1]}`)
      }
      ciTimeoutMs = Math.round(mins * 60_000)
      i += 1
    } else if (arg === '--lock-timeout-min' && argv[i + 1]) {
      const mins = Number(argv[i + 1])
      if (!Number.isFinite(mins) || mins <= 0) {
        throw new RangeError(`Invalid --lock-timeout-min value: ${argv[i + 1]}`)
      }
      lockTimeoutMs = Math.round(mins * 60_000)
      i += 1
    } else if (/^\d+$/.test(arg ?? '')) {
      prNumbers.push(Number(arg))
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }

  if (!batch && (prNumbers.length !== 1 || !Number.isInteger(prNumbers[0]) || prNumbers[0] <= 0)) {
    throw new RangeError(
      'Usage: node tools/merge-pr/cli.mjs <PR-number> [--dry-run] [--coordinator] [--confirm-needs-resolved] [--ci-timeout-min <minutes>]\n' +
        '       node tools/merge-pr/cli.mjs --batch [PR1 PR2 ...] [--dry-run] [--coordinator] [--ci-timeout-min <minutes>]',
    )
  }

  return {
    batch,
    prNumber: prNumbers[0] ?? null,
    prNumbers,
    dryRun,
    coordinator,
    confirmNeedsResolved,
    repo,
    baseBranch,
    lockDir,
    ciTimeoutMs,
    lockTimeoutMs,
  }
}

try {
  const opts = parseArgs(process.argv.slice(2))
  const result = opts.batch ? await runBatchMergeTrain(opts) : await runMergePr(opts)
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
