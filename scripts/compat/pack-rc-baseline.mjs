#!/usr/bin/env node
/**
 * Content-addressed RC baseline packer and verifier for `COMP-01` (spec p.36, ADR-0004).
 *
 * Exports `@conductable/api-v1` and `fixtures/legacy-plugins/rc-consumer` from a pinned git ref
 * via `git archive`, compiles and packs `@conductable/api-v1` into a content-addressed tarball
 * (`conductable-api-v1-<sha256-prefix>.tgz`), pre-compiles the external RC consumer against that
 * baseline tarball, and writes `baseline-manifest.json` + `SHA256SUMS` for zero-recompilation
 * compatibility verification against subsequent candidate builds.
 *
 * Usage:
 *   node scripts/compat/pack-rc-baseline.mjs [--ref <git-ref>] [--out <dir>] [--baseline <path>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildApiReport } from '../api-report.mjs'
import { extractTarballToNodeModules, sha256Hex } from './build-rc-fixture.mjs'

const DEFAULT_BASELINE_REL = 'fixtures/legacy-plugins/comp01-baseline.json'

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
 * Loads and validates the pinned COMP-01 baseline descriptor.
 * @param {string} repoRoot
 * @param {string} [baselineRelPath]
 */
export function loadComp01Baseline(repoRoot, baselineRelPath = DEFAULT_BASELINE_REL) {
  const fullPath = resolve(repoRoot, baselineRelPath)
  const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid COMP-01 baseline file: ${fullPath}`)
  }
  for (const field of ['baselineId', 'gitRef', 'packageName', 'packageVersion', 'consumerPath', 'contractReportSha256']) {
    if (typeof parsed[field] !== 'string' || parsed[field].trim().length === 0) {
      throw new Error(`COMP-01 baseline missing required string field "${field}": ${fullPath}`)
    }
  }
  if (typeof parsed.isRealFrozenRc !== 'boolean') {
    throw new Error(`COMP-01 baseline missing boolean field "isRealFrozenRc": ${fullPath}`)
  }
  if (!Array.isArray(parsed.expectedExports) || parsed.expectedExports.length === 0) {
    throw new Error(`COMP-01 baseline missing non-empty array "expectedExports": ${fullPath}`)
  }
  return parsed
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
 * Verifies every artifact referenced by `baseline-manifest.json` against its recorded SHA-256.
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
  return manifest
}

/**
 * Verifies both the pre-compiled consumer SHA-256 and target tarball SHA-256, extracts the
 * tarball into `consumerDir/node_modules/<packageName>`, and runs the pre-compiled consumer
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
  const actualConsumerSha = sha256Hex(readFileSync(opts.compiledEntry))
  if (actualConsumerSha !== opts.expectedConsumerSha256) {
    throw new Error(
      `Pre-compiled consumer SHA-256 mismatch (must not recompile): expected ${opts.expectedConsumerSha256}, got ${actualConsumerSha}`,
    )
  }
  const actualTarSha = sha256Hex(readFileSync(opts.tarballPath))
  if (actualTarSha !== opts.expectedTarballSha256) {
    throw new Error(`Tarball SHA-256 mismatch: expected ${opts.expectedTarballSha256}, got ${actualTarSha}`)
  }
  extractTarballToNodeModules(opts.tarballPath, opts.consumerDir, opts.packageName ?? '@conductable/api-v1')
  const stdout = execFileSync(process.execPath, [opts.compiledEntry], { cwd: opts.consumerDir, encoding: 'utf8' })
  return JSON.parse(stdout)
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
          expectedReportSha256: baseline.contractReportSha256,
          expectedExports: baseline.expectedExports,
        }
      : {}),
  })
  verifyBaselineManifest(built.manifestPath, resolve(repoRoot, args.outDir))
  process.stdout.write(`${JSON.stringify(built.manifest, null, 2)}\n`)
}
