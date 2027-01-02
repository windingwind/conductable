/**
 * Dry-run and fail-closed safety tests for `scripts/compat/repin-rc-baseline.mjs`
 * (`R07` / `COMP-01` / `ADR-0009`).
 *
 * Covers:
 * 1. Single-step dry-run against current `integration/w2` HEAD passes full zero-compilation
 *    consumer + real-composition runnable-example verification without modifying tracked fixtures.
 * 2. Occupied destination directories and unsafe/non-scratch dry-run paths are refused BEFORE any
 *    file mutation, preserving sentinel files and existing descriptors byte-for-byte.
 * 3. Non-runnable M2 W0 scaffold examples (`fixtures/legacy-plugins/m2-rc-fa88f94`) are rejected
 *    BEFORE promoting `examplesRunnableInBaseline: true`, keeping any prior descriptor intact.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../../scripts/compat/build-rc-fixture.mjs'
import {
  packCurrentApiV1Tarball,
  resolveComp01Status,
  resolveFrozenBaselineDir,
  resolveGitCommit,
  runUnmodifiedConsumerAgainstTarball,
  verifyFrozenBaselineArtifacts,
} from '../../scripts/compat/pack-rc-baseline.mjs'
import { repinRcBaseline, verifyStagedExamplesRunnable } from '../../scripts/compat/repin-rc-baseline.mjs'
import { verifyRunnableExamplesInRealComposition } from './comp01-runnable-examples.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const M2_MAIN_COMMIT = 'fa88f9448e93c3bdff168e284be0330be9e97a19'

const M2_W0_SCAFFOLD_EXAMPLES = [
  {
    packageName: '@conductable/example-provider',
    relPath: 'fixtures/legacy-plugins/m2-rc-fa88f94/examples/conductable-example-provider-0.0.0.tgz',
  },
  {
    packageName: '@conductable/example-policy',
    relPath: 'fixtures/legacy-plugins/m2-rc-fa88f94/examples/conductable-example-policy-0.0.0.tgz',
  },
  {
    packageName: '@conductable/example-custom-client',
    relPath: 'fixtures/legacy-plugins/m2-rc-fa88f94/examples/conductable-example-custom-client-0.0.0.tgz',
  },
] as const

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function hasGitCommit(commit: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: REPO_ROOT, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe('COMP-01 single-step baseline re-pin dry-run and fail-closed controls', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('packs api-v1, consumer, and all 3 runnable examples from HEAD in dry-run mode and passes full COMP-01 verification without touching tracked fixtures', async () => {
    const baselineFilePath = join(REPO_ROOT, 'fixtures/legacy-plugins/comp01-baseline.json')
    const baselineBefore = readFileSync(baselineFilePath, 'utf8')

    const workDir = makeTempDir('comp01-repin-dryrun')
    tempDirs.push(workDir)
    const retainedDir = join(workDir, 'retained')
    const candidateDir = join(workDir, 'candidate')

    const headCommit = resolveGitCommit(REPO_ROOT, 'HEAD')
    const repinned = await repinRcBaseline({
      repoRoot: REPO_ROOT,
      gitRef: 'HEAD',
      outDir: retainedDir,
      dryRun: true,
    })

    // 1. Tracked comp01-baseline.json is strictly untouched.
    expect(readFileSync(baselineFilePath, 'utf8')).toBe(baselineBefore)
    expect(repinned.dryRun).toBe(true)
    expect(repinned.resolvedCommit).toBe(headCommit)
    expect(repinned.descriptorPath).toBe(join(retainedDir, 'comp01-baseline.dryrun.json'))
    expect(existsSync(repinned.descriptorPath)).toBe(true)

    // 2. Descriptor flags and clean provenance match W2 RC contract.
    expect(repinned.descriptor.isRealFrozenRc).toBe(true)
    expect(repinned.descriptor.examplesRunnableInBaseline).toBe(true)
    expect(repinned.descriptor.gitDirty).toBe(false)
    expect(repinned.descriptor.gitRef).toBe(headCommit)
    expect(repinned.descriptor.examples?.map((e) => e.packageName)).toEqual([
      '@conductable/example-provider',
      '@conductable/example-policy',
      '@conductable/example-custom-client',
    ])

    // 3. Retained bundle strips all source / tsconfig / node_modules so zero compilation is enforced.
    expect(existsSync(join(retainedDir, 'baseline-src'))).toBe(false)
    expect(existsSync(join(retainedDir, 'consumer', 'src'))).toBe(false)
    expect(existsSync(join(retainedDir, 'consumer', 'tsconfig.json'))).toBe(false)
    expect(existsSync(join(retainedDir, 'consumer', 'node_modules'))).toBe(false)
    expect(existsSync(join(retainedDir, 'examples', 'SHA256SUMS'))).toBe(true)

    // 4. Zero-compilation verification + unmodified consumer + unmodified runnable examples in real composition all PASS.
    const verified = verifyFrozenBaselineArtifacts({
      baselineDir: retainedDir,
      baseline: repinned.descriptor,
      requireCleanProvenance: true,
    })
    expect(verified.examples).toHaveLength(3)

    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, candidateDir)
    const consumerOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: verified.consumerDir,
      compiledEntry: verified.compiledEntry,
      expectedConsumerSha256: repinned.descriptor.pinnedConsumerSha256!,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
      packageName: repinned.descriptor.packageName,
    }) as { major: number; acceptedOk: boolean }
    expect(consumerOut.major).toBe(1)
    expect(consumerOut.acceptedOk).toBe(true)

    const runnableResult = await verifyRunnableExamplesInRealComposition({
      apiTarballPath: currentTar.tarballPath,
      expectedApiTarballSha256: currentTar.tarballSha256,
      examples: verified.examples,
      workDir: join(workDir, 'runnable-exec'),
    })
    expect(runnableResult.verifiedPackages).toHaveLength(3)
    expect(runnableResult.policyDeniedAndRestored).toBe(true)
    expect(runnableResult.customClientVerified).toBe(true)
    expect(resolveComp01Status({ baseline: repinned.descriptor, usedRetainedFrozenArtifacts: true })).toBe('PASS')
  }, 60_000)

  it('refuses occupied destinations and non-scratch dry-run paths without deleting sentinel files or existing descriptors', async () => {
    const workDir = makeTempDir('comp01-repin-occupied')
    tempDirs.push(workDir)
    const occupiedDir = join(workDir, 'occupied')
    mkdirSync(occupiedDir, { recursive: true })
    const sentinelPath = join(occupiedDir, 'keep.txt')
    writeFileSync(sentinelPath, 'must-survive\n', 'utf8')

    const existingDescriptorPath = join(workDir, 'existing-baseline.json')
    const existingDescriptorBody = '{"baselineId":"prior-pin"}\n'
    writeFileSync(existingDescriptorPath, existingDescriptorBody, 'utf8')

    await expect(
      repinRcBaseline({
        repoRoot: REPO_ROOT,
        gitRef: 'HEAD',
        outDir: occupiedDir,
        baselinePath: existingDescriptorPath,
        dryRun: true,
      }),
    ).rejects.toThrow(/non-empty destination directory/)

    expect(readFileSync(sentinelPath, 'utf8')).toBe('must-survive\n')
    expect(readFileSync(existingDescriptorPath, 'utf8')).toBe(existingDescriptorBody)

    // Dry-run refuses destinations outside scratch space (e.g., under fixtures/legacy-plugins/),
    // even when TMPDIR is set to an ancestor of the checkout.
    const forbiddenFixtureDir = join(REPO_ROOT, 'fixtures/legacy-plugins/should-never-exist')
    const prevTmpDir = process.env['TMPDIR']
    process.env['TMPDIR'] = dirname(REPO_ROOT)
    try {
      await expect(
        repinRcBaseline({
          repoRoot: REPO_ROOT,
          gitRef: 'HEAD',
          outDir: forbiddenFixtureDir,
          dryRun: true,
        }),
      ).rejects.toThrow(/must reside under artifacts\/tmp\//)
    } finally {
      if (prevTmpDir === undefined) delete process.env['TMPDIR']
      else process.env['TMPDIR'] = prevTmpDir
    }
    expect(existsSync(forbiddenFixtureDir)).toBe(false)

    // Non-dry-run refuses a symlinked parent inside artifacts/tmp that points outside the repository.
    const outsideTmp = mkdtempSync(join(tmpdir(), 'comp01-repin-outside-'))
    tempDirs.push(outsideTmp)
    const linkPath = join(workDir, 'outside-link')
    symlinkSync(outsideTmp, linkPath, 'dir')
    await expect(
      repinRcBaseline({
        repoRoot: REPO_ROOT,
        gitRef: 'HEAD',
        outDir: join(linkPath, 'bundle'),
        baselinePath: join(workDir, 'alt-baseline.json'),
        dryRun: false,
      }),
    ).rejects.toThrow(/must reside canonically inside the repository/)
    expect(existsSync(join(outsideTmp, 'bundle'))).toBe(false)

    // Non-dry-run refuses a descriptor path inside or aliasing the bundle directory before creating it.
    const collidingDir = join(workDir, 'check-collision')
    await expect(
      repinRcBaseline({
        repoRoot: REPO_ROOT,
        gitRef: 'HEAD',
        outDir: collidingDir,
        baselinePath: join(collidingDir, 'baseline-manifest.json'),
        dryRun: false,
      }),
    ).rejects.toThrow(/inside or aliasing the retained bundle directory/)
    expect(existsSync(collidingDir)).toBe(false)

    // Non-dry-run refuses a dangling symlink descriptor pointing into the not-yet-created bundle.
    const danglingTargetDir = join(workDir, 'staged-rc')
    const danglingDescriptor = join(workDir, 'dangling-descriptor.json')
    symlinkSync('staged-rc/baseline-manifest.json', danglingDescriptor)
    await expect(
      repinRcBaseline({
        repoRoot: REPO_ROOT,
        gitRef: 'HEAD',
        outDir: danglingTargetDir,
        baselinePath: danglingDescriptor,
        dryRun: false,
      }),
    ).rejects.toThrow(/symlink descriptor path|dangling symlink/)
    expect(readlinkSync(danglingDescriptor)).toBe('staged-rc/baseline-manifest.json')
    expect(existsSync(danglingTargetDir)).toBe(false)

    // Non-dry-run through an external symlink alias pointing INTO the repo still records a
    // canonical repo-relative retainedArtifactsDir that resolves with CONDUCTABLE_COMP01_FROZEN_DIR unset.
    const aliasHostDir = mkdtempSync(join(tmpdir(), 'comp01-repin-alias-'))
    tempDirs.push(aliasHostDir)
    const repoScratchTarget = join(workDir, 'alias-target')
    mkdirSync(repoScratchTarget, { recursive: true })
    const externalAlias = join(aliasHostDir, 'into-repo')
    symlinkSync(repoScratchTarget, externalAlias, 'dir')
    const aliasBundleOut = join(externalAlias, 'bundle')
    const aliasDescriptorPath = join(workDir, 'alias-descriptor.json')

    const aliased = await repinRcBaseline({
      repoRoot: REPO_ROOT,
      gitRef: 'HEAD',
      outDir: aliasBundleOut,
      baselinePath: aliasDescriptorPath,
      dryRun: false,
    })
    expect(aliased.descriptor.retainedArtifactsDir).toBeTruthy()
    expect(aliased.descriptor.retainedArtifactsDir?.startsWith('artifacts/tmp/')).toBe(true)
    const resolvedNoOverride = resolveFrozenBaselineDir(REPO_ROOT, aliased.descriptor, undefined)
    expect(resolvedNoOverride).toBeDefined()
    const reopened = verifyFrozenBaselineArtifacts({
      baselineDir: resolvedNoOverride,
      baseline: aliased.descriptor,
      repoRoot: REPO_ROOT,
      requireCleanProvenance: true,
    })
    expect(reopened.examples).toHaveLength(3)
  }, 60_000)

  it('rejects non-runnable M2 W0 scaffold examples before promoting or overwriting an existing descriptor', async () => {
    const workDir = makeTempDir('comp01-repin-m2-reject')
    tempDirs.push(workDir)
    const apiTar = packCurrentApiV1Tarball(REPO_ROOT, workDir)

    // Direct runnability gate against the checked-in M2 W0 scaffold tarballs (always runs even in shallow CI).
    const m2Scaffolds = M2_W0_SCAFFOLD_EXAMPLES.map((entry) => {
      const tarballPath = resolve(REPO_ROOT, entry.relPath)
      return {
        packageName: entry.packageName,
        tarballPath,
        tarballSha256: sha256Hex(readFileSync(tarballPath)),
      }
    })
    await expect(
      verifyStagedExamplesRunnable({
        apiTarballPath: apiTar.tarballPath,
        examples: m2Scaffolds,
      }),
    ).rejects.toThrow(/not a runnable/)

    // Full CLI/function negative control when M2 commit fa88f94 is available in local git history:
    // proves the pre-existing descriptor stays untouched and outDir is never published.
    if (hasGitCommit(M2_MAIN_COMMIT)) {
      const targetOutDir = join(workDir, 'm2-should-not-publish')
      const priorDescriptorPath = join(workDir, 'prior-comp01-baseline.json')
      const priorDescriptorBody = '{"baselineId":"keep-existing"}\n'
      writeFileSync(priorDescriptorPath, priorDescriptorBody, 'utf8')

      await expect(
        repinRcBaseline({
          repoRoot: REPO_ROOT,
          gitRef: M2_MAIN_COMMIT,
          outDir: targetOutDir,
          baselinePath: priorDescriptorPath,
          dryRun: false,
        }),
      ).rejects.toThrow(/not a runnable/)

      expect(readFileSync(priorDescriptorPath, 'utf8')).toBe(priorDescriptorBody)
      expect(existsSync(targetOutDir)).toBe(false)
    }
  }, 60_000)
})
