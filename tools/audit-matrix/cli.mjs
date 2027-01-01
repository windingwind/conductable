#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/audit-matrix`.
 *
 * Usage:
 *   node tools/audit-matrix/cli.mjs --matrix <matrix.md> [--fixtures <prs.json>] [--check]
 *
 * The matrix is the per-finding audit evidence table, an internal record kept outside the repository;
 * pass its path with `--matrix` or `CONDUCTABLE_AUDIT_MATRIX`. There is no default path.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fetchPrsViaGh, syncAuditMatrix } from './index.mjs'

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  let matrixPath = process.env['CONDUCTABLE_AUDIT_MATRIX']?.trim() || null
  let fixturesPath = null
  let checkOnly = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--matrix' && argv[i + 1]) {
      matrixPath = argv[i + 1]
      i += 1
    } else if (arg === '--fixtures' && argv[i + 1]) {
      fixturesPath = argv[i + 1]
      i += 1
    } else if (arg === '--check') {
      checkOnly = true
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }

  if (!matrixPath) {
    throw new RangeError('Missing matrix path: pass --matrix <matrix.md> or set CONDUCTABLE_AUDIT_MATRIX')
  }

  return {
    matrixPath: resolve(matrixPath),
    fixturesPath: fixturesPath ? resolve(fixturesPath) : null,
    checkOnly,
  }
}

/** @param {string} fixturesPath */
function makeFixtureFetcher(fixturesPath) {
  const list = JSON.parse(readFileSync(fixturesPath, 'utf8'))
  const map = new Map()
  for (const pr of list) {
    if (typeof pr?.number === 'number') map.set(pr.number, pr)
  }
  return () => map
}

try {
  const opts = parseArgs(process.argv.slice(2))
  const result = syncAuditMatrix({
    matrixPath: opts.matrixPath,
    fetchPrs: opts.fixturesPath ? makeFixtureFetcher(opts.fixturesPath) : fetchPrsViaGh,
    checkOnly: opts.checkOnly,
  })
  if (opts.checkOnly && result.changed) {
    process.stderr.write(
      `Audit matrix out of date (${result.updatedFindings.length} finding(s): ${result.updatedFindings.join(', ')})\n`,
    )
    process.exit(1)
  }
  process.stdout.write(
    `Synced ${result.prNumbers.length} PR(s), updated ${result.updatedFindings.length} finding(s) -> ${opts.matrixPath}\n`,
  )
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
