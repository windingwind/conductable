#!/usr/bin/env node
/**
 * Single-step COMP-01 frozen-RC baseline re-pinning script (R07 / ADR-0004 / ADR-0009).
 *
 * Packs `@conductable/api-v1`, pre-compiles `fixtures/legacy-plugins/rc-consumer`, and builds +
 * packs the three runnable example plugins (`examples/provider`, `examples/policy`,
 * `examples/custom-client`) from a pinned `main` commit via `git archive` (zero working-tree
 * mutation), stages everything in an isolated temporary directory, verifies hashes AND runtime
 * runnability of all three staged examples BEFORE publishing, refuses occupied or unsafe
 * destinations, and only then publishes the verified bundle and updates
 * `fixtures/legacy-plugins/comp01-baseline.json` (`isRealFrozenRc: true`,
 * `examplesRunnableInBaseline: true`).
 *
 * Usage:
 *   node scripts/compat/repin-rc-baseline.mjs --ref <40-hex-main-sha> [--baseline-id <id>] [--out <dir>] [--baseline <path>] [--dry-run]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractTarballToNodeModules, sha256Hex } from './build-rc-fixture.mjs'
import {
  packBaselineFromGitRef,
  resolveGitCommit,
  validateComp01Baseline,
  verifyBaselineManifest,
  verifyFrozenBaselineArtifacts,
} from './pack-rc-baseline.mjs'
import { verifyStagedExamplesRunnable } from './verify-staged-examples.mjs'

export { verifyStagedExamplesRunnable }

const DEFAULT_BASELINE_REL = 'fixtures/legacy-plugins/comp01-baseline.json'
const EXAMPLE_ENTRIES = Object.freeze([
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
 * Extracts `paths` from `commit` into `destDir` using `git archive`.
 * @param {string} repoRoot
 * @param {string} commit
 * @param {readonly string[]} paths
 * @param {string} destDir
 */
function archiveFromCommit(repoRoot, commit, paths, destDir) {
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
 * Symlinks a type/peer dependency from the host repo's `node_modules` into `stageDir/node_modules`
 * when present so `tsc -b` can compile archived examples offline without a full `pnpm install`.
 * @param {string} repoRoot
 * @param {string} stageDir
 * @param {string} pkgName
 */
function linkHostNodeModule(repoRoot, stageDir, pkgName) {
  const src = join(repoRoot, 'node_modules', ...pkgName.split('/'))
  if (!existsSync(src)) return
  const dest = join(stageDir, 'node_modules', ...pkgName.split('/'))
  mkdirSync(dirname(dest), { recursive: true })
  if (!existsSync(dest)) {
    symlinkSync(src, dest, 'dir')
  }
}

/**
 * Returns true when `candidate` is strictly inside `parentDir`.
 * @param {string} parentDir
 * @param {string} candidate
 */
function isStrictlyInside(parentDir, candidate) {
  const rel = relative(resolve(parentDir), resolve(candidate))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Resolves `targetPath` canonically by calling `realpathSync` on the nearest existing ancestor
 * and re-attaching the remaining relative tail. Prevents symlinked parents from bypassing root checks.
 * @param {string} targetPath
 */
function resolveCanonicalPath(targetPath) {
  let cursor = resolve(targetPath)
  const tail = []
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    tail.unshift(relative(parent, cursor))
    cursor = parent
  }
  const canonicalBase = existsSync(cursor) ? realpathSync(cursor) : cursor
  return tail.length > 0 ? join(canonicalBase, ...tail) : canonicalBase
}

/**
 * Validates that `outDir` and `descriptorPath` are canonically safe, non-colliding, and
 * unoccupied BEFORE any build or file mutation occurs.
 * - Resolves symlinked ancestors via `resolveCanonicalPath`.
 * - Refuses `repoRoot`, `fixtures/legacy-plugins`, or any non-empty existing path.
 * - Applies the repository rule FIRST: any destination inside the checkout in `--dry-run` mode
 *   must reside under `artifacts/tmp/` (even if the checkout itself lives under `os.tmpdir()`).
 * - In `--dry-run` mode outside the checkout, allows only `os.tmpdir()` descendants.
 * - In non-dry-run mode, requires canonical `outDir` inside canonical `repoRoot` (preventing
 *   symlinked-parent escapes) and rejects any `descriptorPath` inside or aliasing `outDir`.
 * @param {{ repoRoot: string, outDir: string, descriptorPath: string, dryRun: boolean }} opts
 */
function assertSafeUnoccupiedOutDir(opts) {
  const canonRepoRoot = resolveCanonicalPath(opts.repoRoot)
  const canonOutDir = resolveCanonicalPath(opts.outDir)
  const canonDescriptorPath = resolveCanonicalPath(opts.descriptorPath)
  const canonFixturesRoot = join(canonRepoRoot, 'fixtures/legacy-plugins')
  const canonScratchTmp = join(canonRepoRoot, 'artifacts/tmp')
  const canonOsTmp = resolveCanonicalPath(tmpdir())

  if (
    canonOutDir === canonRepoRoot ||
    canonOutDir === canonFixturesRoot ||
    isStrictlyInside(canonOutDir, canonRepoRoot)
  ) {
    throw new Error(`Refusing unsafe output directory: ${opts.outDir}`)
  }

  const lexicallyInRepo = isStrictlyInside(opts.repoRoot, opts.outDir)
  const canonicallyInRepo = isStrictlyInside(canonRepoRoot, canonOutDir)

  if (opts.dryRun) {
    if (canonicallyInRepo || lexicallyInRepo) {
      if (!isStrictlyInside(canonScratchTmp, canonOutDir)) {
        throw new Error(
          `Dry-run output directory inside repository must reside under artifacts/tmp/, got: ${opts.outDir}`,
        )
      }
    } else if (!isStrictlyInside(canonOsTmp, canonOutDir)) {
      throw new Error(
        `Dry-run output directory must reside under artifacts/tmp/ or OS temp dir, got: ${opts.outDir}`,
      )
    }
  } else {
    if (!canonicallyInRepo) {
      throw new Error(
        `Non-dry-run output directory must reside canonically inside the repository so retainedArtifactsDir is portable, got: ${opts.outDir}`,
      )
    }
    if (canonDescriptorPath === canonOutDir || isStrictlyInside(canonOutDir, canonDescriptorPath)) {
      throw new Error(
        `Refusing descriptor path inside or aliasing the retained bundle directory: ${opts.descriptorPath}`,
      )
    }
  }

  if (existsSync(opts.outDir)) {
    const st = statSync(opts.outDir)
    if (!st.isDirectory()) {
      throw new Error(`Refusing to overwrite existing non-directory path: ${opts.outDir}`)
    }
    if (readdirSync(opts.outDir).length > 0) {
      throw new Error(`Refusing to overwrite non-empty destination directory: ${opts.outDir}`)
    }
  }
}

/**
 * Publishes `stageOutDir` into unoccupied `outDir` via same-filesystem rename (falling back to
 * recursive copy only when crossing filesystem boundaries with `EXDEV`).
 * @param {string} stageOutDir
 * @param {string} outDir
 */
function publishStagedDirectory(stageOutDir, outDir) {
  mkdirSync(dirname(outDir), { recursive: true })
  if (existsSync(outDir)) {
    rmdirSync(outDir)
  }
  try {
    renameSync(stageOutDir, outDir)
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'EXDEV') {
      mkdirSync(outDir, { recursive: true })
      cpSync(stageOutDir, outDir, { recursive: true })
      return
    }
    throw err
  }
}

/**
 * Builds and packs the three example packages from `commit` against the baseline `@conductable/api-v1`
 * tarball into `outDir/examples/` and writes `outDir/examples/SHA256SUMS`.
 * @param {{ repoRoot: string, commit: string, apiTarballPath: string, outDir: string }} opts
 */
function packExamplesFromCommit(opts) {
  const scratchBase = join(opts.repoRoot, 'artifacts/tmp')
  mkdirSync(scratchBase, { recursive: true })
  const stageDir = mkdtempSync(join(scratchBase, 'repin-examples-'))
  const examplesOutDir = join(opts.outDir, 'examples')
  mkdirSync(examplesOutDir, { recursive: true })

  try {
    archiveFromCommit(
      opts.repoRoot,
      opts.commit,
      [
        'package.json',
        'pnpm-workspace.yaml',
        'tsconfig.base.json',
        'packages/api-v1',
        ...EXAMPLE_ENTRIES.map((e) => e.relDir),
      ],
      stageDir,
    )
    extractTarballToNodeModules(opts.apiTarballPath, stageDir, '@conductable/api-v1')
    linkHostNodeModule(opts.repoRoot, stageDir, '@deepseek-ai/cordis')
    linkHostNodeModule(opts.repoRoot, stageDir, '@types/node')

    const tscBin = join(opts.repoRoot, 'node_modules/.bin/tsc')
    const buildRes = spawnSync(
      tscBin,
      ['-b', ...EXAMPLE_ENTRIES.map((e) => join(stageDir, e.relDir))],
      { cwd: stageDir, encoding: 'utf8' },
    )
    if (buildRes.status !== 0) {
      throw new Error(
        `Failed to compile examples at ${opts.commit}:\n${buildRes.stdout}\n${buildRes.stderr}`,
      )
    }

    /** @type {Array<{ packageName: string, packageVersion: string, tarball: string, bytes: number, tarballSha256: string }>} */
    const examples = []
    const sumLines = []
    for (const entry of EXAMPLE_ENTRIES) {
      const pkgDir = join(stageDir, entry.relDir)
      const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
      if (pkgJson.name !== entry.packageName) {
        throw new Error(`Expected ${entry.packageName} in ${pkgDir}, got ${String(pkgJson.name)}`)
      }
      const tmpPackDir = join(stageDir, `.pack-${entry.packageName.replace(/[^a-z0-9-]/gi, '-')}`)
      rmSync(tmpPackDir, { recursive: true, force: true })
      mkdirSync(tmpPackDir, { recursive: true })
      const packOut = runPnpm(['pack', '--pack-destination', tmpPackDir, '--json'], { cwd: pkgDir })
      const packInfo = JSON.parse(packOut)
      const rawName = String(packInfo.filename ?? '').split(/[\\/]/).pop() ?? ''
      if (!rawName) {
        throw new Error(`pnpm pack did not report a tarball filename for ${entry.packageName}`)
      }
      const srcTar = join(tmpPackDir, rawName)
      const destTar = join(examplesOutDir, rawName)
      copyFileSync(srcTar, destTar)
      const buf = readFileSync(destTar)
      const tarballSha256 = sha256Hex(buf)
      examples.push({
        packageName: entry.packageName,
        packageVersion: String(pkgJson.version ?? '0.0.0'),
        tarball: `examples/${rawName}`,
        bytes: statSync(destTar).size,
        tarballSha256,
      })
      sumLines.push(`${tarballSha256}  ${rawName}`)
    }
    writeFileSync(join(examplesOutDir, 'SHA256SUMS'), `${sumLines.join('\n')}\n`, 'utf8')
    return examples
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

/**
 * Computes a POSIX repo-relative path when `targetPath` is inside `repoRoot`, or `null` otherwise.
 * @param {string} repoRoot
 * @param {string} targetPath
 * @returns {string | null}
 */
function toRepoRelativeOrNull(repoRoot, targetPath) {
  const rel = relative(resolve(repoRoot), resolve(targetPath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

/**
 * Packs a clean zero-compilation COMP-01 frozen-RC baseline (including runnable examples) from
 * `gitRef` in an isolated staging directory, verifies hashes AND example runnability before
 * publishing, and only then writes the verified bundle + descriptor.
 *
 * @param {{
 *   repoRoot: string,
 *   gitRef: string,
 *   baselineId?: string,
 *   outDir?: string,
 *   baselinePath?: string,
 *   dryRun?: boolean,
 * }} opts
 */
export async function repinRcBaseline(opts) {
  const repoRoot = resolve(opts.repoRoot)
  const commit = resolveGitCommit(repoRoot, opts.gitRef)
  const shortSha = commit.slice(0, 7)
  const baselineId = opts.baselineId ?? `w2-rc-${shortSha}`
  const dryRun = opts.dryRun === true

  const outDir = opts.outDir
    ? resolve(repoRoot, opts.outDir)
    : dryRun
      ? resolve(repoRoot, 'artifacts/tmp', `repin-dryrun-${baselineId}`)
      : resolve(repoRoot, 'fixtures/legacy-plugins', baselineId)

  const descriptorPath = dryRun
    ? join(outDir, 'comp01-baseline.dryrun.json')
    : resolve(repoRoot, opts.baselinePath ?? DEFAULT_BASELINE_REL)

  // Fail closed BEFORE any packing or mutation if destination or descriptor path is unsafe,
  // non-empty, symlinked outside the repository, or collides with the bundle directory.
  assertSafeUnoccupiedOutDir({ repoRoot, outDir, descriptorPath, dryRun })

  const scratchBase = join(repoRoot, 'artifacts/tmp')
  mkdirSync(scratchBase, { recursive: true })
  const stageOutDir = mkdtempSync(join(scratchBase, `repin-stage-${baselineId}-`))
  try {
    // 1. Pack @conductable/api-v1 and pre-compile rc-consumer from `commit` inside staging dir.
    const built = packBaselineFromGitRef({
      repoRoot,
      gitRef: commit,
      outDir: stageOutDir,
      baselineId,
    })

    // 2. Pack the three runnable example plugins from the exact same `commit` inside staging dir.
    const examples = packExamplesFromCommit({
      repoRoot,
      commit,
      apiTarballPath: built.tarballPath,
      outDir: stageOutDir,
    })

    // 3. Strip build sources and consumer node_modules so zero compilation is physically enforced.
    rmSync(join(stageOutDir, 'baseline-src'), { recursive: true, force: true })
    rmSync(join(stageOutDir, 'consumer', 'src'), { recursive: true, force: true })
    rmSync(join(stageOutDir, 'consumer', 'tsconfig.json'), { force: true })
    rmSync(join(stageOutDir, 'consumer', 'node_modules'), { recursive: true, force: true })

    // 4. Construct and validate the pinned COMP-01 baseline descriptor.
    const retainedRel = dryRun ? null : toRepoRelativeOrNull(repoRoot, outDir)
    const descriptor = validateComp01Baseline(
      {
        baselineId,
        isRealFrozenRc: true,
        examplesRunnableInBaseline: true,
        gitRef: commit,
        gitDirty: false,
        retainedArtifactsDir: retainedRel,
        packageName: built.manifest.packageName,
        packageVersion: built.manifest.packageVersion,
        consumerPath: 'fixtures/legacy-plugins/rc-consumer',
        contractReportSha256: built.manifest.contractReportSha256,
        pinnedTarballSha256: built.manifest.tarballSha256,
        pinnedConsumerSha256: built.manifest.compiledConsumerSha256,
        expectedExports: built.manifest.exports,
        examples,
        notes: `Frozen RC baseline packed from clean commit ${commit} (gitDirty=false, examplesRunnableInBaseline=true). Retained artifacts are verified with zero compilation.`,
      },
      baselineId,
    )

    // 5. Verify staged manifest, SHA256SUMS, hashes, AND actual runnability of all 3 staged examples
    // BEFORE publishing anything to `outDir` or `descriptorPath`.
    verifyBaselineManifest(built.manifestPath, stageOutDir)
    const stagedVerified = verifyFrozenBaselineArtifacts({
      baselineDir: stageOutDir,
      baseline: descriptor,
      repoRoot,
      requireCleanProvenance: true,
    })
    await verifyStagedExamplesRunnable({
      apiTarballPath: stagedVerified.tarballPath,
      examples: stagedVerified.examples,
    })

    // 6. Publish verified bundle via same-filesystem rename (with EXDEV copy fallback), then write descriptor.
    publishStagedDirectory(stageOutDir, outDir)

    const publishedVerified = verifyFrozenBaselineArtifacts({
      baselineDir: outDir,
      baseline: descriptor,
      repoRoot,
      requireCleanProvenance: true,
    })

    mkdirSync(dirname(descriptorPath), { recursive: true })
    writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, 'utf8')

    return {
      dryRun,
      baselineId,
      resolvedCommit: commit,
      outDir,
      descriptorPath,
      descriptor,
      verified: publishedVerified,
    }
  } finally {
    rmSync(stageOutDir, { recursive: true, force: true })
  }
}

function parseCliArgs(argv) {
  let ref
  let baselineId
  let outDir
  let baselinePath
  let dryRun = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--ref' && argv[i + 1]) {
      ref = argv[++i]
    } else if (arg === '--baseline-id' && argv[i + 1]) {
      baselineId = argv[++i]
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = argv[++i]
    } else if (arg === '--baseline' && argv[i + 1]) {
      baselinePath = argv[++i]
    } else if (arg === '--dry-run') {
      dryRun = true
    } else {
      throw new RangeError(`Unknown argument: ${arg}`)
    }
  }
  if (!ref) {
    throw new RangeError('Missing required --ref <git-commit> argument')
  }
  return { ref, baselineId, outDir, baselinePath, dryRun }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve('.')
  const args = parseCliArgs(process.argv.slice(2))
  const res = await repinRcBaseline({
    repoRoot,
    gitRef: args.ref,
    ...(args.baselineId ? { baselineId: args.baselineId } : {}),
    ...(args.outDir ? { outDir: args.outDir } : {}),
    ...(args.baselinePath ? { baselinePath: args.baselinePath } : {}),
    dryRun: args.dryRun,
  })
  process.stdout.write(
    `${JSON.stringify(
      {
        dryRun: res.dryRun,
        baselineId: res.baselineId,
        resolvedCommit: res.resolvedCommit,
        outDir: res.outDir,
        descriptorPath: res.descriptorPath,
        tarballSha256: res.descriptor.pinnedTarballSha256,
        compiledConsumerSha256: res.descriptor.pinnedConsumerSha256,
        examples: res.descriptor.examples,
      },
      null,
      2,
    )}\n`,
  )
}
