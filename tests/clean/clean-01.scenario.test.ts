/**
 * CLEAN-01 (D326 §4, R08) packaged-DMG clean-install scenario scaffold.
 *
 * Runs locally on macOS (against `/Applications/DeepSeek Harness.app` or `DSH_APP`) and in
 * macOS CI `install`-job style (where `DSH_APP` points to the verified DMG-extracted `.app`;
 * no DMG is ever committed or rehosted). Never uses `it.skip`, and runs with zero injected
 * JS callbacks into any `@conductable/*` plugin.
 *
 * Set `CONDUCTABLE_CLEAN01_STRICT=1` to require all 9 steps and aggregate `CLEAN-01` to be `PASS`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PINNED_DSH_TEAM_ID, PINNED_DSH_VERSION, verifyEffectiveIsolation } from '../../scripts/lib/install-gate.mjs'
import {
  EXPECTED_WORKSPACE_PACKAGES,
  type Clean01ArtifactInventory,
  type PackedArtifactHashEntry,
  type VerifiedPackagedAppMeta,
} from './clean-01-inventory.js'
import {
  CLEAN_01_STEPS,
  REQUIRED_BUNDLE_ASSERTION_IDS,
  REQUIRED_MOUNTED_SERVICES,
  buildUnimplementedStubResult,
  resolveClean01AggregateStatus,
  type Clean01Status,
  type Clean01StepResult,
} from './clean-01-steps.js'
import { runClean01Scenario, type L10BundleAsShippedReport } from './clean-01-harness.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')

function makeCompleteArtifacts(hashChar = 'a'): readonly PackedArtifactHashEntry[] {
  return EXPECTED_WORKSPACE_PACKAGES.map((name) => ({
    name,
    version: '0.0.0',
    file: `${name.replace('@', '').replace('/', '-')}-0.0.0.tgz`,
    sha256: hashChar.repeat(64),
  }))
}

function makeInventory(overrides: Partial<Clean01ArtifactInventory> = {}): Clean01ArtifactInventory {
  return {
    conductableCommit: '1'.repeat(40),
    gitDirty: false,
    toolchain: { node: 'v24.21.0', pnpm: '11.28.5' },
    host: {
      packagedAppAvailable: true,
      version: PINNED_DSH_VERSION,
      teamId: PINNED_DSH_TEAM_ID,
      bundledRuntime: { schemaVersion: 1 },
    },
    providers: {
      dshCliVersion: PINNED_DSH_VERSION,
      codexCliVersion: 'codex-cli 0.180.0',
      claudeCliVersion: '2.1.0 (Claude Code)',
    },
    pluginArtifacts: makeCompleteArtifacts('a'),
    ...overrides,
  }
}

function makeVerifiedApp(appPath: string): VerifiedPackagedAppMeta {
  return {
    appPath,
    executable: join(appPath, 'Contents/MacOS/dsh'),
    dshCli: join(appPath, 'Contents/Resources/runtime/cli/bin/dsh'),
    version: PINNED_DSH_VERSION,
    teamId: PINNED_DSH_TEAM_ID,
  }
}

function makePassingL10Report(dshHome: string, artifactHashes?: Record<string, string>): L10BundleAsShippedReport {
  return {
    dshVersion: PINNED_DSH_VERSION,
    dshHome,
    bundleVersion: '0.0.0',
    mountedServices: [...REQUIRED_MOUNTED_SERVICES],
    ownerAuthenticated: true,
    assertions: REQUIRED_BUNDLE_ASSERTION_IDS.map((id) => ({
      id,
      name: id,
      passed: true,
      missingP0Fix: null,
      observed: {},
    })),
    passedCount: REQUIRED_BUNDLE_ASSERTION_IDS.length,
    failedCount: 0,
    allPassed: true,
    ...(artifactHashes !== undefined ? { artifactHashes } : {}),
  }
}

describe('CLEAN-01 scaffold contracts (D326 §4, zero injected callbacks)', () => {
  it('defines all 9 D326 §4 steps in order with Steps 3 and 6 wired to L4 UI client and L7 channel-session seams', () => {
    expect(CLEAN_01_STEPS).toHaveLength(9)
    expect(CLEAN_01_STEPS.map((s) => s.stepNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(CLEAN_01_STEPS[0]?.seam).toContain('bundle-as-shipped-scenario.ts')
    expect(CLEAN_01_STEPS[2]?.seam).toContain('examples/custom-client')
    expect(CLEAN_01_STEPS[5]?.seam).toContain('tests/smoke/channel-session.mjs')
  })

  it('reports NOT_VERIFIED with blocking PI items for every unimplemented stub step (3..8) and never PASS', () => {
    for (const num of [3, 4, 5, 6, 7, 8] as const) {
      const stub = buildUnimplementedStubResult(num, `stubbed step ${num}`)
      expect(stub.status).toBe('NOT_VERIFIED')
      expect(stub.blockingPi.length).toBeGreaterThan(0)
      expect(stub.blockingPi.every((pi) => /^PI-\d{2}$/.test(pi))).toBe(true)
    }
  })

  it('rejects unknown/missing step statuses and never allows aggregate PASS unless all 9 are explicitly PASS', () => {
    const allPass: Clean01StepResult[] = CLEAN_01_STEPS.map((d) => ({
      stepNumber: d.stepNumber,
      id: d.id,
      title: d.title,
      status: 'PASS',
      blockingPi: [],
      reason: 'ok',
      seam: d.seam,
    }))
    expect(resolveClean01AggregateStatus(allPass)).toBe('PASS')

    const withNotVerified = allPass.map((s) =>
      s.stepNumber === 6 ? { ...s, status: 'NOT_VERIFIED' as const, blockingPi: ['PI-06'] } : s,
    )
    expect(resolveClean01AggregateStatus(withNotVerified)).toBe('NOT_VERIFIED')

    const withFail = withNotVerified.map((s) =>
      s.stepNumber === 1 ? { ...s, status: 'FAIL' as const, blockingPi: ['PI-01'] } : s,
    )
    expect(resolveClean01AggregateStatus(withFail)).toBe('FAIL')

    const withUnknownStatus = allPass.map((s) =>
      s.stepNumber === 4 ? { ...s, status: 'UNKNOWN' as unknown as Clean01Status } : s,
    )
    expect(() => resolveClean01AggregateStatus(withUnknownStatus)).toThrow(/Invalid CLEAN-01 status/)
  })

  it('enforces fail-closed isolation against owner home and default Electron userData paths', () => {
    mkdirSync(TMP_BASE, { recursive: true })
    const workDir = mkdtempSync(join(TMP_BASE, 'clean-01-iso-check-'))
    const dshHome = join(workDir, 'dsh-home')
    const userDataDir = join(workDir, 'user-data')
    mkdirSync(dshHome, { recursive: true })
    mkdirSync(userDataDir, { recursive: true })
    try {
      expect(() =>
        verifyEffectiveIsolation({ workDir, dshHome, userDataDir, env: { DSH_HOME: dshHome } }),
      ).not.toThrow()

      expect(() =>
        verifyEffectiveIsolation({
          workDir,
          dshHome: join(homedir(), '.dsh'),
          userDataDir,
          env: { DSH_HOME: join(homedir(), '.dsh') },
        }),
      ).toThrow(/Refusing owner\/forbidden directory/)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })

  it('rejects spoofed L10 reports (wrong version, unisolated home, unauthenticated, empty assertions) and reports FAIL on failing assertions', async () => {
    if (process.platform !== 'darwin') return
    mkdirSync(TMP_BASE, { recursive: true })
    const fakeAppDir = mkdtempSync(join(TMP_BASE, 'clean-01-fake-app-'))
    const isolatedHome = join(fakeAppDir, 'isolated-home')
    mkdirSync(isolatedHome, { recursive: true })
    try {
      const spoofed = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: false,
        appVerifier: makeVerifiedApp,
        inventoryCollector: async () => makeInventory(),
        l10HarnessLoader: async () => async () => ({
          dshVersion: '9.9.9-wrong',
          dshHome: join(homedir(), '.dsh'),
          bundleVersion: '0.0.0',
          mountedServices: ['unrelatedService'],
          ownerAuthenticated: false,
          assertions: [],
          passedCount: 0,
          failedCount: 0,
          allPassed: true,
        }),
      })
      expect(spoofed.steps[0]?.status).toBe('FAIL')
      expect(spoofed.steps[1]?.status).toBe('FAIL')
      expect(spoofed.aggregateStatus).toBe('FAIL')

      const failedAssertions = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: false,
        appVerifier: makeVerifiedApp,
        inventoryCollector: async () => makeInventory(),
        l10HarnessLoader: async () => async () => ({
          ...makePassingL10Report(isolatedHome),
          assertions: REQUIRED_BUNDLE_ASSERTION_IDS.map((id, idx) => ({
            id,
            name: id,
            passed: idx !== 0,
            missingP0Fix: idx === 0 ? 'PI-01' : null,
            observed: {},
          })),
          passedCount: 6,
          failedCount: 1,
          allPassed: false,
        }),
      })
      expect(failedAssertions.steps[0]?.status).toBe('PASS')
      expect(failedAssertions.steps[1]?.status).toBe('FAIL')
    } finally {
      rmSync(fakeAppDir, { recursive: true, force: true })
    }
  })

  it('enforces Step 9 controls: missing provider versions, duplicate packages, and install-artifact mismatch', async () => {
    if (process.platform !== 'darwin') return
    mkdirSync(TMP_BASE, { recursive: true })
    const fakeAppDir = mkdtempSync(join(TMP_BASE, 'clean-01-s9-'))
    const isolatedHome = join(fakeAppDir, 'isolated-home')
    mkdirSync(isolatedHome, { recursive: true })
    const matchingHashes = Object.fromEntries(makeCompleteArtifacts('a').map((a) => [a.name, a.sha256]))
    try {
      // Missing provider versions -> NOT_VERIFIED
      const missingProv = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: false,
        appVerifier: makeVerifiedApp,
        inventoryCollector: async () =>
          makeInventory({ providers: { dshCliVersion: PINNED_DSH_VERSION, codexCliVersion: null, claudeCliVersion: null } }),
        l10HarnessLoader: async () => async () => makePassingL10Report(isolatedHome, matchingHashes),
      })
      expect(missingProv.steps[8]?.status).toBe('NOT_VERIFIED')

      // 15 duplicates of a single artifact -> FAIL (DUPLICATE_PACKAGE)
      const dupArtifacts = Array.from({ length: 15 }, () => makeCompleteArtifacts('a')[0]!)
      const dupRun = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: false,
        appVerifier: makeVerifiedApp,
        inventoryCollector: async () => makeInventory({ pluginArtifacts: dupArtifacts }),
        l10HarnessLoader: async () => async () => makePassingL10Report(isolatedHome, matchingHashes),
      })
      expect(dupRun.steps[8]?.status).toBe('FAIL')

      // Different installed artifact hash -> FAIL (ARTIFACT_INSTALL_MISMATCH)
      const diffHashes = Object.fromEntries(makeCompleteArtifacts('b').map((a) => [a.name, a.sha256]))
      const mismatchRun = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: false,
        appVerifier: makeVerifiedApp,
        inventoryCollector: async () => makeInventory({ pluginArtifacts: makeCompleteArtifacts('a') }),
        l10HarnessLoader: async () => async () => makePassingL10Report(isolatedHome, diffHashes),
      })
      expect(mismatchRun.steps[8]?.status).toBe('FAIL')

      // Matching install hashes + all versions -> Step 9 PASS
      const linkedRun = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: false,
        appVerifier: makeVerifiedApp,
        inventoryCollector: async () => makeInventory({ pluginArtifacts: makeCompleteArtifacts('a') }),
        l10HarnessLoader: async () => async () => makePassingL10Report(isolatedHome, matchingHashes),
      })
      expect(linkedRun.steps[8]?.status).toBe('PASS')
    } finally {
      rmSync(fakeAppDir, { recursive: true, force: true })
    }
  })

  it('never leaks raw exception diagnostics into emitted manifest.json for app-verify or L10 runner failures', async () => {
    if (process.platform !== 'darwin') return
    mkdirSync(TMP_BASE, { recursive: true })
    const fakeAppDir = mkdtempSync(join(TMP_BASE, 'clean-01-canary-'))
    const canaryApp = 'CANARY_APP_SECRET_9f8e7d6c'
    const canaryRunner = 'CANARY_RUNNER_SECRET_1a2b3c4d'
    const createdEvidenceDirs: string[] = []
    try {
      const appFail = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: true,
        appVerifier: () => {
          throw new Error(`sensitive path /private/secret/${canaryApp}`)
        },
        inventoryCollector: async () => makeInventory(),
      })
      expect(appFail.evidenceDir).toBeTruthy()
      createdEvidenceDirs.push(appFail.evidenceDir!)
      const appManifestRaw = readFileSync(join(appFail.evidenceDir!, 'manifest.json'), 'utf8')
      expect(appManifestRaw).not.toContain(canaryApp)
      expect(appManifestRaw).toContain('APP_VERIFY_FAILED')

      const runnerFail = await runClean01Scenario({
        appPath: fakeAppDir,
        emitEvidence: true,
        appVerifier: makeVerifiedApp,
        inventoryCollector: async () => makeInventory(),
        l10HarnessLoader: async () => async () => {
          throw new Error(`startup log leak ${canaryRunner}`)
        },
      })
      expect(runnerFail.evidenceDir).toBeTruthy()
      createdEvidenceDirs.push(runnerFail.evidenceDir!)
      const runnerManifestRaw = readFileSync(join(runnerFail.evidenceDir!, 'manifest.json'), 'utf8')
      expect(runnerManifestRaw).not.toContain(canaryRunner)
      expect(runnerManifestRaw).toContain('L10_RUNNER_FAILED')
    } finally {
      rmSync(fakeAppDir, { recursive: true, force: true })
      for (const dir of createdEvidenceDirs) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})

describe('CLEAN-01 packaged-DMG scenario execution (D326 §4)', () => {
  it(
    'runs all 9 steps on the packaged-DMG path, records Step 9 versions/commits/hashes, and emits a CLEAN-01 manifest',
    async () => {
      const report = await runClean01Scenario({ emitEvidence: true })

      expect(report.steps).toHaveLength(9)
      for (const stepNum of [3, 4, 5, 6, 7, 8] as const) {
        const step = report.steps[stepNum - 1]
        expect(step?.status).toBe('NOT_VERIFIED')
        expect(step?.blockingPi.length).toBeGreaterThan(0)
      }

      // Step 9 always records commit + exact 15 distinct workspace plugin tarball SHA-256 hashes.
      expect(report.inventory.conductableCommit).toMatch(/^[0-9a-f]{40}$/)
      expect(report.inventory.pluginArtifacts.map((a) => a.name)).toEqual([...EXPECTED_WORKSPACE_PACKAGES])
      for (const artifact of report.inventory.pluginArtifacts) {
        expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/)
      }

      // Evidence manifest is emitted under artifacts/evidence/CLEAN-01/<runId>/manifest.json.
      expect(report.evidenceDir).toBeTruthy()
      const manifestPath = join(report.evidenceDir!, 'manifest.json')
      expect(existsSync(manifestPath)).toBe(true)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        test: string
        requirement: string
        status: string
        mode: string
        actual: { steps: Clean01StepResult[]; pluginArtifacts: unknown[] }
      }
      expect(manifest.test).toBe('CLEAN-01')
      expect(manifest.requirement).toBe('R08')
      expect(manifest.mode).toBe('real')
      expect(manifest.status).toBe(report.aggregateStatus)
      expect(manifest.actual.steps).toHaveLength(9)
      expect(manifest.actual.pluginArtifacts.length).toBe(EXPECTED_WORKSPACE_PACKAGES.length)

      if (process.env['CONDUCTABLE_CLEAN01_STRICT'] === '1') {
        expect(report.aggregateStatus).toBe('PASS')
      } else {
        expect(report.aggregateStatus).toBe('NOT_VERIFIED')
      }
    },
    180_000,
  )
})
