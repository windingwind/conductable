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
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadComp01Baseline,
  packCurrentApiV1Tarball,
  packCurrentExampleTarballs,
  resolveFrozenBaselineDir,
  validateComp01Baseline,
  verifyFrozenBaselineArtifacts,
} from '../../scripts/compat/pack-rc-baseline.mjs'
import { verifyRunnableExamplesInRealComposition } from './comp01-runnable-examples.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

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

    // 4. Non-runnable M2 W0 scaffold tarballs (m2-rc-fa88f94) fail closed if treated as runnable.
    expect(baseline.isRealFrozenRc).toBe(true)
    expect(baseline.examplesRunnableInBaseline).toBe(false)
    const frozenDir = resolveFrozenBaselineDir(REPO_ROOT, baseline)
    const verifiedM2 = verifyFrozenBaselineArtifacts({
      baselineDir: frozenDir,
      baseline,
      requireCleanProvenance: true,
    })
    expect(verifiedM2.examples).toHaveLength(3)
    await expect(
      verifyRunnableExamplesInRealComposition({
        apiTarballPath: apiTar.tarballPath,
        expectedApiTarballSha256: apiTar.tarballSha256,
        examples: verifiedM2.examples,
        workDir: join(workDir, 'm2-scaffold-case'),
      }),
    ).rejects.toThrow(/not a runnable/)
  }, 60_000)
})
