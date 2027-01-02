#!/usr/bin/env node
/**
 * Builds and verifies the frozen-RC `@conductable/api-v1` tarball fixture for `COMP-01`.
 *
 * Packs `packages/api-v1` into a tarball via `pnpm pack`, verifies its public declaration+exports
 * digest against `fixtures/legacy-plugins/api-v1-rc-fixture.json`, records the tarball SHA-256 in
 * `SHA256SUMS` and `fixture-manifest.json`, extracts the packed tarball into an isolated consumer
 * fixture, compiles `fixtures/legacy-plugins/rc-consumer`, and runs the pre-compiled JS against
 * the SHA-256-verified tarball without recompilation.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildApiReport } from '../api-report.mjs'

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
 * Computes the hex SHA-256 of a file or UTF-8 string.
 * @param {Buffer | string} input
 */
export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex')
}

/**
 * Loads the tracked frozen-RC fixture descriptor from `fixtures/legacy-plugins/api-v1-rc-fixture.json`.
 * @param {string} repoRoot
 */
export function loadRcFixtureSpec(repoRoot) {
  const specPath = join(repoRoot, 'fixtures/legacy-plugins/api-v1-rc-fixture.json')
  return JSON.parse(readFileSync(specPath, 'utf8'))
}

/**
 * Packs `packages/api-v1`, verifies `name`, `version`, `exports`, and the declaration report digest
 * against the pinned RC descriptor, writes `SHA256SUMS` + `fixture-manifest.json`, and compiles
 * the external RC consumer against the extracted packed tarball.
 *
 * @param {{ repoRoot: string, outDir: string, specOverride?: Record<string, unknown>, packFn?: (apiPkgDir: string, tarDir: string) => string }} opts
 */
export function buildFrozenRcFixture(opts) {
  const repoRoot = resolve(opts.repoRoot)
  const outDir = resolve(opts.outDir)
  const apiPkgDir = join(repoRoot, 'packages/api-v1')
  const spec = opts.specOverride ? { ...loadRcFixtureSpec(repoRoot), ...opts.specOverride } : loadRcFixtureSpec(repoRoot)

  const pkgJson = JSON.parse(readFileSync(join(apiPkgDir, 'package.json'), 'utf8'))
  if (pkgJson.name !== spec.packageName) {
    throw new Error(
      `Frozen RC package name mismatch: expected ${spec.packageName}, got ${pkgJson.name}`,
    )
  }
  if (pkgJson.version !== spec.packageVersion) {
    throw new Error(
      `Frozen RC package version mismatch: expected ${spec.packageVersion}, got ${pkgJson.version}`,
    )
  }

  const apiReport = buildApiReport(apiPkgDir)
  const actualReportSha256 = sha256Hex(apiReport)
  if (actualReportSha256 !== spec.reportSha256) {
    throw new Error(
      `Frozen RC declaration surface mismatch: expected ${spec.reportSha256}, got ${actualReportSha256}. ` +
      'Update fixtures/legacy-plugins/api-v1-rc-fixture.json only with an intentional public contract change.',
    )
  }

  const actualExports = Object.keys(pkgJson.exports ?? {})
    .filter(k => k !== './internal')
    .toSorted()
  if (JSON.stringify(actualExports) !== JSON.stringify([...spec.expectedExports].toSorted())) {
    throw new Error(
      `Frozen RC exports mismatch: expected ${JSON.stringify(spec.expectedExports)}, got ${JSON.stringify(actualExports)}`,
    )
  }

  const tarDir = join(outDir, 'tarballs')
  mkdirSync(tarDir, { recursive: true })
  let tarballPath
  let tarballName
  if (opts.packFn) {
    tarballPath = resolve(opts.packFn(apiPkgDir, tarDir))
    tarballName = tarballPath.split(/[\\/]/).pop() ?? ''
  } else {
    const packOut = runPnpm(['pack', '--pack-destination', tarDir, '--json'], { cwd: apiPkgDir })
    const packInfo = JSON.parse(packOut)
    tarballName = String(packInfo.filename).split(/[\\/]/).pop() ?? ''
    tarballPath = join(tarDir, tarballName)
  }
  if (!tarballName) throw new Error('pnpm pack did not report a tarball filename')

  const consumerDir = join(outDir, 'consumer')
  cpSync(join(repoRoot, spec.consumerDir), consumerDir, { recursive: true })
  const extractedDir = extractTarballToNodeModules(tarballPath, consumerDir, spec.packageName)
  const extractedPkg = JSON.parse(readFileSync(join(extractedDir, 'package.json'), 'utf8'))
  if (extractedPkg.name !== spec.packageName || extractedPkg.version !== spec.packageVersion) {
    throw new Error(
      `Extracted tarball manifest mismatch: expected ${spec.packageName}@${spec.packageVersion}, got ${extractedPkg.name}@${extractedPkg.version}`,
    )
  }

  const tarballBytes = statSync(tarballPath).size
  const tarballSha256 = sha256Hex(readFileSync(tarballPath))

  writeFileSync(join(tarDir, 'SHA256SUMS'), `${tarballSha256}  ${tarballName}\n`, 'utf8')
  const manifest = {
    fixtureId: spec.fixtureId,
    packageName: spec.packageName,
    packageVersion: spec.packageVersion,
    tarball: tarballName,
    sha256: tarballSha256,
    bytes: tarballBytes,
    reportSha256: actualReportSha256,
  }
  writeFileSync(join(tarDir, 'fixture-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const tscBin = join(repoRoot, 'node_modules/.bin/tsc')
  const tscRes = spawnSync(tscBin, ['-p', join(consumerDir, 'tsconfig.json')], { encoding: 'utf8' })
  if (tscRes.status !== 0) {
    throw new Error(`Failed to compile frozen-RC consumer:\n${tscRes.stdout}\n${tscRes.stderr}`)
  }

  return {
    ...manifest,
    tarballPath,
    consumerDir,
    compiledEntry: join(consumerDir, 'dist/consumer.js'),
  }
}

/**
 * Extracts a packed `.tgz` into `<consumerDir>/node_modules/<packageName>`.
 * @param {string} tarballPath
 * @param {string} consumerDir
 * @param {string} packageName
 */
export function extractTarballToNodeModules(tarballPath, consumerDir, packageName) {
  const dest = join(consumerDir, 'node_modules', ...packageName.split('/'))
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  execFileSync('tar', ['-xzf', tarballPath, '--strip-components=1', '-C', dest], { encoding: 'utf8' })
  return dest
}

/**
 * Verifies the tarball SHA-256 against `expectedSha256`, re-extracts the tarball into
 * `node_modules/@conductable/api-v1`, and executes the pre-compiled consumer JS without recompiling.
 *
 * @param {{ consumerDir: string, compiledEntry: string, tarballPath: string, expectedSha256: string, packageName?: string }} opts
 */
export function runPreCompiledConsumerAgainstTarball(opts) {
  if (!existsSync(opts.compiledEntry)) {
    throw new Error(`Pre-compiled consumer entry missing: ${opts.compiledEntry}`)
  }
  const actualSha256 = sha256Hex(readFileSync(opts.tarballPath))
  if (actualSha256 !== opts.expectedSha256) {
    throw new Error(`Tarball SHA-256 mismatch: expected ${opts.expectedSha256}, got ${actualSha256}`)
  }
  extractTarballToNodeModules(opts.tarballPath, opts.consumerDir, opts.packageName ?? '@conductable/api-v1')
  const stdout = execFileSync(process.execPath, [opts.compiledEntry], { cwd: opts.consumerDir, encoding: 'utf8' })
  return JSON.parse(stdout)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = resolve(process.argv[2] ?? 'artifacts/tmp/frozen-rc-fixture')
  const built = buildFrozenRcFixture({ repoRoot: resolve('.'), outDir })
  runPreCompiledConsumerAgainstTarball({
    consumerDir: built.consumerDir,
    compiledEntry: built.compiledEntry,
    tarballPath: built.tarballPath,
    expectedSha256: built.sha256,
    packageName: built.packageName,
  })
  process.stdout.write(
    `Built and verified RC fixture ${built.fixtureId}: ${built.tarball} (${built.bytes} bytes, sha256=${built.sha256.slice(0, 12)}...) -> ${outDir}\n`,
  )
}
