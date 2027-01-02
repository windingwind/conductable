#!/usr/bin/env node
/**
 * Content-addressed RC baseline packer and frozen-artifact verifier for `COMP-01`
 * (spec p.36, ADR-0004).
 *
 * Separates two distinct responsibilities:
 * 1. **Freeze / rehearsal packing** (`packBaselineFromGitRef`): exports `@conductable/api-v1`
 *    and `fixtures/legacy-plugins/rc-consumer` from a pinned git ref via `git archive`, compiles
 *    and packs `@conductable/api-v1` into a content-addressed tarball
 *    (`conductable-api-v1-<sha256-prefix>.tgz`), pre-compiles `rc-consumer` against that tarball,
 *    and writes `baseline-manifest.json` + `SHA256SUMS`. Source-rebuilt runs are rehearsal-only
 *    and must always report `NOT_VERIFIED`.
 * 2. **Frozen-artifact verification** (`verifyFrozenBaselineArtifacts` +
 *    `runUnmodifiedConsumerAgainstTarball`): consumes the retained RC tarball and pre-compiled
 *    consumer from `baselineDir` with ZERO compilation, verifying `baseline-manifest.json`,
 *    `SHA256SUMS`, package version, exports, and independently pinned SHA-256 digests from
 *    `fixtures/legacy-plugins/comp01-baseline.json`.
 *
 * Usage:
 *   node scripts/compat/pack-rc-baseline.mjs [--ref <git-ref>] [--out <dir>] [--baseline <path>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildApiReport } from '../api-report.mjs'
import { extractTarballToNodeModules, sha256Hex } from './build-rc-fixture.mjs'

const DEFAULT_BASELINE_REL = 'fixtures/legacy-plugins/comp01-baseline.json'
const PACKAGE_REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../..')
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** Required third-party example packages for a runnable frozen-RC baseline (`COMP-01` / ADR-0009). */
export const REQUIRED_COMP01_EXAMPLE_PACKAGES = Object.freeze([
  '@conductable/example-provider',
  '@conductable/example-policy',
  '@conductable/example-custom-client',
])

const EXAMPLE_PACKAGE_DIRS = Object.freeze([
  { packageName: '@conductable/example-provider', relDir: 'examples/provider' },
  { packageName: '@conductable/example-policy', relDir: 'examples/policy' },
  { packageName: '@conductable/example-custom-client', relDir: 'examples/custom-client' },
])

/**
 * Invokes the pinned pnpm (`npm_execpath` when invoked via pnpm, otherwise `corepack pnpm`).
 * @param {readonly string[]} args
 * @param {{ cwd: string }} opts
 */
function runPnpm(args, opts) {
  const execPath = process.env['npm_execpath']
  if (execPath && execPath.includes('pnpm')) {
    return execFileSync(process.execPath, [execPath, ...args], { cwd: opts.cwd, encoding: 'utf8' })
  }
  return execFileSync('corepack', ['pnpm', ...args], { cwd: opts.cwd, encoding: 'utf8' })
}

/**
 * @typedef {{
 *   baselineId: string,
 *   isRealFrozenRc: boolean,
 *   examplesRunnableInBaseline?: boolean,
 *   gitRef: string,
 *   gitDirty?: boolean,
 *   retainedArtifactsDir?: string | null,
 *   packageName: string,
 *   packageVersion: string,
 *   consumerPath: string,
 *   contractReportSha256: string,
 *   pinnedTarballSha256: string | null,
 *   pinnedConsumerSha256: string | null,
 *   expectedExports: string[],
 *   examples?: Array<{
 *     packageName: string,
 *     packageVersion: string,
 *     tarball: string,
 *     bytes: number,
 *     tarballSha256: string,
 *   }>,
 *   notes?: string,
 * }} Comp01Baseline
 */

/**
 * Validates a pinned COMP-01 baseline descriptor object.
 * @param {unknown} parsed
 * @param {string} [sourceLabel]
 * @returns {Comp01Baseline}
 */
export function validateComp01Baseline(parsed, sourceLabel = 'comp01-baseline') {
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid COMP-01 baseline descriptor: ${sourceLabel}`)
  }
  const obj = /** @type {Record<string, unknown>} */ (parsed)
  for (const field of [
    'baselineId',
    'gitRef',
    'packageName',
    'packageVersion',
    'consumerPath',
    'contractReportSha256',
  ]) {
    if (typeof obj[field] !== 'string' || String(obj[field]).trim().length === 0) {
      throw new Error(`COMP-01 baseline missing required string field "${field}": ${sourceLabel}`)
    }
  }
  if (!SHA256_HEX_RE.test(String(obj.contractReportSha256))) {
    throw new Error(`COMP-01 baseline has invalid contractReportSha256: ${sourceLabel}`)
  }
  if (typeof obj.isRealFrozenRc !== 'boolean') {
    throw new Error(`COMP-01 baseline missing boolean field "isRealFrozenRc": ${sourceLabel}`)
  }
  if (!Array.isArray(obj.expectedExports) || obj.expectedExports.length === 0) {
    throw new Error(`COMP-01 baseline missing non-empty array "expectedExports": ${sourceLabel}`)
  }
  if (obj.isRealFrozenRc) {
    if (obj.gitDirty === true) {
      throw new Error(
        `COMP-01 baseline with isRealFrozenRc=true requires clean provenance (gitDirty: false): ${sourceLabel}`,
      )
    }
    for (const pinField of ['pinnedTarballSha256', 'pinnedConsumerSha256']) {
      if (typeof obj[pinField] !== 'string' || !SHA256_HEX_RE.test(obj[pinField])) {
        throw new Error(
          `COMP-01 baseline with isRealFrozenRc=true requires 64-hex "${pinField}": ${sourceLabel}`,
        )
      }
    }
  } else {
    for (const pinField of ['pinnedTarballSha256', 'pinnedConsumerSha256']) {
      if (obj[pinField] !== undefined && obj[pinField] !== null && !SHA256_HEX_RE.test(String(obj[pinField]))) {
        throw new Error(`COMP-01 baseline has invalid optional "${pinField}": ${sourceLabel}`)
      }
    }
  }
  if (obj.examples !== undefined) {
    if (!Array.isArray(obj.examples)) {
      throw new Error(`COMP-01 baseline field "examples" must be an array: ${sourceLabel}`)
    }
    for (const [idx, rawEx] of obj.examples.entries()) {
      if (!rawEx || typeof rawEx !== 'object') {
        throw new Error(`COMP-01 baseline examples[${idx}] must be an object: ${sourceLabel}`)
      }
      const ex = /** @type {Record<string, unknown>} */ (rawEx)
      for (const f of ['packageName', 'packageVersion', 'tarball']) {
        if (typeof ex[f] !== 'string' || String(ex[f]).trim().length === 0) {
          throw new Error(`COMP-01 baseline examples[${idx}] missing string "${f}": ${sourceLabel}`)
        }
      }
      if (typeof ex.bytes !== 'number' || !Number.isInteger(ex.bytes) || ex.bytes <= 0) {
        throw new Error(`COMP-01 baseline examples[${idx}] requires positive integer "bytes": ${sourceLabel}`)
      }
      if (typeof ex.tarballSha256 !== 'string' || !SHA256_HEX_RE.test(ex.tarballSha256)) {
        throw new Error(`COMP-01 baseline examples[${idx}] requires 64-hex "tarballSha256": ${sourceLabel}`)
      }
    }
  }
  if (obj.isRealFrozenRc && obj.examplesRunnableInBaseline === true) {
    const present = new Set(
      Array.isArray(obj.examples)
        ? obj.examples.map((e) => /** @type {{ packageName: string }} */ (e).packageName)
        : [],
    )
    const missing = REQUIRED_COMP01_EXAMPLE_PACKAGES.filter((pkg) => !present.has(pkg))
    if (missing.length > 0) {
      throw new Error(
        `COMP-01 baseline with examplesRunnableInBaseline=true is missing required examples (${missing.join(', ')}): ${sourceLabel}`,
      )
    }
  }
  return /** @type {Comp01Baseline} */ (obj)
}

/**
 * Loads and validates the pinned COMP-01 baseline descriptor from disk.
 * @param {string} repoRoot
 * @param {string} [baselineRelPath]
 */
export function loadComp01Baseline(repoRoot, baselineRelPath = DEFAULT_BASELINE_REL) {
  const fullPath = resolve(repoRoot, baselineRelPath)
  const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
  return validateComp01Baseline(parsed, fullPath)
}

/**
 * Resolves the retained frozen RC artifact directory from `CONDUCTABLE_COMP01_FROZEN_DIR`
 * or falls back to `baseline.retainedArtifactsDir` relative to `repoRoot` when configured.
 * @param {string} repoRoot
 * @param {Comp01Baseline} baseline
 * @param {string | undefined} [envDir]
 * @returns {string | undefined}
 */
export function resolveFrozenBaselineDir(repoRoot, baseline, envDir = process.env['CONDUCTABLE_COMP01_FROZEN_DIR']) {
  if (envDir && envDir.trim().length > 0) return resolve(envDir.trim())
  if (baseline.retainedArtifactsDir && baseline.retainedArtifactsDir.trim().length > 0) {
    return resolve(repoRoot, baseline.retainedArtifactsDir.trim())
  }
  return undefined
}

/**
 * Computes the honest COMP-01 verification status.
 *
 * - `isRealFrozenRc === false`: ALWAYS returns `'NOT_VERIFIED'` (source-rebuilt rehearsal can never
 *   claim `PASS`).
 * - `isRealFrozenRc === true`: requires `usedRetainedFrozenArtifacts === true`; throws if a caller
 *   attempts to emit `PASS` without retained frozen artifacts.
 *
 * @param {{ baseline: { isRealFrozenRc: boolean }, usedRetainedFrozenArtifacts: boolean }} opts
 * @returns {'PASS' | 'NOT_VERIFIED'}
 */
export function resolveComp01Status(opts) {
  if (!opts.baseline.isRealFrozenRc) {
    return 'NOT_VERIFIED'
  }
  if (!opts.usedRetainedFrozenArtifacts) {
    throw new Error(
      'COMP-01 cannot emit PASS with isRealFrozenRc=true without retained frozen RC artifacts verified against independently pinned hashes',
    )
  }
  return 'PASS'
}

/**
 * Computes the honest aggregate COMP-01 frozen-RC manifest status (ADR-0009, A-L6-03).
 *
 * - Never returns `'PASS'` while `baseline.examplesRunnableInBaseline` is `false` or omitted.
 * - Throws if a caller attempts to assert `frozenExamplesRunnableVerified: true` against a
 *   baseline where `examplesRunnableInBaseline !== true`.
 *
 * @param {{
 *   baseline: { isRealFrozenRc: boolean, examplesRunnableInBaseline?: boolean },
 *   usedRetainedFrozenArtifacts: boolean,
 *   frozenExamplesRunnableVerified: boolean,
 * }} opts
 * @returns {'PASS' | 'NOT_VERIFIED'}
 */
export function resolveComp01AggregateStatus(opts) {
  const consumerStatus = resolveComp01Status(opts)
  if (opts.baseline.examplesRunnableInBaseline !== true) {
    if (opts.frozenExamplesRunnableVerified) {
      throw new Error(
        'COMP-01 cannot claim frozenExamplesRunnableVerified=true while examplesRunnableInBaseline is false (A-L6-03)',
      )
    }
    return 'NOT_VERIFIED'
  }
  if (consumerStatus !== 'PASS' || !opts.frozenExamplesRunnableVerified) {
    return 'NOT_VERIFIED'
  }
  return 'PASS'
}

/**
 * Resolves `gitRef` to a full 40-character commit SHA inside `repoRoot`.
 * @param {string} repoRoot
 * @param {string} gitRef
 */
export function resolveGitCommit(repoRoot, gitRef) {
  return execFileSync('git', ['rev-parse', '--verify', `${gitRef}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim()
}

/**
 * Extracts `paths` from `commit` into `destDir` using `git archive` (no working-tree mutation).
 * @param {string} repoRoot
 * @param {string} commit
 * @param {readonly string[]} paths
 * @param {string} destDir
 */
function exportFromGitCommit(repoRoot, commit, paths, destDir) {
  mkdirSync(destDir, { recursive: true })
  const archive = execFileSync('git', ['archive', '--format=tar', commit, '--', ...paths], {
    cwd: repoRoot,
    maxBuffer: 32 * 1024 * 1024,
  })
  const untar = spawnSync('tar', ['-xf', '-', '-C', destDir], { input: archive, encoding: 'utf8' })
  if (untar.status !== 0) {
    throw new Error(`Failed to extract git archive for ${commit}: ${untar.stderr}`)
  }
}

/**
 * Packs a compiled `packages/api-v1` directory into a content-addressed `.tgz` inside `tarDir`.
 * @param {string} apiPkgDir
 * @param {string} tarDir
 */
function packContentAddressedTarball(apiPkgDir, tarDir) {
  mkdirSync(tarDir, { recursive: true })
  const tmpTarDir = join(tarDir, '.pack-tmp')
  rmSync(tmpTarDir, { recursive: true, force: true })
  mkdirSync(tmpTarDir, { recursive: true })
  try {
    const packOut = runPnpm(['pack', '--pack-destination', tmpTarDir, '--json'], { cwd: apiPkgDir })
    const packInfo = JSON.parse(packOut)
    const rawName = String(packInfo.filename ?? '').split(/[\\/]/).pop() ?? ''
    if (!rawName) throw new Error('pnpm pack did not report a tarball filename')
    const rawPath = join(tmpTarDir, rawName)
    const bytes = readFileSync(rawPath)
    const tarballSha256 = sha256Hex(bytes)
    const tarballName = `conductable-api-v1-${tarballSha256.slice(0, 12)}.tgz`
    const tarballPath = join(tarDir, tarballName)
    copyFileSync(rawPath, tarballPath)
    return { tarballName, tarballPath, tarballSha256, tarballBytes: statSync(tarballPath).size }
  } finally {
    rmSync(tmpTarDir, { recursive: true, force: true })
  }
}

/**
 * Packs the current working tree's compiled `packages/api-v1` into a content-addressed tarball.
 * @param {string} repoRoot
 * @param {string} outDir
 */
export function packCurrentApiV1Tarball(repoRoot, outDir) {
  const apiPkgDir = join(resolve(repoRoot), 'packages/api-v1')
  const contractReportSha256 = sha256Hex(buildApiReport(apiPkgDir))
  const packed = packContentAddressedTarball(apiPkgDir, join(resolve(outDir), 'current-tarballs'))
  return { ...packed, contractReportSha256 }
}

/**
 * Packs the current working tree's three example packages (`examples/provider`, `examples/policy`,
 * `examples/custom-client`) into tarballs inside `outDir/current-examples` without mutating source.
 * @param {string} repoRoot
 * @param {string} outDir
 */
export function packCurrentExampleTarballs(repoRoot, outDir) {
  const root = resolve(repoRoot)
  const destDir = join(resolve(outDir), 'current-examples')
  mkdirSync(destDir, { recursive: true })
  /** @type {Array<{ packageName: string, packageVersion: string, tarballPath: string, tarballSha256: string, bytes: number }>} */
  const packed = []
  for (const entry of EXAMPLE_PACKAGE_DIRS) {
    const pkgDir = join(root, entry.relDir)
    const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    if (pkgJson.name !== entry.packageName) {
      throw new Error(`Expected ${entry.packageName} in ${pkgDir}, found ${String(pkgJson.name)}`)
    }
    const tmpDir = join(destDir, `.pack-${entry.packageName.replace(/[^a-z0-9-]/gi, '-')}`)
    rmSync(tmpDir, { recursive: true, force: true })
    mkdirSync(tmpDir, { recursive: true })
    try {
      const packOut = runPnpm(['pack', '--pack-destination', tmpDir, '--json'], { cwd: pkgDir })
      const packInfo = JSON.parse(packOut)
      const rawName = String(packInfo.filename ?? '').split(/[\\/]/).pop() ?? ''
      if (!rawName) throw new Error(`pnpm pack did not report a tarball filename for ${entry.packageName}`)
      const rawPath = join(tmpDir, rawName)
      const buf = readFileSync(rawPath)
      const tarballSha256 = sha256Hex(buf)
      const tarballPath = join(destDir, rawName)
      copyFileSync(rawPath, tarballPath)
      packed.push({
        packageName: entry.packageName,
        packageVersion: String(pkgJson.version ?? '0.0.0'),
        tarballPath,
        tarballSha256,
        bytes: statSync(tarballPath).size,
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }
  return packed
}

/**
 * Exports `@conductable/api-v1` and the RC consumer from `gitRef`, builds and packs the baseline
 * into a content-addressed tarball, pre-compiles `rc-consumer` against that tarball, and writes
 * `baseline-manifest.json` + `SHA256SUMS`.
 *
 * @param {{
 *   repoRoot: string,
 *   gitRef: string,
 *   outDir: string,
 *   baselineId?: string,
 *   consumerPath?: string,
 *   packageName?: string,
 *   expectedPackageVersion?: string,
 *   expectedReportSha256?: string,
 *   expectedExports?: readonly string[],
 * }} opts
 */
export function packBaselineFromGitRef(opts) {
  const repoRoot = resolve(opts.repoRoot)
  const outDir = resolve(opts.outDir)
  const consumerPath = opts.consumerPath ?? 'fixtures/legacy-plugins/rc-consumer'
  const packageName = opts.packageName ?? '@conductable/api-v1'
  const resolvedCommit = resolveGitCommit(repoRoot, opts.gitRef)

  const stageDir = join(outDir, 'baseline-src')
  rmSync(stageDir, { recursive: true, force: true })
  exportFromGitCommit(repoRoot, resolvedCommit, ['tsconfig.base.json', 'packages/api-v1', consumerPath], stageDir)

  const apiPkgDir = join(stageDir, 'packages/api-v1')
  const pkgJson = JSON.parse(readFileSync(join(apiPkgDir, 'package.json'), 'utf8'))
  if (pkgJson.name !== packageName) {
    throw new Error(`Baseline package name mismatch at ${resolvedCommit}: expected ${packageName}, got ${pkgJson.name}`)
  }
  if (opts.expectedPackageVersion && pkgJson.version !== opts.expectedPackageVersion) {
    throw new Error(
      `Baseline package version mismatch at ${resolvedCommit}: expected ${opts.expectedPackageVersion}, got ${pkgJson.version}`,
    )
  }

  const tscBin = join(repoRoot, 'node_modules/.bin/tsc')
  const buildApi = spawnSync(tscBin, ['-p', join(apiPkgDir, 'tsconfig.json')], { encoding: 'utf8' })
  if (buildApi.status !== 0) {
    throw new Error(`Failed to build baseline @conductable/api-v1 at ${resolvedCommit}:\n${buildApi.stdout}\n${buildApi.stderr}`)
  }

  const contractReportSha256 = sha256Hex(buildApiReport(apiPkgDir))
  if (opts.expectedReportSha256 && contractReportSha256 !== opts.expectedReportSha256) {
    throw new Error(
      `Baseline contractReportSha256 mismatch at ${resolvedCommit}: expected ${opts.expectedReportSha256}, got ${contractReportSha256}`,
    )
  }

  const actualExports = Object.keys(pkgJson.exports ?? {}).toSorted()
  if (opts.expectedExports) {
    const expectedSorted = [...opts.expectedExports].toSorted()
    if (JSON.stringify(actualExports) !== JSON.stringify(expectedSorted)) {
      throw new Error(
        `Baseline exports mismatch at ${resolvedCommit}: expected ${JSON.stringify(expectedSorted)}, got ${JSON.stringify(actualExports)}`,
      )
    }
  }

  const tarDir = join(outDir, 'tarballs')
  const packed = packContentAddressedTarball(apiPkgDir, tarDir)

  const consumerDir = join(outDir, 'consumer')
  rmSync(consumerDir, { recursive: true, force: true })
  exportFromGitCommit(repoRoot, resolvedCommit, [consumerPath], join(outDir, '.consumer-stage'))
  mkdirSync(consumerDir, { recursive: true })
  const stagedConsumer = join(outDir, '.consumer-stage', consumerPath)
  cpSync(stagedConsumer, consumerDir, { recursive: true })
  rmSync(join(outDir, '.consumer-stage'), { recursive: true, force: true })

  extractTarballToNodeModules(packed.tarballPath, consumerDir, packageName)
  const buildConsumer = spawnSync(tscBin, ['-p', join(consumerDir, 'tsconfig.json')], { encoding: 'utf8' })
  if (buildConsumer.status !== 0) {
    throw new Error(
      `Failed to compile baseline RC consumer at ${resolvedCommit}:\n${buildConsumer.stdout}\n${buildConsumer.stderr}`,
    )
  }

  const compiledEntry = join(consumerDir, 'dist/consumer.js')
  const compiledConsumerSha256 = sha256Hex(readFileSync(compiledEntry))

  const manifest = {
    schemaVersion: 1,
    baselineId: opts.baselineId ?? `git-${resolvedCommit.slice(0, 7)}`,
    gitRef: opts.gitRef,
    resolvedCommit,
    gitDirty: false,
    packageName,
    packageVersion: pkgJson.version,
    contractReportSha256,
    exports: actualExports,
    tarball: `tarballs/${packed.tarballName}`,
    tarballSha256: packed.tarballSha256,
    tarballBytes: packed.tarballBytes,
    compiledConsumer: 'consumer/dist/consumer.js',
    compiledConsumerSha256,
  }
  const manifestPath = join(outDir, 'baseline-manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  writeFileSync(
    join(outDir, 'SHA256SUMS'),
    `${packed.tarballSha256}  ${manifest.tarball}\n${compiledConsumerSha256}  ${manifest.compiledConsumer}\n`,
    'utf8',
  )

  return {
    manifest,
    manifestPath,
    tarballPath: packed.tarballPath,
    consumerDir,
    compiledEntry,
  }
}

/**
 * Parses and verifies `SHA256SUMS` in `baseDir` against expected relative paths and hashes.
 * @param {string} baseDir
 * @param {Record<string, string>} expectedByRelPath
 */
function verifySha256SumsFile(baseDir, expectedByRelPath) {
  const sumsPath = join(baseDir, 'SHA256SUMS')
  if (!existsSync(sumsPath)) {
    throw new Error(`Baseline SHA256SUMS missing: ${sumsPath}`)
  }
  const lines = readFileSync(sumsPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const parsed = new Map()
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line)
    if (!match) {
      throw new Error(`Malformed SHA256SUMS entry in ${sumsPath}: ${line}`)
    }
    parsed.set(match[2], match[1])
  }
  for (const [relPath, expectedSha] of Object.entries(expectedByRelPath)) {
    const recorded = parsed.get(relPath)
    if (recorded !== expectedSha) {
      throw new Error(
        `SHA256SUMS SHA-256 mismatch for ${relPath}: expected ${expectedSha}, got ${recorded ?? '<missing>'}`,
      )
    }
  }
}

/**
 * Verifies every artifact referenced by `baseline-manifest.json` and `SHA256SUMS` against its
 * recorded SHA-256.
 * @param {string} manifestPath
 * @param {string} baseDir
 */
export function verifyBaselineManifest(manifestPath, baseDir) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const tarballPath = resolve(baseDir, manifest.tarball)
  const consumerEntryPath = resolve(baseDir, manifest.compiledConsumer)
  if (!existsSync(tarballPath)) throw new Error(`Baseline tarball missing: ${tarballPath}`)
  if (!existsSync(consumerEntryPath)) throw new Error(`Baseline compiled consumer missing: ${consumerEntryPath}`)

  const actualTarSha = sha256Hex(readFileSync(tarballPath))
  if (actualTarSha !== manifest.tarballSha256) {
    throw new Error(`Baseline tarball SHA-256 mismatch: expected ${manifest.tarballSha256}, got ${actualTarSha}`)
  }
  const actualConsumerSha = sha256Hex(readFileSync(consumerEntryPath))
  if (actualConsumerSha !== manifest.compiledConsumerSha256) {
    throw new Error(
      `Baseline compiled consumer SHA-256 mismatch: expected ${manifest.compiledConsumerSha256}, got ${actualConsumerSha}`,
    )
  }
  verifySha256SumsFile(baseDir, {
    [manifest.tarball]: manifest.tarballSha256,
    [manifest.compiledConsumer]: manifest.compiledConsumerSha256,
  })
  return manifest
}

/**
 * Verifies a retained frozen RC artifact directory against an independently pinned
 * `comp01-baseline.json` descriptor with ZERO compilation.
 *
 * Fails closed if `baselineDir` is missing/empty, if `baseline.isRealFrozenRc` is true without
 * independently pinned hashes, or if any hash, version, package name, or export mismatches.
 *
 * @param {{
 *   baselineDir: string | undefined,
 *   baseline: ReturnType<typeof validateComp01Baseline>,
 *   repoRoot?: string,
 *   requireCleanProvenance?: boolean,
 * }} opts
 */
export function verifyFrozenBaselineArtifacts(opts) {
  const baseline = validateComp01Baseline(opts.baseline, 'frozen-baseline')
  const resolvedDir =
    opts.baselineDir && opts.baselineDir.trim().length > 0
      ? resolve(opts.baselineDir.trim())
      : baseline.retainedArtifactsDir && baseline.retainedArtifactsDir.trim().length > 0
        ? resolve(opts.repoRoot ?? PACKAGE_REPO_ROOT, baseline.retainedArtifactsDir.trim())
        : undefined
  if (!resolvedDir) {
    throw new Error('Retained frozen RC artifact directory is required (CONDUCTABLE_COMP01_FROZEN_DIR)')
  }
  const baseDir = resolvedDir
  const manifestPath = join(baseDir, 'baseline-manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Retained frozen RC baseline-manifest.json missing: ${manifestPath}`)
  }
  if (!baseline.pinnedTarballSha256 || !baseline.pinnedConsumerSha256) {
    throw new Error(
      'Frozen baseline verification requires independently pinned pinnedTarballSha256 and pinnedConsumerSha256',
    )
  }

  const manifest = verifyBaselineManifest(manifestPath, baseDir)
  if (baseline.isRealFrozenRc) {
    if (opts.requireCleanProvenance && baseline.gitDirty !== false) {
      throw new Error(
        `Frozen baseline descriptor requires clean provenance (gitDirty: false), got ${String(baseline.gitDirty)}`,
      )
    }
    if (manifest.gitDirty === true || (opts.requireCleanProvenance && manifest.gitDirty !== false)) {
      throw new Error(
        `Frozen baseline manifest requires clean provenance (gitDirty: false), got ${String(manifest.gitDirty)}`,
      )
    }
    if (manifest.resolvedCommit !== baseline.gitRef) {
      throw new Error(
        `Frozen baseline resolvedCommit mismatch: expected ${baseline.gitRef}, got ${String(manifest.resolvedCommit)}`,
      )
    }
  }
  if (manifest.packageName !== baseline.packageName) {
    throw new Error(
      `Frozen baseline package name mismatch: expected ${baseline.packageName}, got ${manifest.packageName}`,
    )
  }
  if (manifest.packageVersion !== baseline.packageVersion) {
    throw new Error(
      `Frozen baseline package version mismatch: expected ${baseline.packageVersion}, got ${manifest.packageVersion}`,
    )
  }
  if (manifest.contractReportSha256 !== baseline.contractReportSha256) {
    throw new Error(
      `Frozen baseline contractReportSha256 mismatch: expected ${baseline.contractReportSha256}, got ${manifest.contractReportSha256}`,
    )
  }
  const expectedExports = [...baseline.expectedExports].toSorted()
  const actualExports = Array.isArray(manifest.exports) ? [...manifest.exports].toSorted() : []
  if (JSON.stringify(actualExports) !== JSON.stringify(expectedExports)) {
    throw new Error(
      `Frozen baseline exports mismatch: expected ${JSON.stringify(expectedExports)}, got ${JSON.stringify(actualExports)}`,
    )
  }

  const tarballPath = resolve(baseDir, manifest.tarball)
  const compiledEntry = resolve(baseDir, manifest.compiledConsumer)
  const actualTarSha = sha256Hex(readFileSync(tarballPath))
  if (actualTarSha !== baseline.pinnedTarballSha256) {
    throw new Error(
      `Frozen tarball SHA-256 mismatch against pinnedTarballSha256: expected ${baseline.pinnedTarballSha256}, got ${actualTarSha}`,
    )
  }
  const actualConsumerSha = sha256Hex(readFileSync(compiledEntry))
  if (actualConsumerSha !== baseline.pinnedConsumerSha256) {
    throw new Error(
      `Frozen compiled consumer SHA-256 mismatch against pinnedConsumerSha256: expected ${baseline.pinnedConsumerSha256}, got ${actualConsumerSha}`,
    )
  }

  /** @type {Array<{ packageName: string, packageVersion: string, tarballPath: string, tarballSha256: string, bytes: number }>} */
  const verifiedExamples = []
  if (Array.isArray(baseline.examples) && baseline.examples.length > 0) {
    for (const ex of baseline.examples) {
      const exPath = resolve(baseDir, ex.tarball)
      if (!existsSync(exPath)) {
        throw new Error(`Retained frozen example tarball missing for ${ex.packageName}: ${exPath}`)
      }
      const exBytes = readFileSync(exPath)
      if (exBytes.length !== ex.bytes) {
        throw new Error(
          `Retained frozen example byte-length mismatch for ${ex.packageName}: expected ${ex.bytes}, got ${exBytes.length}`,
        )
      }
      const actualExSha = sha256Hex(exBytes)
      if (actualExSha !== ex.tarballSha256) {
        throw new Error(
          `Retained frozen example SHA-256 mismatch for ${ex.packageName}: expected ${ex.tarballSha256}, got ${actualExSha}`,
        )
      }
      verifiedExamples.push({
        packageName: ex.packageName,
        packageVersion: ex.packageVersion,
        tarballPath: exPath,
        tarballSha256: actualExSha,
        bytes: exBytes.length,
      })
    }
  }

  return {
    manifest,
    manifestPath,
    tarballPath,
    consumerDir: join(baseDir, 'consumer'),
    compiledEntry,
    examples: verifiedExamples,
  }
}

/**
 * Verifies both the pre-compiled consumer SHA-256 and target tarball SHA-256, stages ONLY the
 * verified consumer entry and target tarball into a fresh isolated temporary execution directory
 * (leaving `consumerDir` strictly read-only and preventing any stale `node_modules` in the
 * retained directory from shadowing the target tarball), and runs the pre-compiled consumer
 * without recompilation.
 *
 * @param {{
 *   consumerDir: string,
 *   compiledEntry: string,
 *   expectedConsumerSha256: string,
 *   tarballPath: string,
 *   expectedTarballSha256: string,
 *   packageName?: string,
 * }} opts
 */
export function runUnmodifiedConsumerAgainstTarball(opts) {
  if (!existsSync(opts.compiledEntry)) {
    throw new Error(`Pre-compiled consumer entry missing: ${opts.compiledEntry}`)
  }
  const consumerBytes = readFileSync(opts.compiledEntry)
  const actualConsumerSha = sha256Hex(consumerBytes)
  if (actualConsumerSha !== opts.expectedConsumerSha256) {
    throw new Error(
      `Pre-compiled consumer SHA-256 mismatch (must not recompile): expected ${opts.expectedConsumerSha256}, got ${actualConsumerSha}`,
    )
  }
  const actualTarSha = sha256Hex(readFileSync(opts.tarballPath))
  if (actualTarSha !== opts.expectedTarballSha256) {
    throw new Error(`Tarball SHA-256 mismatch: expected ${opts.expectedTarballSha256}, got ${actualTarSha}`)
  }

  let moduleType = 'module'
  const consumerPkgPath = join(opts.consumerDir, 'package.json')
  if (existsSync(consumerPkgPath)) {
    const parsedPkg = JSON.parse(readFileSync(consumerPkgPath, 'utf8'))
    if (typeof parsedPkg?.type === 'string' && parsedPkg.type.length > 0) {
      moduleType = parsedPkg.type
    }
  }

  const execDir = mkdtempSync(join(tmpdir(), 'conductable-comp01-run-'))
  try {
    mkdirSync(join(execDir, 'dist'), { recursive: true })
    writeFileSync(
      join(execDir, 'package.json'),
      `${JSON.stringify({ name: 'comp01-staged-consumer', private: true, type: moduleType }, null, 2)}\n`,
      'utf8',
    )
    const stagedEntry = join(execDir, 'dist/consumer.js')
    writeFileSync(stagedEntry, consumerBytes)
    extractTarballToNodeModules(opts.tarballPath, execDir, opts.packageName ?? '@conductable/api-v1')
    const stdout = execFileSync(process.execPath, [stagedEntry], { cwd: execDir, encoding: 'utf8' })
    return JSON.parse(stdout)
  } finally {
    rmSync(execDir, { recursive: true, force: true })
  }
}

function parseCliArgs(argv) {
  let ref
  let outDir = 'artifacts/tmp/comp01-baseline'
  let baselineRel = DEFAULT_BASELINE_REL
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--ref' && argv[i + 1]) {
      ref = argv[++i]
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = argv[++i]
    } else if (arg === '--baseline' && argv[i + 1]) {
      baselineRel = argv[++i]
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }
  return { ref, outDir, baselineRel }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve('.')
  const args = parseCliArgs(process.argv.slice(2))
  const baseline = args.ref ? null : loadComp01Baseline(repoRoot, args.baselineRel)
  const built = packBaselineFromGitRef({
    repoRoot,
    gitRef: args.ref ?? baseline.gitRef,
    outDir: resolve(repoRoot, args.outDir),
    ...(baseline
      ? {
          baselineId: baseline.baselineId,
          consumerPath: baseline.consumerPath,
          packageName: baseline.packageName,
          expectedPackageVersion: baseline.packageVersion,
          expectedReportSha256: baseline.contractReportSha256,
          expectedExports: baseline.expectedExports,
        }
      : {}),
  })
  verifyBaselineManifest(built.manifestPath, resolve(repoRoot, args.outDir))
  process.stdout.write(`${JSON.stringify(built.manifest, null, 2)}\n`)
}
