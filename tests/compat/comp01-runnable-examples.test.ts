/**
 * Real-composition contract and COMP-01 runnable-example compatibility tests (R07 / ADR-0009).
 *
 * Proves:
 * 1. The three Wave-2 example plugins (`@conductable/example-provider`, `@conductable/example-policy`,
 *    `@conductable/example-custom-client`) pack cleanly and run unmodified against the packed
 *    `@conductable/api-v1` tarball inside the real composed Cordis runtime (real session,
 *    organization, messaging, agent-tools, and UI remote surface) — zero internal imports and
 *    zero workspace source remapping.
 * 2. `comp01-baseline` handling for `examplesRunnableInBaseline: true` fails closed when any
 *    required example is missing, tampered (SHA-256 mismatch), or a non-runnable M2 W0 scaffold.
 */
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sha256Hex } from '../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packBaselineFromGitRef,
  packCurrentApiV1Tarball,
  packCurrentExampleTarballs,
  resolveComp01Status,
  runUnmodifiedConsumerAgainstTarball,
  validateComp01Baseline,
  verifyFrozenBaselineArtifacts,
} from '../../scripts/compat/pack-rc-baseline.mjs'
import { verifyRunnableExamplesInRealComposition } from './comp01-runnable-examples.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

/**
 * Independently pinned M2 W0 scaffold tarballs under `fixtures/legacy-plugins/m2-rc-fa88f94/examples/`
 * so the non-runnable scaffold negative control remains valid after `comp01-baseline.json` advances
 * to a Wave-2 RC with runnable examples.
 */
const M2_W0_SCAFFOLD_EXAMPLES = [
  {
    packageName: '@conductable/example-provider',
    packageVersion: '0.0.0',
    relPath: 'fixtures/legacy-plugins/m2-rc-fa88f94/examples/conductable-example-provider-0.0.0.tgz',
  },
  {
    packageName: '@conductable/example-policy',
    packageVersion: '0.0.0',
    relPath: 'fixtures/legacy-plugins/m2-rc-fa88f94/examples/conductable-example-policy-0.0.0.tgz',
  },
  {
    packageName: '@conductable/example-custom-client',
    packageVersion: '0.0.0',
    relPath: 'fixtures/legacy-plugins/m2-rc-fa88f94/examples/conductable-example-custom-client-0.0.0.tgz',
  },
] as const

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('COMP-01 runnable examples in real Cordis composition (R07 / ADR-0009)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('loads and executes packed Wave-2 provider, policy, and custom-client examples unmodified in the real composition', async () => {
    const workDir = makeTempDir('comp01-w2-examples')
    tempDirs.push(workDir)

    const apiTar = packCurrentApiV1Tarball(REPO_ROOT, workDir)
    const exampleTars = packCurrentExampleTarballs(REPO_ROOT, workDir)
    expect(exampleTars.map((e) => e.packageName)).toEqual([
      '@conductable/example-provider',
      '@conductable/example-policy',
      '@conductable/example-custom-client',
    ])

    const result = await verifyRunnableExamplesInRealComposition({
      apiTarballPath: apiTar.tarballPath,
      expectedApiTarballSha256: apiTar.tarballSha256,
      examples: exampleTars,
      workDir,
    })

    expect(result.verifiedPackages).toEqual([
      '@conductable/example-provider',
      '@conductable/example-policy',
      '@conductable/example-custom-client',
    ])
    expect(result.providerSessionId.length).toBeGreaterThan(0)
    expect(result.policyDeniedAndRestored).toBe(true)
    expect(result.customClientVerified).toBe(true)
  }, 60_000)

  it('passes end-to-end runnable-descriptor control (isRealFrozenRc=true, examplesRunnableInBaseline=true) without bare example imports', async () => {
    const workDir = makeTempDir('comp01-w2-runnable-descriptor')
    tempDirs.push(workDir)
    const frozenDir = join(workDir, 'retained-w2-rc')
    const candidateDir = join(workDir, 'candidate')
    mkdirSync(join(frozenDir, 'examples'), { recursive: true })
    mkdirSync(candidateDir, { recursive: true })

    const activeBaseline = loadComp01Baseline(REPO_ROOT)
    const frozenBuild = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: activeBaseline.gitRef,
      outDir: frozenDir,
      baselineId: 'w2-rc-runnable-sim',
      consumerPath: activeBaseline.consumerPath,
      packageName: activeBaseline.packageName,
      expectedPackageVersion: activeBaseline.packageVersion,
      expectedReportSha256: activeBaseline.contractReportSha256,
      expectedExports: activeBaseline.expectedExports,
    })
    // Remove source + tsconfig so zero compilation of frozen consumer is physically enforced.
    rmSync(join(frozenBuild.consumerDir, 'src'), { recursive: true, force: true })
    rmSync(join(frozenBuild.consumerDir, 'tsconfig.json'), { force: true })
    rmSync(join(frozenDir, 'baseline-src'), { recursive: true, force: true })

    const packedExamples = packCurrentExampleTarballs(REPO_ROOT, workDir)
    const descriptorExamples = packedExamples.map((ex) => {
      const fileName = basename(ex.tarballPath)
      const relTarball = `examples/${fileName}`
      copyFileSync(ex.tarballPath, join(frozenDir, relTarball))
      return {
        packageName: ex.packageName,
        packageVersion: ex.packageVersion,
        tarball: relTarball,
        bytes: ex.bytes,
        tarballSha256: ex.tarballSha256,
      }
    })

    const runnableDescriptor = validateComp01Baseline(
      {
        ...activeBaseline,
        baselineId: 'w2-rc-runnable-sim',
        isRealFrozenRc: true,
        examplesRunnableInBaseline: true,
        gitDirty: false,
        retainedArtifactsDir: null,
        pinnedTarballSha256: frozenBuild.manifest.tarballSha256,
        pinnedConsumerSha256: frozenBuild.manifest.compiledConsumerSha256,
        examples: descriptorExamples,
      },
      'w2-rc-runnable-sim',
    )

    const verified = verifyFrozenBaselineArtifacts({
      baselineDir: frozenDir,
      baseline: runnableDescriptor,
      requireCleanProvenance: true,
    })
    expect(verified.examples).toHaveLength(3)

    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, candidateDir)
    const consumerOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: verified.consumerDir,
      compiledEntry: verified.compiledEntry,
      expectedConsumerSha256: runnableDescriptor.pinnedConsumerSha256!,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
      packageName: runnableDescriptor.packageName,
    }) as { major: number; acceptedOk: boolean }
    expect(consumerOut.major).toBe(1)
    expect(consumerOut.acceptedOk).toBe(true)

    const runnableRes = await verifyRunnableExamplesInRealComposition({
      apiTarballPath: currentTar.tarballPath,
      expectedApiTarballSha256: currentTar.tarballSha256,
      examples: verified.examples,
      workDir: join(workDir, 'runnable-exec'),
    })
    expect(runnableRes.verifiedPackages).toHaveLength(3)
    expect(runnableRes.policyDeniedAndRestored).toBe(true)
    expect(runnableRes.customClientVerified).toBe(true)
    expect(resolveComp01Status({ baseline: runnableDescriptor, usedRetainedFrozenArtifacts: true })).toBe('PASS')
  }, 60_000)

  it('fails closed on missing required examples, tampered example tarballs, or non-runnable M2 W0 scaffolds', async () => {
    const workDir = makeTempDir('comp01-w2-examples-neg')
    tempDirs.push(workDir)

    const baseline = loadComp01Baseline(REPO_ROOT)

    // 1. Descriptor validation rejects examplesRunnableInBaseline=true when any required example is missing.
    expect(() =>
      validateComp01Baseline(
        {
          ...baseline,
          isRealFrozenRc: true,
          examplesRunnableInBaseline: true,
          examples: (baseline.examples ?? []).slice(0, 2),
        },
        'missing-example-control',
      ),
    ).toThrow(/missing required examples/)

    const apiTar = packCurrentApiV1Tarball(REPO_ROOT, workDir)
    const exampleTars = packCurrentExampleTarballs(REPO_ROOT, workDir)

    // 2. Missing required example tarball fails closed.
    await expect(
      verifyRunnableExamplesInRealComposition({
        apiTarballPath: apiTar.tarballPath,
        expectedApiTarballSha256: apiTar.tarballSha256,
        examples: exampleTars.slice(0, 2),
        workDir: join(workDir, 'missing-case'),
      }),
    ).rejects.toThrow(/Missing required runnable example tarballs/)

    // 3. Tampered example tarball fails closed on SHA-256 mismatch.
    const tamperedTar = join(workDir, 'tampered-provider.tgz')
    copyFileSync(exampleTars[0]!.tarballPath, tamperedTar)
    appendFileSync(tamperedTar, Buffer.from([0x00]))
    await expect(
      verifyRunnableExamplesInRealComposition({
        apiTarballPath: apiTar.tarballPath,
        expectedApiTarballSha256: apiTar.tarballSha256,
        examples: [
          { ...exampleTars[0]!, tarballPath: tamperedTar },
          exampleTars[1]!,
          exampleTars[2]!,
        ],
        workDir: join(workDir, 'tampered-case'),
      }),
    ).rejects.toThrow(/SHA-256 mismatch/)

    // 4. Non-runnable M2 W0 scaffold tarballs (independently pinned under fixtures/legacy-plugins/m2-rc-fa88f94)
    // fail closed if treated as runnable — remains valid even after comp01-baseline.json advances to W2 RC.
    const m2ScaffoldTarballs = M2_W0_SCAFFOLD_EXAMPLES.map((entry) => {
      const tarballPath = resolve(REPO_ROOT, entry.relPath)
      return {
        packageName: entry.packageName,
        packageVersion: entry.packageVersion,
        tarballPath,
        tarballSha256: sha256Hex(readFileSync(tarballPath)),
      }
    })
    await expect(
      verifyRunnableExamplesInRealComposition({
        apiTarballPath: apiTar.tarballPath,
        expectedApiTarballSha256: apiTar.tarballSha256,
        examples: m2ScaffoldTarballs,
        workDir: join(workDir, 'm2-scaffold-case'),
      }),
    ).rejects.toThrow(/not a runnable/)
  }, 60_000)
})
