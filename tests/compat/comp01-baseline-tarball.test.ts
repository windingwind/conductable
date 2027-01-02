/**
 * Frozen-RC tarball compatibility without recompilation (`COMP-02`, spec p.36, ADR-0004).
 * File retains `comp01-*` path for minimal diff; emits spec-row manifest `artifacts/evidence/COMP-02/`.
 *
 * Separates two paths:
 * - **Stand-in rehearsal (`isRealFrozenRc: false`)**: packs `@conductable/api-v1` and
 *   `fixtures/legacy-plugins/rc-consumer` from the pinned git ref in
 *   `fixtures/legacy-plugins/comp01-baseline.json`, verifies `baseline-manifest.json` and
 *   `SHA256SUMS`, runs the pre-compiled consumer unmodified against the current tree's packed
 *   `@conductable/api-v1` tarball and composed Cordis runtime, and ALWAYS emits `NOT_VERIFIED`
 *   (source-rebuilt artifacts can never claim `PASS`).
 * - **Retained frozen RC (`isRealFrozenRc: true`)**: requires affirmative clean provenance
 *   (`gitDirty: false`), independently pinned `pinnedTarballSha256` and `pinnedConsumerSha256`,
 *   and the retained artifact directory resolved from the checked-in `retainedArtifactsDir`
 *   default in `fixtures/legacy-plugins/comp01-baseline.json` (or overridden via
 *   `CONDUCTABLE_COMP01_FROZEN_DIR`). Performs zero compilation of the frozen v1 artifacts and
 *   fails closed if any retained artifact, provenance flag, commit, or pin is missing or altered.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY } from '../../packages/api-v1/src/access/index.js'
import { MESSAGING_SERVICE_KEY } from '../../packages/api-v1/src/messaging/index.js'
import { ORGANIZATION_SERVICE_KEY } from '../../packages/api-v1/src/organization/index.js'
import { SESSION_SERVICE_KEY } from '../../packages/api-v1/src/session/index.js'
import type { AccessServiceHandle } from '../../packages/session/src/index.js'
import { extractTarballToNodeModules, sha256Hex } from '../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packBaselineFromGitRef,
  packCurrentApiV1Tarball,
  resolveComp01AggregateStatus,
  resolveComp01Status,
  resolveFrozenBaselineDir,
  resolveGitCommit,
  runUnmodifiedConsumerAgainstTarball,
  validateComp01Baseline,
  verifyBaselineManifest,
  verifyFrozenBaselineArtifacts,
} from '../../scripts/compat/pack-rc-baseline.mjs'
import { composeCordisPlugins } from '../e2e/support/compose.js'
import { emitCompatEvidence } from './compat-evidence.js'
import {
  verifyRunnableExamplesInRealComposition,
  type PackedExampleTarball,
} from './comp01-runnable-examples.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const COMP01_CMD = 'corepack pnpm@11.28.5 exec vitest run tests/compat/comp01-baseline-tarball.test.ts'

interface ConsumerOutput {
  readonly major: number
  readonly accessApiVersion: string
  readonly keys: readonly string[]
  readonly rangeOk: boolean
  readonly rangeDenied: boolean
  readonly digest: string
  readonly sessionId: string
  readonly acceptedOk: boolean
  readonly unsupportedErrorValid: boolean
}

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('COMP-01: pinned baseline tarball compatibility without recompilation', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies pinned baseline against current api-v1 tarball and live Cordis runtime, recording all artifact hashes', async () => {
    const baseline = loadComp01Baseline(REPO_ROOT)
    const outDir = makeTempDir('comp01-baseline')
    tempDirs.push(outDir)

    const usedRetainedFrozenArtifacts = baseline.isRealFrozenRc
    const frozenDir = baseline.isRealFrozenRc ? resolveFrozenBaselineDir(REPO_ROOT, baseline) : undefined
    const built = baseline.isRealFrozenRc
      ? verifyFrozenBaselineArtifacts({
          baselineDir: frozenDir,
          baseline,
          requireCleanProvenance: true,
        })
      : packBaselineFromGitRef({
          repoRoot: REPO_ROOT,
          gitRef: baseline.gitRef,
          outDir,
          baselineId: baseline.baselineId,
          consumerPath: baseline.consumerPath,
          packageName: baseline.packageName,
          expectedPackageVersion: baseline.packageVersion,
          expectedReportSha256: baseline.contractReportSha256,
          expectedExports: baseline.expectedExports,
        })

    const verifiedManifest = verifyBaselineManifest(
      built.manifestPath,
      baseline.isRealFrozenRc ? frozenDir! : outDir,
    )
    let frozenExamplesLoaded = false
    const frozenExamplePackages: string[] = []
    const verifiedExampleTarballs: PackedExampleTarball[] = []
    if (baseline.isRealFrozenRc && Array.isArray(baseline.examples) && baseline.examples.length > 0) {
      if (baseline.examplesRunnableInBaseline === true) {
        // Runnable examples import `@conductable/api-v1/*`, so they are staged alongside the
        // candidate `@conductable/api-v1` tarball and loaded/executed in step 4 below rather than
        // imported bare before `@conductable/api-v1` is installed.
        for (const ex of baseline.examples) {
          const exPath = resolve(frozenDir!, ex.tarball)
          expect(existsSync(exPath), `Retained example tarball missing: ${exPath}`).toBe(true)
          expect(sha256Hex(readFileSync(exPath)), `Example SHA-256 mismatch for ${ex.packageName}`).toBe(ex.tarballSha256)
          frozenExamplePackages.push(ex.packageName)
          verifiedExampleTarballs.push({
            packageName: ex.packageName,
            packageVersion: ex.packageVersion,
            tarballPath: exPath,
            tarballSha256: ex.tarballSha256,
          })
        }
      } else {
        const exampleProbeDir = makeTempDir('comp01-example-probe')
        tempDirs.push(exampleProbeDir)
        for (const ex of baseline.examples) {
          const exPath = resolve(frozenDir!, ex.tarball)
          expect(existsSync(exPath), `Retained example tarball missing: ${exPath}`).toBe(true)
          expect(sha256Hex(readFileSync(exPath)), `Example SHA-256 mismatch for ${ex.packageName}`).toBe(ex.tarballSha256)
          const extractedEx = extractTarballToNodeModules(exPath, exampleProbeDir, ex.packageName)
          const exPkg = JSON.parse(readFileSync(join(extractedEx, 'package.json'), 'utf8')) as {
            name?: string
            version?: string
            main?: string
            exports?: Record<string, unknown>
          }
          expect(exPkg.name).toBe(ex.packageName)
          expect(exPkg.version).toBe(ex.packageVersion)
          const entryRel =
            typeof exPkg.exports?.['.'] === 'object' && exPkg.exports['.'] !== null
              ? String((exPkg.exports['.'] as Record<string, unknown>)['default'])
              : (exPkg.main ?? './lib/index.js')
          const loadedMod = (await import(pathToFileURL(join(extractedEx, entryRel)).href)) as Record<string, unknown>
          expect(Object.keys(loadedMod).length).toBeGreaterThan(0)
          frozenExamplePackages.push(ex.packageName)
          verifiedExampleTarballs.push({
            packageName: ex.packageName,
            packageVersion: ex.packageVersion,
            tarballPath: exPath,
            tarballSha256: ex.tarballSha256,
          })
        }
        frozenExamplesLoaded = frozenExamplePackages.length === baseline.examples.length
      }
    }
    expect(verifiedManifest.resolvedCommit).toBe(baseline.gitRef)
    expect(verifiedManifest.resolvedCommit).not.toBe(resolveGitCommit(REPO_ROOT, 'HEAD'))
    expect(verifiedManifest.packageVersion).toBe(baseline.packageVersion)
    expect(verifiedManifest.contractReportSha256).toBe(baseline.contractReportSha256)
    expect(verifiedManifest.tarball).toContain(verifiedManifest.tarballSha256.slice(0, 12))

    // 1. Run pre-compiled baseline RC consumer against its own unmodified baseline tarball.
    const baselineOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: built.consumerDir,
      compiledEntry: built.compiledEntry,
      expectedConsumerSha256: built.manifest.compiledConsumerSha256,
      tarballPath: built.tarballPath,
      expectedTarballSha256: built.manifest.tarballSha256,
      packageName: baseline.packageName,
    }) as ConsumerOutput

    expect(baselineOut.major).toBe(1)
    expect(baselineOut.rangeOk).toBe(true)
    expect(baselineOut.rangeDenied).toBe(false)
    expect(baselineOut.acceptedOk).toBe(true)
    expect(baselineOut.unsupportedErrorValid).toBe(true)

    // 2. Pack the CURRENT tree's @conductable/api-v1 tarball and run the EXACT SAME pre-compiled
    // baseline consumer against it WITHOUT recompiling (equal or additive API reports both allowed).
    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, outDir)
    const upgradedOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: built.consumerDir,
      compiledEntry: built.compiledEntry,
      expectedConsumerSha256: built.manifest.compiledConsumerSha256,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
      packageName: baseline.packageName,
    }) as ConsumerOutput

    expect(upgradedOut).toEqual(baselineOut)

    // 3. Load the unmodified baseline tarball's entry points alongside the current tree's composed
    // Cordis host runtime to confirm service keys resolve live services and error shapes interoperate.
    const runtimeProbeDir = makeTempDir('comp01-runtime-probe')
    tempDirs.push(runtimeProbeDir)
    const extractedBaselineApi = extractTarballToNodeModules(built.tarballPath, runtimeProbeDir, baseline.packageName)
    const baselineRootMod = (await import(pathToFileURL(join(extractedBaselineApi, 'lib/index.js')).href)) as {
      ACCESS_SERVICE_KEY: string
      isConductableErrorV1: (v: unknown) => boolean
    }
    const baselineSessionMod = (await import(
      pathToFileURL(join(extractedBaselineApi, 'lib/session/index.js')).href
    )) as { SESSION_SERVICE_KEY: string }
    const baselineOrgMod = (await import(
      pathToFileURL(join(extractedBaselineApi, 'lib/organization/index.js')).href
    )) as { ORGANIZATION_SERVICE_KEY: string }
    const baselineMsgMod = (await import(
      pathToFileURL(join(extractedBaselineApi, 'lib/messaging/index.js')).href
    )) as { MESSAGING_SERVICE_KEY: string }

    expect(baselineRootMod.ACCESS_SERVICE_KEY).toBe(ACCESS_SERVICE_KEY)
    expect(baselineSessionMod.SESSION_SERVICE_KEY).toBe(SESSION_SERVICE_KEY)
    expect(baselineOrgMod.ORGANIZATION_SERVICE_KEY).toBe(ORGANIZATION_SERVICE_KEY)
    expect(baselineMsgMod.MESSAGING_SERVICE_KEY).toBe(MESSAGING_SERVICE_KEY)

    const composed = await composeCordisPlugins({
      order: ['session', 'organization', 'messaging', 'agent-tools'],
      dataDir: join(runtimeProbeDir, 'runtime-data'),
    })
    try {
      const ctxRecord = composed.ctx as unknown as Record<string, unknown>
      const access = ctxRecord[baselineRootMod.ACCESS_SERVICE_KEY] as AccessServiceHandle | undefined
      expect(access).toBeDefined()
      expect(ctxRecord[baselineSessionMod.SESSION_SERVICE_KEY]).toBeDefined()
      expect(ctxRecord[baselineOrgMod.ORGANIZATION_SERVICE_KEY]).toBeDefined()
      expect(ctxRecord[baselineMsgMod.MESSAGING_SERVICE_KEY]).toBeDefined()

      const ownerRes = await access!.authenticate({ kind: 'localOwner', secret: access!.getOwnerSecret() })
      expect(ownerRes.ok).toBe(true)
      const badAuth = await access!.authenticate({ kind: 'localOwner', secret: 'wrong-secret' })
      expect(badAuth.ok).toBe(false)
      if (!badAuth.ok) {
        expect(baselineRootMod.isConductableErrorV1(badAuth.error)).toBe(true)
      }
    } finally {
      await composed.dispose()
    }

    // 4. When a baseline freezes runnable examples (`examplesRunnableInBaseline: true`), COMP-01 PASS
    // requires actually loading and running all three unmodified frozen example tarballs against
    // the current `@conductable/api-v1` tarball inside the real composed Cordis runtime.
    let frozenExamplesRunnableVerified = false
    if (baseline.isRealFrozenRc && baseline.examplesRunnableInBaseline === true) {
      const runnableDir = makeTempDir('comp01-runnable-examples')
      tempDirs.push(runnableDir)
      const runnableResult = await verifyRunnableExamplesInRealComposition({
        apiTarballPath: currentTar.tarballPath,
        expectedApiTarballSha256: currentTar.tarballSha256,
        examples: verifiedExampleTarballs,
        workDir: runnableDir,
      })
      expect(runnableResult.policyDeniedAndRestored).toBe(true)
      expect(runnableResult.customClientVerified).toBe(true)
      expect(runnableResult.providerSessionId.length).toBeGreaterThan(0)
      frozenExamplesLoaded = runnableResult.verifiedPackages.length === 3
      frozenExamplesRunnableVerified = frozenExamplesLoaded
    }

    // 5. Emit honest COMP-01 evidence manifest recording baseline, consumer, AND candidate tarball hashes.
    // Even with a real frozen M2 RC api-v1 baseline (isRealFrozenRc=true), full COMP-01 PASS
    // requires runnable frozen example plugins (examplesRunnableInBaseline=true) per ADR-0009 (A-L6-03).
    const consumerStatus = resolveComp01Status({ baseline, usedRetainedFrozenArtifacts })
    const status = resolveComp01AggregateStatus({
      baseline,
      usedRetainedFrozenArtifacts,
      frozenExamplesRunnableVerified,
    })
    const evidence = emitCompatEvidence({
      requirement: 'R07',
      test: 'COMP-02',
      status,
      command: COMP01_CMD,
      expected: {
        baselineId: baseline.baselineId,
        gitRef: baseline.gitRef,
        isRealFrozenRc: baseline.isRealFrozenRc,
        usedRetainedFrozenArtifacts,
        unmodifiedConsumerMatches: true,
        frozenExamplesLoaded: true,
        frozenExamplesRunnableVerified: true,
      },
      actual: {
        isRealFrozenRc: baseline.isRealFrozenRc,
        usedRetainedFrozenArtifacts,
        frozenApiConsumerStatus: consumerStatus,
        frozenExamplesLoaded,
        frozenExamplePackages,
        frozenExamplesRunnableVerified,
        baselineContractReportSha256: built.manifest.contractReportSha256,
        currentContractReportSha256: currentTar.contractReportSha256,
        baselineTarball: built.manifest.tarball,
        baselineTarballSha256: built.manifest.tarballSha256,
        currentTarball: currentTar.tarballName,
        currentTarballSha256: currentTar.tarballSha256,
        compiledConsumerSha256: built.manifest.compiledConsumerSha256,
        unmodifiedConsumerMatches: true,
      },
      notes:
        status === 'PASS'
          ? `COMP-02 PASS: retained frozen RC artifacts for ${baseline.baselineId} (${baseline.gitRef.slice(0, 7)}) and all runnable frozen examples verified against independently pinned hashes with zero compilation of frozen artifacts.`
          : consumerStatus === 'PASS'
            ? `COMP-02 frozen api-v1 consumer PASS for ${baseline.baselineId} (${baseline.gitRef.slice(0, 7)}, isRealFrozenRc=true, zero compilation, all 3 M2 W0 example tarballs hash-verified and loaded); COMP-02 status remains NOT_VERIFIED until a Wave-2 RC freezes full runnable provider/policy/client examples (examplesRunnableInBaseline=true).`
            : `COMP-02 source-rebuilt rehearsal verified against stand-in baseline ${baseline.baselineId} (${baseline.gitRef.slice(0, 7)}); remains NOT_VERIFIED until retained frozen RC artifacts are pinned and supplied via CONDUCTABLE_COMP01_FROZEN_DIR.`,
    })

    const persisted = JSON.parse(readFileSync(evidence.manifestPath, 'utf8')) as {
      status: string
      actual: Record<string, unknown>
    }
    expect(persisted.status).toBe(
      baseline.isRealFrozenRc && baseline.examplesRunnableInBaseline === true ? 'PASS' : 'NOT_VERIFIED',
    )
    expect(persisted.actual['currentTarballSha256']).toBe(currentTar.tarballSha256)
    expect(persisted.actual['baselineTarballSha256']).toBe(built.manifest.tarballSha256)
    expect(persisted.actual['compiledConsumerSha256']).toBe(built.manifest.compiledConsumerSha256)
  }, 60_000)

  it('verifies retained frozen RC artifacts with zero compilation and fails closed when pins or retained artifacts are missing or altered', () => {
    const standin = loadComp01Baseline(REPO_ROOT)

    // Negative controls: explicitly clear provenance/pins so these remain valid negative fixtures even
    // after comp01-baseline.json is populated with real frozen RC hashes.
    expect(() =>
      validateComp01Baseline(
        { ...standin, isRealFrozenRc: true, gitDirty: true, pinnedTarballSha256: 'a'.repeat(64), pinnedConsumerSha256: 'b'.repeat(64) },
        'dirty-descriptor-control',
      ),
    ).toThrow(/gitDirty: false/)
    expect(() =>
      validateComp01Baseline(
        { ...standin, isRealFrozenRc: true, gitDirty: false, pinnedTarballSha256: null, pinnedConsumerSha256: null },
        'missing-tarball-pin-control',
      ),
    ).toThrow(/requires 64-hex "pinnedTarballSha256"/)
    expect(() =>
      validateComp01Baseline(
        { ...standin, isRealFrozenRc: true, gitDirty: false, pinnedTarballSha256: 'a'.repeat(64), pinnedConsumerSha256: null },
        'missing-consumer-pin-control',
      ),
    ).toThrow(/requires 64-hex "pinnedConsumerSha256"/)

    // Negative control: isRealFrozenRc=true with source-rebuilt flag (usedRetainedFrozenArtifacts=false) cannot emit PASS.
    expect(() =>
      resolveComp01Status({ baseline: { isRealFrozenRc: true }, usedRetainedFrozenArtifacts: false }),
    ).toThrow(/cannot emit PASS/)

    // Negative controls (A-L6-03): COMP-01 aggregate manifest CANNOT emit PASS while examplesRunnableInBaseline is false.
    expect(
      resolveComp01AggregateStatus({
        baseline: { isRealFrozenRc: true, examplesRunnableInBaseline: false },
        usedRetainedFrozenArtifacts: true,
        frozenExamplesRunnableVerified: false,
      }),
    ).toBe('NOT_VERIFIED')
    expect(() =>
      resolveComp01AggregateStatus({
        baseline: { isRealFrozenRc: true, examplesRunnableInBaseline: false },
        usedRetainedFrozenArtifacts: true,
        frozenExamplesRunnableVerified: true,
      }),
    ).toThrow(/examplesRunnableInBaseline is false/)
    expect(
      resolveComp01AggregateStatus({
        baseline: { isRealFrozenRc: true, examplesRunnableInBaseline: true },
        usedRetainedFrozenArtifacts: true,
        frozenExamplesRunnableVerified: false,
      }),
    ).toBe('NOT_VERIFIED')
    expect(
      resolveComp01AggregateStatus({
        baseline: { isRealFrozenRc: true, examplesRunnableInBaseline: true },
        usedRetainedFrozenArtifacts: true,
        frozenExamplesRunnableVerified: true,
      }),
    ).toBe('PASS')

    // Prepare a simulated retained frozen artifact directory, then DELETE consumer source + tsconfig
    // so compilation is physically impossible during verification.
    const frozenDir = makeTempDir('comp01-frozen-retained')
    const candidateDir = makeTempDir('comp01-frozen-candidate')
    tempDirs.push(frozenDir, candidateDir)

    const frozenBuild = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: standin.gitRef,
      outDir: frozenDir,
      baselineId: 'rc-retained-sim',
      consumerPath: standin.consumerPath,
      packageName: standin.packageName,
      expectedPackageVersion: standin.packageVersion,
      expectedReportSha256: standin.contractReportSha256,
      expectedExports: standin.expectedExports,
    })
    rmSync(join(frozenBuild.consumerDir, 'src'), { recursive: true, force: true })
    rmSync(join(frozenBuild.consumerDir, 'tsconfig.json'), { force: true })
    rmSync(join(frozenDir, 'baseline-src'), { recursive: true, force: true })

    const frozenDescriptor = validateComp01Baseline(
      {
        ...standin,
        baselineId: 'rc-retained-sim',
        isRealFrozenRc: true,
        examplesRunnableInBaseline: false,
        examples: [],
        gitDirty: false,
        retainedArtifactsDir: null,
        pinnedTarballSha256: frozenBuild.manifest.tarballSha256,
        pinnedConsumerSha256: frozenBuild.manifest.compiledConsumerSha256,
      },
      'rc-retained-sim',
    )

    // Negative control: isRealFrozenRc=true with missing retained directory fails closed.
    expect(() =>
      verifyFrozenBaselineArtifacts({
        baselineDir: undefined,
        baseline: frozenDescriptor,
        requireCleanProvenance: true,
      }),
    ).toThrow(/CONDUCTABLE_COMP01_FROZEN_DIR/)

    // Negative control: retained baseline-manifest.json with gitDirty=true fails closed.
    const dirtyCopyDir = makeTempDir('comp01-dirty-manifest')
    tempDirs.push(dirtyCopyDir)
    cpSync(frozenDir, dirtyCopyDir, { recursive: true })
    const dirtyManifestPath = join(dirtyCopyDir, 'baseline-manifest.json')
    const dirtyManifest = JSON.parse(readFileSync(dirtyManifestPath, 'utf8')) as Record<string, unknown>
    dirtyManifest['gitDirty'] = true
    writeFileSync(dirtyManifestPath, JSON.stringify(dirtyManifest, null, 2) + '\n', 'utf8')
    expect(() =>
      verifyFrozenBaselineArtifacts({
        baselineDir: dirtyCopyDir,
        baseline: frozenDescriptor,
        requireCleanProvenance: true,
      }),
    ).toThrow(/gitDirty: false/)

    // Negative control: retained baseline-manifest.json with missing gitDirty fails closed when clean provenance is required.
    const missingDirtyDir = makeTempDir('comp01-missing-dirty')
    tempDirs.push(missingDirtyDir)
    cpSync(frozenDir, missingDirtyDir, { recursive: true })
    const missingDirtyManifestPath = join(missingDirtyDir, 'baseline-manifest.json')
    const missingDirtyManifest = JSON.parse(readFileSync(missingDirtyManifestPath, 'utf8')) as Record<string, unknown>
    delete missingDirtyManifest['gitDirty']
    writeFileSync(missingDirtyManifestPath, JSON.stringify(missingDirtyManifest, null, 2) + '\n', 'utf8')
    expect(() =>
      verifyFrozenBaselineArtifacts({
        baselineDir: missingDirtyDir,
        baseline: frozenDescriptor,
        requireCleanProvenance: true,
      }),
    ).toThrow(/gitDirty: false/)

    // Negative control: retained baseline-manifest.json with mismatched resolvedCommit fails closed.
    const wrongCommitDir = makeTempDir('comp01-wrong-commit')
    tempDirs.push(wrongCommitDir)
    cpSync(frozenDir, wrongCommitDir, { recursive: true })
    const wrongCommitManifestPath = join(wrongCommitDir, 'baseline-manifest.json')
    const wrongCommitManifest = JSON.parse(readFileSync(wrongCommitManifestPath, 'utf8')) as Record<string, unknown>
    wrongCommitManifest['resolvedCommit'] = '0'.repeat(40)
    writeFileSync(wrongCommitManifestPath, JSON.stringify(wrongCommitManifest, null, 2) + '\n', 'utf8')
    expect(() =>
      verifyFrozenBaselineArtifacts({
        baselineDir: wrongCommitDir,
        baseline: frozenDescriptor,
        requireCleanProvenance: true,
      }),
    ).toThrow(/resolvedCommit mismatch/)

    // Positive frozen path: verifies retained artifacts with zero compilation, keeps retained
    // consumerDir strictly untouched, and runs against current tarball in a fresh staged dir.
    rmSync(join(frozenBuild.consumerDir, 'node_modules'), { recursive: true, force: true })
    const verifiedFrozen = verifyFrozenBaselineArtifacts({
      baselineDir: frozenDir,
      baseline: frozenDescriptor,
    })
    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, candidateDir)
    const frozenOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: verifiedFrozen.consumerDir,
      compiledEntry: verifiedFrozen.compiledEntry,
      expectedConsumerSha256: frozenDescriptor.pinnedConsumerSha256!,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
      packageName: frozenDescriptor.packageName,
    }) as ConsumerOutput
    expect(frozenOut.major).toBe(1)
    expect(frozenOut.acceptedOk).toBe(true)
    expect(existsSync(join(verifiedFrozen.consumerDir, 'node_modules'))).toBe(false)
    expect(resolveComp01Status({ baseline: frozenDescriptor, usedRetainedFrozenArtifacts: true })).toBe('PASS')

    // Negative control: a stale baseline installation under retained consumer/dist/node_modules
    // MUST NOT shadow a broken candidate tarball that removes the ./session export.
    extractTarballToNodeModules(
      verifiedFrozen.tarballPath,
      join(verifiedFrozen.consumerDir, 'dist'),
      frozenDescriptor.packageName,
    )
    const brokenTarStage = join(candidateDir, 'broken-candidate')
    mkdirSync(brokenTarStage, { recursive: true })
    execFileSync('tar', ['-xzf', currentTar.tarballPath, '-C', brokenTarStage])
    const brokenPkgPath = join(brokenTarStage, 'package/package.json')
    const brokenPkg = JSON.parse(readFileSync(brokenPkgPath, 'utf8')) as { exports: Record<string, unknown> }
    delete brokenPkg.exports['./session']
    writeFileSync(brokenPkgPath, `${JSON.stringify(brokenPkg, null, 2)}\n`, 'utf8')
    const brokenTarPath = join(candidateDir, 'broken-missing-session.tgz')
    execFileSync('tar', ['-czf', brokenTarPath, '-C', brokenTarStage, 'package'])
    const brokenTarSha = sha256Hex(readFileSync(brokenTarPath))
    expect(() =>
      runUnmodifiedConsumerAgainstTarball({
        consumerDir: verifiedFrozen.consumerDir,
        compiledEntry: verifiedFrozen.compiledEntry,
        expectedConsumerSha256: frozenDescriptor.pinnedConsumerSha256!,
        tarballPath: brokenTarPath,
        expectedTarballSha256: brokenTarSha,
        packageName: frozenDescriptor.packageName,
      }),
    ).toThrow(/ERR_PACKAGE_PATH_NOT_EXPORTED/)

    // Negative control: if consumer JS is re-emitted/modified AND the directory's local manifest +
    // SHA256SUMS are rewritten to match, independently pinned pinnedConsumerSha256 STILL rejects it.
    appendFileSync(verifiedFrozen.compiledEntry, '\n//# sourceMappingURL=consumer.js.map\n')
    const reemittedConsumerSha = sha256Hex(readFileSync(verifiedFrozen.compiledEntry))
    const rewrittenManifest = { ...verifiedFrozen.manifest, compiledConsumerSha256: reemittedConsumerSha }
    writeFileSync(verifiedFrozen.manifestPath, `${JSON.stringify(rewrittenManifest, null, 2)}\n`, 'utf8')
    writeFileSync(
      join(frozenDir, 'SHA256SUMS'),
      `${rewrittenManifest.tarballSha256}  ${rewrittenManifest.tarball}\n${reemittedConsumerSha}  ${rewrittenManifest.compiledConsumer}\n`,
      'utf8',
    )
    expect(() =>
      verifyFrozenBaselineArtifacts({ baselineDir: frozenDir, baseline: frozenDescriptor }),
    ).toThrow(/pinnedConsumerSha256/)
  }, 60_000)

  it('allows unchanged public API declarations between baseline and candidate tarballs', () => {
    const outDir = makeTempDir('comp01-unchanged-api')
    tempDirs.push(outDir)

    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, outDir)
    const sameApiBaseline = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: 'HEAD',
      outDir,
      baselineId: 'unchanged-api-control',
      expectedReportSha256: currentTar.contractReportSha256,
    })
    expect(sameApiBaseline.manifest.contractReportSha256).toBe(currentTar.contractReportSha256)

    const baseOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: sameApiBaseline.consumerDir,
      compiledEntry: sameApiBaseline.compiledEntry,
      expectedConsumerSha256: sameApiBaseline.manifest.compiledConsumerSha256,
      tarballPath: sameApiBaseline.tarballPath,
      expectedTarballSha256: sameApiBaseline.manifest.tarballSha256,
    }) as ConsumerOutput
    const candOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: sameApiBaseline.consumerDir,
      compiledEntry: sameApiBaseline.compiledEntry,
      expectedConsumerSha256: sameApiBaseline.manifest.compiledConsumerSha256,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
    }) as ConsumerOutput

    expect(candOut).toEqual(baseOut)
  }, 60_000)

  it('rejects mismatched packageVersion and tampered tarball, consumer, or SHA256SUMS', () => {
    const baseline = loadComp01Baseline(REPO_ROOT)

    // Mismatched expectedPackageVersion fails closed.
    const badVersionDir = makeTempDir('comp01-bad-version')
    tempDirs.push(badVersionDir)
    expect(() =>
      packBaselineFromGitRef({
        repoRoot: REPO_ROOT,
        gitRef: baseline.gitRef,
        outDir: badVersionDir,
        expectedPackageVersion: '9.9.9',
      }),
    ).toThrow(/package version mismatch/)

    // Tampering SHA256SUMS fails verifyBaselineManifest.
    const tamperSumsDir = makeTempDir('comp01-tamper-sums')
    tempDirs.push(tamperSumsDir)
    const builtForSums = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: baseline.gitRef,
      outDir: tamperSumsDir,
      expectedPackageVersion: baseline.packageVersion,
      expectedReportSha256: baseline.contractReportSha256,
      expectedExports: baseline.expectedExports,
    })
    writeFileSync(join(tamperSumsDir, 'SHA256SUMS'), `${'0'.repeat(64)}  ${builtForSums.manifest.tarball}\n`, 'utf8')
    expect(() => verifyBaselineManifest(builtForSums.manifestPath, tamperSumsDir)).toThrow(/SHA-256 mismatch/)

    // Tampering tarball fails both verifyBaselineManifest and runUnmodifiedConsumerAgainstTarball.
    const tamperTarDir = makeTempDir('comp01-tamper-tar')
    tempDirs.push(tamperTarDir)
    const builtForTar = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: baseline.gitRef,
      outDir: tamperTarDir,
      expectedPackageVersion: baseline.packageVersion,
      expectedReportSha256: baseline.contractReportSha256,
      expectedExports: baseline.expectedExports,
    })
    appendFileSync(builtForTar.tarballPath, Buffer.from([0x00]))
    expect(() => verifyBaselineManifest(builtForTar.manifestPath, tamperTarDir)).toThrow(/SHA-256 mismatch/)
    expect(() =>
      runUnmodifiedConsumerAgainstTarball({
        consumerDir: builtForTar.consumerDir,
        compiledEntry: builtForTar.compiledEntry,
        expectedConsumerSha256: builtForTar.manifest.compiledConsumerSha256,
        tarballPath: builtForTar.tarballPath,
        expectedTarballSha256: builtForTar.manifest.tarballSha256,
      }),
    ).toThrow(/SHA-256 mismatch/)

    // Tampering pre-compiled consumer fails both verifyBaselineManifest and runUnmodifiedConsumerAgainstTarball.
    const tamperConsumerDir = makeTempDir('comp01-tamper-consumer')
    tempDirs.push(tamperConsumerDir)
    const builtForConsumer = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: baseline.gitRef,
      outDir: tamperConsumerDir,
      expectedPackageVersion: baseline.packageVersion,
      expectedReportSha256: baseline.contractReportSha256,
      expectedExports: baseline.expectedExports,
    })
    appendFileSync(builtForConsumer.compiledEntry, '\n// tampered\n')
    expect(() => verifyBaselineManifest(builtForConsumer.manifestPath, tamperConsumerDir)).toThrow(/SHA-256 mismatch/)
    expect(() =>
      runUnmodifiedConsumerAgainstTarball({
        consumerDir: builtForConsumer.consumerDir,
        compiledEntry: builtForConsumer.compiledEntry,
        expectedConsumerSha256: builtForConsumer.manifest.compiledConsumerSha256,
        tarballPath: builtForConsumer.tarballPath,
        expectedTarballSha256: builtForConsumer.manifest.tarballSha256,
      }),
    ).toThrow(/SHA-256 mismatch/)
  }, 60_000)
})
