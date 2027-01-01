/**
 * COMP-01 cross-ref frozen-RC compatibility test (`spec p.36`, ADR-0004).
 *
 * Packs `@conductable/api-v1` and `fixtures/legacy-plugins/rc-consumer` from the pinned git ref
 * in `fixtures/legacy-plugins/comp01-baseline.json` into a content-addressed tarball + SHA-256
 * manifest, verifies tamper detection fails closed, executes the unmodified pre-compiled baseline
 * RC consumer against the current tree's packed `@conductable/api-v1` tarball WITHOUT recompiling,
 * and verifies the unmodified baseline tarball's service keys and contract helpers interoperate
 * with the current tree's runtime.
 *
 * Emits `status: 'NOT_VERIFIED'` while `comp01-baseline.json` has `isRealFrozenRc: false`
 * (stand-in M2 baseline); flips to `PASS` once the coordinator pins the real M2 RC after IC merge.
 */
import { appendFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY } from '../../packages/api-v1/src/access/index.js'
import { MESSAGING_SERVICE_KEY } from '../../packages/api-v1/src/messaging/index.js'
import { ORGANIZATION_SERVICE_KEY } from '../../packages/api-v1/src/organization/index.js'
import { SESSION_SERVICE_KEY } from '../../packages/api-v1/src/session/index.js'
import type { AccessServiceHandle } from '../../packages/session/src/index.js'
import { composeCordisPlugins } from '../e2e/support/compose.js'
import { extractTarballToNodeModules } from '../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packBaselineFromGitRef,
  packCurrentApiV1Tarball,
  runUnmodifiedConsumerAgainstTarball,
  verifyBaselineManifest,
} from '../../scripts/compat/pack-rc-baseline.mjs'
import { emitCompatEvidence } from './compat-evidence.js'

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

describe('COMP-01: pinned git-ref baseline tarball compatibility without recompilation', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('packs baseline from pinned gitRef, rejects tampered artifacts, and runs pre-compiled RC consumer unmodified against current api-v1 and runtime', async () => {
    const baseline = loadComp01Baseline(REPO_ROOT)
    const outDir = makeTempDir('comp01-baseline')
    tempDirs.push(outDir)

    // 1. Reproducibly pack @conductable/api-v1 and pre-compile rc-consumer from the pinned baseline gitRef.
    const built = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: baseline.gitRef,
      outDir,
      baselineId: baseline.baselineId,
      consumerPath: baseline.consumerPath,
      packageName: baseline.packageName,
      expectedReportSha256: baseline.contractReportSha256,
      expectedExports: baseline.expectedExports,
    })
    const verifiedManifest = verifyBaselineManifest(built.manifestPath, outDir)
    expect(verifiedManifest.resolvedCommit).toBe(baseline.gitRef)
    expect(verifiedManifest.contractReportSha256).toBe(baseline.contractReportSha256)
    expect(verifiedManifest.tarball).toContain(verifiedManifest.tarballSha256.slice(0, 12))

    // 2. Run pre-compiled baseline RC consumer against its own unmodified baseline tarball.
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

    // 3. Pack the CURRENT tree's @conductable/api-v1 tarball and run the EXACT SAME pre-compiled
    // baseline consumer against it WITHOUT recompiling (consumer SHA-256 verified unchanged).
    const currentTar = packCurrentApiV1Tarball(REPO_ROOT, outDir)
    expect(currentTar.contractReportSha256).not.toBe(built.manifest.contractReportSha256)

    const upgradedOut = runUnmodifiedConsumerAgainstTarball({
      consumerDir: built.consumerDir,
      compiledEntry: built.compiledEntry,
      expectedConsumerSha256: built.manifest.compiledConsumerSha256,
      tarballPath: currentTar.tarballPath,
      expectedTarballSha256: currentTar.tarballSha256,
      packageName: baseline.packageName,
    }) as ConsumerOutput

    expect(upgradedOut).toEqual(baselineOut)

    // 4. Load the unmodified baseline tarball's entry points alongside the current tree's composed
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

    // 5. Negative controls: tampering the tarball or the pre-compiled consumer fails closed.
    const tamperTarDir = makeTempDir('comp01-tamper-tar')
    tempDirs.push(tamperTarDir)
    const builtForTarTamper = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: baseline.gitRef,
      outDir: tamperTarDir,
      baselineId: baseline.baselineId,
      consumerPath: baseline.consumerPath,
      packageName: baseline.packageName,
      expectedReportSha256: baseline.contractReportSha256,
      expectedExports: baseline.expectedExports,
    })
    appendFileSync(builtForTarTamper.tarballPath, Buffer.from([0x00]))
    expect(() => verifyBaselineManifest(builtForTarTamper.manifestPath, tamperTarDir)).toThrow(/SHA-256 mismatch/)
    expect(() =>
      runUnmodifiedConsumerAgainstTarball({
        consumerDir: builtForTarTamper.consumerDir,
        compiledEntry: builtForTarTamper.compiledEntry,
        expectedConsumerSha256: builtForTarTamper.manifest.compiledConsumerSha256,
        tarballPath: builtForTarTamper.tarballPath,
        expectedTarballSha256: builtForTarTamper.manifest.tarballSha256,
        packageName: baseline.packageName,
      }),
    ).toThrow(/SHA-256 mismatch/)

    const tamperConsumerDir = makeTempDir('comp01-tamper-consumer')
    tempDirs.push(tamperConsumerDir)
    const builtForConsumerTamper = packBaselineFromGitRef({
      repoRoot: REPO_ROOT,
      gitRef: baseline.gitRef,
      outDir: tamperConsumerDir,
      baselineId: baseline.baselineId,
      consumerPath: baseline.consumerPath,
      packageName: baseline.packageName,
      expectedReportSha256: baseline.contractReportSha256,
      expectedExports: baseline.expectedExports,
    })
    appendFileSync(builtForConsumerTamper.compiledEntry, '\n// tampered\n')
    expect(() => verifyBaselineManifest(builtForConsumerTamper.manifestPath, tamperConsumerDir)).toThrow(
      /SHA-256 mismatch/,
    )
    expect(() =>
      runUnmodifiedConsumerAgainstTarball({
        consumerDir: builtForConsumerTamper.consumerDir,
        compiledEntry: builtForConsumerTamper.compiledEntry,
        expectedConsumerSha256: builtForConsumerTamper.manifest.compiledConsumerSha256,
        tarballPath: builtForConsumerTamper.tarballPath,
        expectedTarballSha256: builtForConsumerTamper.manifest.tarballSha256,
        packageName: baseline.packageName,
      }),
    ).toThrow(/SHA-256 mismatch/)

    // 6. Emit honest COMP-01 evidence manifest (NOT_VERIFIED on stand-in baseline; PASS once isRealFrozenRc=true).
    const status = baseline.isRealFrozenRc ? 'PASS' : 'NOT_VERIFIED'
    emitCompatEvidence({
      requirement: 'R07',
      test: 'COMP-01',
      status,
      command: COMP01_CMD,
      expected: {
        baselineId: baseline.baselineId,
        gitRef: baseline.gitRef,
        isRealFrozenRc: baseline.isRealFrozenRc,
        unmodifiedConsumerMatches: true,
        tamperRejected: true,
      },
      actual: {
        baselineApiReportSha256: built.manifest.contractReportSha256,
        currentApiReportSha256: currentTar.contractReportSha256,
        baselineTarball: built.manifest.tarball,
        baselineTarballSha256: built.manifest.tarballSha256,
        compiledConsumerSha256: built.manifest.compiledConsumerSha256,
        unmodifiedConsumerMatches: true,
        tamperRejected: true,
      },
      notes: baseline.isRealFrozenRc
        ? `COMP-01 PASS: pre-compiled RC consumer from ${baseline.baselineId} (${baseline.gitRef.slice(0, 7)}) ran unmodified against current @conductable/api-v1 tarball and runtime.`
        : `COMP-01 harness verified against stand-in baseline ${baseline.baselineId} (${baseline.gitRef.slice(0, 7)}); remains NOT_VERIFIED until the real M2 RC is pinned with isRealFrozenRc=true.`,
    })
  }, 60_000)
})
