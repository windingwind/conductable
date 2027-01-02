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
import { verifyEffectiveIsolation } from '../../scripts/lib/install-gate.mjs'
import {
  CLEAN_01_STEPS,
  buildUnimplementedStubResult,
  resolveClean01AggregateStatus,
  type Clean01StepResult,
} from './clean-01-steps.js'
import { runClean01Scenario } from './clean-01-harness.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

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

  it('never allows aggregate CLEAN-01 status to PASS while any step is NOT_VERIFIED or FAIL', () => {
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
  })

  it('enforces fail-closed isolation against owner home and default Electron userData paths', () => {
    const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
    mkdirSync(tmpBase, { recursive: true })
    const workDir = mkdtempSync(join(tmpBase, 'clean-01-iso-check-'))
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

      // Step 9 always records commit + all 15 workspace plugin tarball SHA-256 hashes.
      expect(report.inventory.conductableCommit).toMatch(/^[0-9a-f]{40}$/)
      expect(report.inventory.pluginArtifacts.length).toBeGreaterThanOrEqual(15)
      for (const artifact of report.inventory.pluginArtifacts) {
        expect(artifact.name).toMatch(/^@conductable\//)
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
      expect(manifest.actual.pluginArtifacts.length).toBe(report.inventory.pluginArtifacts.length)

      if (process.env['CONDUCTABLE_CLEAN01_STRICT'] === '1') {
        expect(report.aggregateStatus).toBe('PASS')
      } else {
        // Unimplemented steps keep aggregate CLEAN-01 honestly at NOT_VERIFIED (never FAIL or fake PASS).
        expect(report.aggregateStatus).toBe('NOT_VERIFIED')
      }
    },
    180_000,
  )
})
