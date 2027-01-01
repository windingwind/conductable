#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/merge-pr` (owner decision D303 guarded merge train).
 *
 * Subcommands:
 *   node tools/merge-pr/cli.mjs enqueue <N> [--base integration/m2|integration/w2] [--coordinator] [--confirm-needs-resolved] [--train-dir <path>]
 *   node tools/merge-pr/cli.mjs dequeue <N> [--base integration/m2|integration/w2] [--train-dir <path>]
 *   node tools/merge-pr/cli.mjs queue [--base integration/m2|integration/w2] [--train-dir <path>]
 *   node tools/merge-pr/cli.mjs daemon [--base integration/m2|integration/w2] [--dry-run] [--train-dir <path>] [--ci-timeout-min 45]
 *   node tools/merge-pr/cli.mjs --batch [PR1 PR2 ...] [--base integration/m2|integration/w2] [--dry-run] [--coordinator] [--ci-timeout-min 45]
 *   node tools/merge-pr/cli.mjs <N> [--base integration/m2|integration/w2] [--dry-run] [--coordinator] [--confirm-needs-resolved] [--ci-timeout-min 45]
 */
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { runBatchMergeTrain } from './batch.mjs'
import { runTrainDaemonCycle } from './daemon.mjs'
import { AUTHORIZED_BASES, DEFAULT_TRAIN_LOCK_DIR, isAuthorizedBase, M2_BASE, runMergePr } from './index.mjs'
import {
  DEFAULT_TRAIN_DATA_DIR,
  dequeuePr,
  enqueuePr,
  listQueuedEntries,
  orderQueuedEntries,
  readPriorityConfig,
  readPriorityList,
  resolvePriorityFileForBase,
} from './queue.mjs'

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  let command = 'single'
  let startIdx = 0
  if (argv[0] === 'enqueue' || argv[0] === 'dequeue' || argv[0] === 'queue' || argv[0] === 'daemon') {
    command = argv[0]
    startIdx = 1
  }

  const prNumbers = []
  let dryRun = false
  let coordinator = false
  let confirmNeedsResolved = false
  let repo = 'windingwind/conductable'
  let baseBranch = null
  let trainDir = process.env.CONDUCTABLE_MERGE_TRAIN_DIR || DEFAULT_TRAIN_DATA_DIR
  let lockDir = process.env.CONDUCTABLE_MERGE_TRAIN_LOCK || DEFAULT_TRAIN_LOCK_DIR
  let ciTimeoutMs = 45 * 60_000
  let lockTimeoutMs = 90 * 60_000

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--batch') {
      command = 'batch'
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
    } else if (arg === '--train-dir' && argv[i + 1]) {
      trainDir = resolve(argv[i + 1])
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

  if ((command === 'single' || command === 'enqueue' || command === 'dequeue') && prNumbers.length !== 1) {
    throw new RangeError(
      'Usage: node tools/merge-pr/cli.mjs <enqueue|dequeue> <PR-number> [--base integration/m2|integration/w2] [--coordinator] [--train-dir <path>]\n' +
        '       node tools/merge-pr/cli.mjs <queue|daemon> [--base integration/m2|integration/w2] [--dry-run] [--train-dir <path>]\n' +
        '       node tools/merge-pr/cli.mjs <PR-number> [--base integration/m2|integration/w2] [--dry-run] [--coordinator]\n' +
        '       node tools/merge-pr/cli.mjs --batch [PR1 PR2 ...] [--base integration/m2|integration/w2] [--dry-run] [--coordinator]',
    )
  }

  return {
    command,
    prNumber: prNumbers[0] ?? null,
    prNumbers,
    dryRun,
    coordinator,
    confirmNeedsResolved,
    repo,
    baseBranch,
    trainDir,
    lockDir,
    ciTimeoutMs,
    lockTimeoutMs,
  }
}

/** @param {number} prNumber @param {string} repo */
function detectPrBaseBranch(prNumber, repo) {
  const out = execFileSync(
    'gh',
    ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'baseRefName', '--jq', '.baseRefName'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 },
  ).trim()
  if (!out) throw new Error(`Unable to determine base branch for PR #${prNumber}`)
  return out
}

try {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.command === 'enqueue') {
    const resolvedBase = opts.baseBranch ?? detectPrBaseBranch(opts.prNumber, opts.repo)
    if (!isAuthorizedBase(resolvedBase)) {
      throw new RangeError(
        `Refusing enqueue for PR #${opts.prNumber}: base branch "${resolvedBase}" is not allowlisted (allowed: ${AUTHORIZED_BASES.join(', ')})`,
      )
    }
    const entry = enqueuePr({
      prNumber: opts.prNumber,
      baseBranch: resolvedBase,
      coordinator: opts.coordinator,
      confirmNeedsResolved: opts.confirmNeedsResolved,
      trainDir: opts.trainDir,
    })
    process.stdout.write(
      `enqueued #${entry.prNumber} (${entry.baseBranch})${entry.coordinator ? ' (--coordinator)' : ''} at ${entry.enqueuedAt}\n`,
    )
    process.exit(0)
  }
  if (opts.command === 'dequeue') {
    const removed = dequeuePr({ prNumber: opts.prNumber, baseBranch: opts.baseBranch ?? undefined, trainDir: opts.trainDir })
    process.stdout.write(removed ? `dequeued #${opts.prNumber}\n` : `#${opts.prNumber} was not queued\n`)
    process.exit(0)
  }
  if (opts.command === 'queue') {
    const bases = opts.baseBranch ? [opts.baseBranch] : AUTHORIZED_BASES
    const queues = {}
    for (const base of bases) {
      const entries = listQueuedEntries(opts.trainDir, base)
      const priority = readPriorityList(resolvePriorityFileForBase(opts.trainDir, base))
      queues[base] = { priority, ordered: orderQueuedEntries(entries, priority) }
    }
    process.stdout.write(`${JSON.stringify(queues, null, 2)}\n`)
    process.exit(0)
  }
  if (opts.command === 'daemon') {
    const daemonOpts = opts.baseBranch ? { ...opts, baseBranch: opts.baseBranch } : { ...opts, baseBranch: undefined }
    const result = await runTrainDaemonCycle(daemonOpts)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    process.exit(0)
  }
  const effectiveBase = opts.baseBranch ?? M2_BASE
  const priorityCfg = readPriorityConfig(resolvePriorityFileForBase(opts.trainDir, effectiveBase))
  const result =
    opts.command === 'batch'
      ? await runBatchMergeTrain({
          ...opts,
          baseBranch: effectiveBase,
          allowHostSkip: priorityCfg.allowHostSkip,
          priorityNumbers: priorityCfg.priorityNumbers,
        })
      : await runMergePr({ ...opts, baseBranch: effectiveBase })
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
