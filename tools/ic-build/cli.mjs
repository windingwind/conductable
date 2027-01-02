#!/usr/bin/env node
/**
 * CLI entrypoint for `tools/ic-build` (M2 Integration Candidate assembly).
 *
 * Usage:
 *   node tools/ic-build/cli.mjs [--dry-run] [--date YYYYMMDD] [--out-dir <path>] [--repo owner/name]
 *   node tools/ic-build/cli.mjs --evidence-only [--dry-run] [--out-dir <path>] [--output docs/delivery/M2-evidence.md]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { checkPinnedPnpmVersion, collectAcceptedCandidateShas, createLiveIcAdapter, generateM2Evidence, runIcBuild } from './index.mjs'
import { generateW2Evidence, runW2IcBuild } from './w2.mjs'

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  let dryRun = false
  let evidenceOnly = false
  let wave = 'm2'
  let dateStamp
  let outDir
  let output
  let repo = 'windingwind/conductable'
  let mainBranch = 'main'
  let integrationBranch

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--evidence-only') {
      evidenceOnly = true
    } else if (arg === '--wave' && argv[i + 1]) {
      const val = argv[i + 1].toLowerCase()
      if (val !== 'm2' && val !== 'w2') {
        throw new RangeError(`Invalid --wave "${argv[i + 1]}" (expected m2 or w2)`)
      }
      wave = val
      i += 1
    } else if (arg === '--date' && argv[i + 1]) {
      dateStamp = argv[i + 1]
      i += 1
    } else if (arg === '--out-dir' && argv[i + 1]) {
      outDir = resolve(argv[i + 1])
      i += 1
    } else if (arg === '--output' && argv[i + 1]) {
      output = resolve(argv[i + 1])
      i += 1
    } else if (arg === '--repo' && argv[i + 1]) {
      repo = argv[i + 1]
      i += 1
    } else if (arg === '--main' && argv[i + 1]) {
      mainBranch = argv[i + 1]
      i += 1
    } else if (arg === '--integration' && argv[i + 1]) {
      integrationBranch = argv[i + 1]
      i += 1
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }
  return {
    dryRun,
    evidenceOnly,
    wave,
    dateStamp,
    outDir,
    output,
    repo,
    mainBranch,
    integrationBranch: integrationBranch ?? (wave === 'w2' ? 'integration/w2' : 'integration/m2'),
  }
}

/** @param {string} p */
function canonicalPath(p) {
  const abs = resolve(p)
  if (existsSync(abs)) return realpathSync(abs)
  const parent = dirname(abs)
  if (parent !== abs && existsSync(parent)) {
    return join(realpathSync(parent), abs.slice(parent.length + 1))
  }
  return abs
}

/**
 * Ensures a `--dry-run` destination never points inside a tracked repository path:
 * if `targetPath` is inside `repoRoot`, it MUST be inside `<repoRoot>/artifacts/tmp/`.
 * @param {string} targetPath
 * @param {string} repoRoot
 */
function assertSafeDryRunPath(targetPath, repoRoot) {
  const absRepo = canonicalPath(repoRoot)
  const absTarget = canonicalPath(targetPath)
  const relToRepo = relative(absRepo, absTarget)
  const insideRepo = relToRepo === '' || (!relToRepo.startsWith('..') && !relToRepo.startsWith('/'))
  if (!insideRepo) return
  const allowedTmpRoot = join(absRepo, 'artifacts', 'tmp')
  const relToTmp = relative(allowedTmpRoot, absTarget)
  const insideTmp = relToTmp === '' || (!relToTmp.startsWith('..') && !relToTmp.startsWith('/'))
  if (!insideTmp) {
    throw new RangeError(
      `Refusing --dry-run write to tracked repository path (${absTarget}); dry-run outputs inside the repo must live under ${allowedTmpRoot}`,
    )
  }
}

try {
  const opts = parseArgs(process.argv.slice(2))
  const repoRoot = process.cwd()
  const pnpmCheck = checkPinnedPnpmVersion({ repoRoot })
  if (!pnpmCheck.ok) {
    process.stderr.write(`${pnpmCheck.message}\n`)
    process.exit(1)
  }
  if (opts.dryRun && opts.outDir) {
    assertSafeDryRunPath(opts.outDir, repoRoot)
  }
  if (opts.evidenceOnly) {
    const isW2 = opts.wave === 'w2'
    const evidenceDocName = isW2 ? 'W2-evidence.md' : 'M2-evidence.md'
    const dryRunOutDir = opts.outDir ?? resolve(repoRoot, isW2 ? 'artifacts/tmp/ic-w2' : 'artifacts/tmp/ic')
    if (opts.dryRun && opts.output) {
      assertSafeDryRunPath(opts.output, repoRoot)
    }
    let candidateSha = 'unknown'
    try {
      candidateSha = execFileSync('git', ['rev-parse', `origin/${opts.integrationBranch}`], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    } catch {
      // Fallback to unknown if git ref is unavailable
    }
    const gitAdapter = createLiveIcAdapter({ repo: opts.repo, repoRoot })
    const acceptedCandidateShas = collectAcceptedCandidateShas(gitAdapter, candidateSha)
    const generateFn = isW2 ? generateW2Evidence : generateM2Evidence
    const res = generateFn({
      repoRoot,
      candidateSha,
      acceptedCandidateShas,
      candidateBranch: opts.integrationBranch,
    })
    const target = opts.dryRun
      ? (opts.output ?? join(dryRunOutDir, evidenceDocName))
      : (opts.output ?? resolve(repoRoot, `docs/delivery/${evidenceDocName}`))
    const indexTarget = join(dirname(target), 'evidence-index.md')
    if (opts.dryRun) {
      assertSafeDryRunPath(target, repoRoot)
      assertSafeDryRunPath(indexTarget, repoRoot)
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, res.markdown, 'utf8')
    writeFileSync(indexTarget, res.evidenceIndexMarkdown, 'utf8')
    process.stdout.write(
      isW2
        ? `Wrote ${target} and ${indexTarget} (${res.rowCount} requirement rows, ${res.tradeOffCount} trade-offs; W2:PASS=${res.counts.PASS}, W2:NOT_VERIFIED=${res.counts.NOT_VERIFIED})\n`
        : `Wrote ${target} and ${indexTarget} (${res.rowCount} requirement rows, ${res.tradeOffCount} trade-offs; M2:PASS=${res.counts.PASS}, M2:NOT_VERIFIED=${res.counts.NOT_VERIFIED}, OutOfM2=${res.counts.OUT_OF_M2_SCOPE})\n`,
    )
    process.exit(0)
  }

  const result = opts.wave === 'w2' ? runW2IcBuild(opts) : runIcBuild(opts)
  if (!result.ok) {
    if (result.mainSha || result.integrationSha) {
      process.stderr.write(`origin/${opts.mainBranch}: ${result.mainSha ?? 'unresolved'}\n`)
      process.stderr.write(`origin/${opts.integrationBranch}: ${result.integrationSha ?? 'unresolved'}\n`)
    }
    process.stderr.write(`${result.message}\n`)
    process.exit(1)
  }

  process.stdout.write(`origin/${opts.mainBranch}: ${result.mainSha}\n`)
  process.stdout.write(`origin/${opts.integrationBranch}: ${result.integrationSha}\n\n`)
  process.stdout.write(`${result.message}\n\n`)
  process.stdout.write(`=== Diffstat (${opts.mainBranch}..${opts.integrationBranch}) ===\n`)
  process.stdout.write(`${result.diffstat}\n\n`)
  process.stdout.write(
    `=== Files present on ${opts.mainBranch} but absent on ${opts.integrationBranch} (${result.removedFromMain.length}) ===\n`,
  )
  if (result.removedFromMain.length === 0) {
    process.stdout.write('(none)\n')
  } else {
    for (const file of result.removedFromMain) {
      process.stdout.write(`- ${file}\n`)
    }
  }
  const defaultOutDir = resolve(process.cwd(), opts.wave === 'w2' ? 'artifacts/tmp/ic-w2' : 'artifacts/tmp/ic')
  process.stdout.write(`\nArtifacts written under: ${opts.outDir ?? defaultOutDir}\n`)
  process.exit(0)
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
