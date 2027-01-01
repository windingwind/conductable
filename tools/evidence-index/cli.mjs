#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/evidence-index`.
 *
 * Usage:
 *   node tools/evidence-index/cli.mjs [--evidence-dir artifacts/evidence] [--out docs/delivery/evidence-index.md] [--check]
 */
import { resolve } from 'node:path'
import { EvidenceIndexError, generateEvidenceIndex } from './index.mjs'

/**
 * Parses CLI flags into options.
 * @param {readonly string[]} argv
 */
function parseArgs(argv) {
  let evidenceDir = 'artifacts/evidence'
  let outputPath = 'docs/delivery/evidence-index.md'
  let checkOnly = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--evidence-dir' && argv[i + 1]) {
      evidenceDir = argv[i + 1]
      i += 1
    } else if (arg === '--out' && argv[i + 1]) {
      outputPath = argv[i + 1]
      i += 1
    } else if (arg === '--check') {
      checkOnly = true
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }

  return {
    evidenceDir: resolve(evidenceDir),
    displayPrefix: evidenceDir.replaceAll('\\', '/').replace(/\/+$/, ''),
    outputPath: resolve(outputPath),
    checkOnly,
  }
}

try {
  const opts = parseArgs(process.argv.slice(2))
  const result = generateEvidenceIndex(opts)
  if (opts.checkOnly && result.changed) {
    process.stderr.write(`Evidence index is out of date: ${opts.outputPath}\n`)
    process.exit(1)
  }
  process.stdout.write(`Indexed ${result.entries.length} test(s) -> ${opts.outputPath}\n`)
} catch (err) {
  if (err instanceof EvidenceIndexError) {
    process.stderr.write(`${err.message}\n`)
    process.exit(1)
  }
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
