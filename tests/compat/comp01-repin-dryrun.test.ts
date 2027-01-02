/**
 * Dry-run verification of `scripts/compat/repin-rc-baseline.mjs` against the current
 * `integration/w2` HEAD (`R07` / `COMP-01` / `ADR-0009`).
 *
 * Confirms that re-pinning from a Wave-2 commit with runnable examples works in a single step
 * (packing `@conductable/api-v1`, pre-compiling `rc-consumer`, packing all three runnable example
 * tarballs, stripping sources, validating the descriptor with `isRealFrozenRc: true` and
 * `examplesRunnableInBaseline: true`, and executing both the pre-compiled consumer and all three
 * examples unmodified against the current build) WITHOUT modifying the checked-in
 * `fixtures/legacy-plugins/comp01-baseline.json`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  packCurrentApiV1Tarball,
  resolveComp01Status,
  resolveGitCommit,
  runUnmodifiedConsumerAgainstTarball,
  verifyFrozenBaselineArtifacts,
} from '../../scripts/compat/pack-rc-baseline.mjs'
import { repinRcBaseline } from '../../scripts/compat/repin-rc-baseline.mjs'
import { verifyRunnableExamplesInRealComposition } from './comp01-runnable-examples.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('COMP-01 single-step baseline re-pin dry-run against current HEAD', () => {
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
    const repinned = repinRcBaseline({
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
})
