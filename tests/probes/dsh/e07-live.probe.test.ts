/**
 * Live `mode=real` E07 cross-host DSH upgrade probe (`0.4.1-alpha.1` -> `0.4.1-alpha.2`) and
 * deterministic fail-closed / negative controls (`tests/probes/dsh/`, R07 / E07, DSH-only).
 *
 * Run via:
 *   CONDUCTABLE_TEST_DSH_HOME="$HOME/.dsh" DSH_APP_UPGRADE="<verified-alpha.2-.app>" \
 *     corepack pnpm@11.28.5 run test:probes tests/probes/dsh/e07-live.probe.test.ts
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApiReport } from '../../../scripts/api-report.mjs'
import { extractTarballToNodeModules, sha256Hex } from '../../../scripts/compat/build-rc-fixture.mjs'
import {
  loadComp01Baseline,
  packCurrentApiV1Tarball,
  resolveFrozenBaselineDir,
  verifyFrozenBaselineArtifacts,
} from '../../../scripts/compat/pack-rc-baseline.mjs'
import { writeProbeEvidence } from '../support/evidence.js'
import { verifyBoot2ManagedSession } from './e07-live-driver-plugin.mjs'
import {
  E07_LIVE_COMMAND,
  runLiveE07,
  runWithE07FailurePersistence,
  verifyStagedApiUpgrade,
  writeAndValidateE07Pass,
} from './e07-live-runner.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('Wave-2 live-tier E07 cross-host DSH upgrade probe (alpha.1 -> alpha.2, mode=real)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('controls: fails closed NOT_VERIFIED without CONDUCTABLE_TEST_DSH_HOME or without DSH_APP_UPGRADE with zero CLI invocations', async () => {
    const workDir = makeTempDir('e07-live-controls')
    tempDirs.push(workDir)
    const evidenceRoot = join(workDir, 'evidence')

    // Executable DSH_CLI marker stub — MUST NOT be invoked by either fail-closed preflight path.
    const markerPath = join(workDir, 'cli-invoked.marker')
    const stubCliPath = join(workDir, 'dsh-stub.sh')
    writeFileSync(
      stubCliPath,
      `#!/bin/sh\necho invoked >> ${JSON.stringify(markerPath)}\necho "0.4.1-alpha.1"\n`,
      'utf8',
    )
    chmodSync(stubCliPath, 0o755)

    // 1. Missing CONDUCTABLE_TEST_DSH_HOME -> NOT_VERIFIED, credentialsPresent=false, 0 CLI launches
    const noCreds = await runLiveE07({
      env: { PATH: process.env['PATH'], DSH_CLI: stubCliPath },
      evidenceRoot,
    })
    expect(noCreds.status).toBe('NOT_VERIFIED')
    expect(noCreds.releaseGateEligible).toBe(false)
    expect(noCreds.manifest.credentialsPresent).toBe(false)
    expect(noCreds.manifest.mode).toBe('real')
    expect(existsSync(noCreds.written.manifestPath)).toBe(true)
    expect(existsSync(markerPath)).toBe(false)

    // 2. Valid test home + existing DSH_APP dir + missing DSH_APP_UPGRADE -> NOT_VERIFIED with
    //    specific DSH_APP_UPGRADE reason and 0 CLI launches (isolated from ambient DSH_APP/DSH_CLI).
    const fakeDshHome = join(workDir, 'fake-dsh-home')
    const fakeBaseApp = join(workDir, 'FakeBase.app')
    mkdirSync(fakeDshHome, { recursive: true })
    mkdirSync(fakeBaseApp, { recursive: true })
    writeFileSync(join(fakeDshHome, '.credentials.yaml'), 'deepseek:\n  token: fake-token-for-preflight\n', 'utf8')
    const noUpgradeApp = await runLiveE07({
      env: {
        PATH: process.env['PATH'],
        CONDUCTABLE_TEST_DSH_HOME: fakeDshHome,
        DSH_APP: fakeBaseApp,
        DSH_APP_UPGRADE: '',
        DSH_CLI: stubCliPath,
      },
      evidenceRoot,
    })
    expect(noUpgradeApp.status).toBe('NOT_VERIFIED')
    expect(noUpgradeApp.releaseGateEligible).toBe(false)
    expect(noUpgradeApp.manifest.mode).toBe('real')
    expect(noUpgradeApp.reasons?.some((r) => r.includes('DSH_APP_UPGRADE'))).toBe(true)
    expect(existsSync(noUpgradeApp.written.manifestPath)).toBe(true)
    expect(existsSync(markerPath)).toBe(false)
  })

  it('control: Boot 2 session verification rejects lost session registry, non-managed ownership, and nativeId mismatch without adopt/restore', async () => {
    const prior = { sessionId: 'sess_e07_1', nativeId: 'native_e07_1' }

    // Lost session.sqlite -> NOT_FOUND
    const lostRegistryClient = {
      query: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: 'session registry lost' } }),
    }
    await expect(verifyBoot2ManagedSession(lostRegistryClient, prior)).rejects.toThrow(
      /Boot 2 session registry missing pre-upgrade session/,
    )

    // Ownership not restored as managed -> rejected without adopt/restore fallback
    const observedOnlyClient = {
      query: async () => ({
        ok: true,
        value: { ref: { id: prior.sessionId, nativeId: prior.nativeId }, ownership: 'observed' },
      }),
    }
    await expect(verifyBoot2ManagedSession(observedOnlyClient, prior)).rejects.toThrow(
      /expected managed without adopt\/restore/,
    )

    // Native ID mismatch -> rejected
    const wrongNativeClient = {
      query: async () => ({
        ok: true,
        value: { ref: { id: prior.sessionId, nativeId: 'native_other' }, ownership: 'managed' },
      }),
    }
    await expect(verifyBoot2ManagedSession(wrongNativeClient, prior)).rejects.toThrow(/nativeId mismatch/)

    // Managed + matching nativeId -> accepted
    const validClient = {
      query: async () => ({
        ok: true,
        value: { ref: { id: prior.sessionId, nativeId: prior.nativeId }, ownership: 'managed' },
      }),
    }
    const obs = await verifyBoot2ManagedSession(validClient, prior)
    expect(obs.ownership).toBe('managed')
    expect(obs.ref.nativeId).toBe(prior.nativeId)
  })

  it('control: verifyStagedApiUpgrade rejects relabeling the baseline tarball to 0.0.1 and accepts genuine candidate upgrade', () => {
    const workDir = makeTempDir('e07-relabel-control')
    tempDirs.push(workDir)

    const baselineDesc = loadComp01Baseline(REPO_ROOT)
    const resolvedFrozenDir = resolveFrozenBaselineDir(REPO_ROOT, baselineDesc, '')
    const verifiedBaseline = verifyFrozenBaselineArtifacts({
      baselineDir: resolvedFrozenDir,
      baseline: baselineDesc,
      repoRoot: REPO_ROOT,
      requireCleanProvenance: true,
    })
    const currentApiTar = packCurrentApiV1Tarball(REPO_ROOT, workDir)

    const beforeProfileDir = join(workDir, 'profile-before')
    const relabeledProfileDir = join(workDir, 'profile-relabeled')
    const upgradedProfileDir = join(workDir, 'profile-upgraded')
    mkdirSync(beforeProfileDir, { recursive: true })
    mkdirSync(relabeledProfileDir, { recursive: true })
    mkdirSync(upgradedProfileDir, { recursive: true })

    const beforeApiDir = extractTarballToNodeModules(
      verifiedBaseline.tarballPath,
      beforeProfileDir,
      '@conductable/api-v1',
    )
    const beforeReportSha256 = sha256Hex(buildApiReport(beforeApiDir))

    // Relabel the exact same baseline tarball as 0.0.1 -> MUST be rejected!
    const relabeledApiDir = extractTarballToNodeModules(
      verifiedBaseline.tarballPath,
      relabeledProfileDir,
      '@conductable/api-v1',
    )
    const relabeledPkgPath = join(relabeledApiDir, 'package.json')
    const relabeledPkg = JSON.parse(readFileSync(relabeledPkgPath, 'utf8')) as Record<string, unknown>
    relabeledPkg['version'] = '0.0.1'
    writeFileSync(relabeledPkgPath, `${JSON.stringify(relabeledPkg, null, 2)}\n`, 'utf8')

    expect(() =>
      verifyStagedApiUpgrade({
        beforeReportSha256,
        stagedAfterApiDir: relabeledApiDir,
        expectedBaselineReportSha256: baselineDesc.contractReportSha256,
        expectedCurrentReportSha256: currentApiTar.contractReportSha256,
      }),
    ).toThrow(/relabeling the baseline is not an upgrade/)

    // Genuine candidate tarball -> accepted with distinct report digests
    const upgradedApiDir = extractTarballToNodeModules(
      currentApiTar.tarballPath,
      upgradedProfileDir,
      '@conductable/api-v1',
    )
    const ok = verifyStagedApiUpgrade({
      beforeReportSha256,
      stagedAfterApiDir: upgradedApiDir,
      expectedBaselineReportSha256: baselineDesc.contractReportSha256,
      expectedCurrentReportSha256: currentApiTar.contractReportSha256,
    })
    expect(ok.beforeReportSha256).toBe(baselineDesc.contractReportSha256)
    expect(ok.afterReportSha256).toBe(currentApiTar.contractReportSha256)
    expect(ok.afterReportSha256).not.toBe(ok.beforeReportSha256)
  })

  it('control: injected Boot 2 failure persists a sanitized E07 FAIL alongside prior PASS, and eligibility rejection leaves no PASS on disk', async () => {
    const workDir = makeTempDir('e07-fail-persist-control')
    tempDirs.push(workDir)
    const evidenceRoot = join(workDir, 'evidence')

    // 1. Seed a prior PASS under evidenceRoot/E07/
    const priorPass = writeProbeEvidence({
      rootDir: evidenceRoot,
      requirement: 'R07',
      testId: 'E07',
      status: 'PASS',
      mode: 'real',
      credentialsPresent: true,
      models: [{ provider: 'dsh', modelId: 'deepseek-flash', kind: 'real' }],
      versions: { node: process.version, dshFrom: '0.4.1-alpha.1', dshTo: '0.4.1-alpha.2' },
      command: E07_LIVE_COMMAND,
      expected: { liveUpgrade: 'PASS' },
      actual: { subCriteria: { liveUpgrade: 'PASS' }, upgradedCleanly: true },
      logs: ['[E07-live] prior pass'],
      trace: [{ event: 'probe/done' }],
      runId: '2027-01-02T00-00-01-000Z-e07-live-dsh',
    })
    expect(existsSync(priorPass.manifestPath)).toBe(true)

    // 2. Subsequent attempt fails at boot2 with a synthetic token canary in both Error and probe/error
    //    trace -> MUST persist sanitized FAIL alongside prior PASS, with ZERO canary leakage across
    //    manifest.json, redacted.log, and trace.jsonl.
    const canary = 'syntheticTokenOnly12345'
    await expect(
      runWithE07FailurePersistence(
        {
          evidenceRoot,
          getFailureState: () => ({
            stage: 'boot2',
            fromHostVersion: '0.4.1-alpha.1',
            toHostVersion: '0.4.1-alpha.2',
            observedModels: [{ provider: 'dsh', modelId: 'deepseek-flash', kind: 'real' }],
            logs: ['[E07-live] boot1 ok'],
            trace: [
              { event: 'e07/boot1' },
              {
                ts: '2027-01-02T09:00:00.000Z',
                event: 'probe/error',
                scenario: 'e07-live-boot2',
                error: `bearer ${canary}`,
              },
            ],
          }),
        },
        async () => {
          throw new Error(`Boot 2 post-upgrade verification failed: bad nonce bearer ${canary}`)
        },
      ),
    ).rejects.toThrow(/bad nonce/)

    const runDirs = readdirSync(join(evidenceRoot, 'E07')).toSorted()
    expect(runDirs.length).toBe(2)
    const failDir = join(evidenceRoot, 'E07', runDirs[runDirs.length - 1]!)
    const failManifestRaw = readFileSync(join(failDir, 'manifest.json'), 'utf8')
    const failLogRaw = readFileSync(join(failDir, 'redacted.log'), 'utf8')
    const failTraceRaw = readFileSync(join(failDir, 'trace.jsonl'), 'utf8')
    expect(failManifestRaw).not.toContain(canary)
    expect(failLogRaw).not.toContain(canary)
    expect(failTraceRaw).not.toContain(canary)

    const latestManifest = JSON.parse(failManifestRaw) as {
      status: string
      test: string
      mode: string
      actual: { failedStage?: string; errorCode?: string }
    }
    expect(latestManifest.test).toBe('E07')
    expect(latestManifest.status).toBe('FAIL')
    expect(latestManifest.mode).toBe('real')
    expect(latestManifest.actual.failedStage).toBe('boot2')
    expect(latestManifest.actual.errorCode).toBe('E07_BOOT2_FAILED')

    // 3. Invalid supplied app bundle (two distinct existing dirs, upgrade missing Contents/Info.plist)
    //    under the same evidenceRoot -> rejects AND persists a sanitized preflight-verify FAIL.
    const fakeDshHome = join(workDir, 'fake-dsh-home')
    const fakeBaseApp = join(workDir, 'FakeBase.app')
    const fakeInvalidUpgradeApp = join(workDir, 'FakeInvalidUpgrade.app')
    mkdirSync(fakeDshHome, { recursive: true })
    mkdirSync(fakeBaseApp, { recursive: true })
    mkdirSync(fakeInvalidUpgradeApp, { recursive: true })
    writeFileSync(join(fakeDshHome, '.credentials.yaml'), 'deepseek:\n  token: fake-token-for-preflight\n', 'utf8')

    await expect(
      runLiveE07({
        env: {
          PATH: process.env['PATH'],
          CONDUCTABLE_TEST_DSH_HOME: fakeDshHome,
          DSH_APP: fakeBaseApp,
          DSH_APP_UPGRADE: fakeInvalidUpgradeApp,
        },
        evidenceRoot,
      }),
    ).rejects.toThrow(/Info\.plist/i)

    const runDirsAfterInvalidBundle = readdirSync(join(evidenceRoot, 'E07')).toSorted()
    expect(runDirsAfterInvalidBundle.length).toBe(3)
    const invalidBundleManifest = JSON.parse(
      readFileSync(
        join(evidenceRoot, 'E07', runDirsAfterInvalidBundle[runDirsAfterInvalidBundle.length - 1]!, 'manifest.json'),
        'utf8',
      ),
    ) as { status: string; actual: { failedStage?: string; errorCode?: string } }
    expect(invalidBundleManifest.status).toBe('FAIL')
    expect(invalidBundleManifest.actual.failedStage).toBe('preflight-verify')
    expect(invalidBundleManifest.actual.errorCode).toBe('E07_PREFLIGHT_ARTIFACT_INVALID')

    // 4. Eligibility rejection removes tentative PASS and persists only FAIL
    const eligRoot = join(workDir, 'evidence-elig')
    await expect(
      runWithE07FailurePersistence(
        {
          evidenceRoot: eligRoot,
          getFailureState: () => ({
            stage: 'emit-and-validate',
            fromHostVersion: '0.4.1-alpha.1',
            toHostVersion: '0.4.1-alpha.2',
          }),
        },
        async () => {
          writeAndValidateE07Pass(
            {
              rootDir: eligRoot,
              requirement: 'R07',
              testId: 'E07',
              status: 'PASS',
              mode: 'real',
              credentialsPresent: true,
              models: [{ provider: 'dsh', modelId: 'deepseek-flash', kind: 'real' }],
              versions: { node: process.version },
              command: E07_LIVE_COMMAND,
              logs: ['[E07-live] tentative pass'],
              trace: [{ event: 'probe/done' }],
            },
            () => ({ eligible: false, reasons: ['injected eligibility rejection'] }),
          )
        },
      ),
    ).rejects.toThrow(/injected eligibility rejection/)

    const eligRuns = readdirSync(join(eligRoot, 'E07')).toSorted()
    expect(eligRuns.length).toBe(1)
    const eligManifest = JSON.parse(
      readFileSync(join(eligRoot, 'E07', eligRuns[0]!, 'manifest.json'), 'utf8'),
    ) as { status: string }
    expect(eligManifest.status).toBe('FAIL')
  })

  it('E07 (mode=real, alpha.1 -> alpha.2): verifies unmodified frozen-RC extension across real DSH upgrade, byte-for-byte patch, org/session persistence, and live DeepSeek turns', async (ctx) => {
    const result = await runLiveE07()
    if (result.status === 'NOT_VERIFIED') {
      ctx.skip(`E07 live mode=real NOT_VERIFIED: ${(result.reasons ?? []).join('; ')}`)
      return
    }
    expect(result.status).toBe('PASS')
    expect(result.releaseGateEligible).toBe(true)
    expect(result.manifest.test).toBe('E07')
    expect(result.manifest.mode).toBe('real')
    expect(result.manifest.credentialsPresent).toBe(true)
    expect((result.manifest.actual as Record<string, unknown>)['upgradedCleanly']).toBe(true)
  }, 240_000)
})
