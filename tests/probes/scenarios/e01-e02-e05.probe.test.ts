/**
 * Wave-2 live-tier scenario probe drivers E01, E02, and E05 (`tests/probes/scenarios/`, ADR-0008).
 *
 * Uses `checkRingPreflight` over isolated DSH/Codex/Claude homes (never `~/.dsh`, `~/.codex`, or
 * `~/.claude`). Verifies on-disk release-gate eligibility (rejecting fake/scripted modes,
 * scripted model IDs marked `real`, omitted `models`, missing `traceCount`, whitespace-only
 * artifact names, and deleted artifact files) and emits index-validated `NOT_VERIFIED` manifests
 * when live credentials or `@conductable/coordination` are absent.
 */
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkRingPreflight } from '../ring/ring-preflight.js'
import type { ProbeEvidenceManifest } from '../support/evidence.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROBE_COMMAND = 'corepack pnpm@11.28.5 run test:probes tests/probes/scenarios/e01-e02-e05.probe.test.ts'

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function makeManifestFixture(overrides: Partial<ProbeEvidenceManifest> = {}): Partial<ProbeEvidenceManifest> {
  return {
    requirement: 'R03',
    test: 'E02',
    status: 'PASS',
    mode: 'real',
    credentialsPresent: true,
    models: [{ provider: 'dsh', modelId: 'deepseek-flash', kind: 'real' }],
    conductableCommit: '0000000',
    versions: { node: process.version },
    environment: {},
    command: PROBE_COMMAND,
    expected: {},
    actual: {},
    sideEffects: {},
    logFile: 'redacted.log',
    traceFile: 'trace.jsonl',
    traceCount: 1,
    notes: 'fixture',
    recordedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('Wave-2 live-tier scenario drivers E01/E02/E05 and release-gate eligibility (ADR-0008)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('validates positive on-disk manifest and rejects scripted IDs, omitted models, invalid traceCount, and missing artifacts', () => {
    const runDir = makeTempDir('w2-release-gate-fixture')
    tempDirs.push(runDir)
    writeFileSync(join(runDir, 'redacted.log'), '[E02] ok\n', 'utf8')
    writeFileSync(join(runDir, 'trace.jsonl'), '{"step":"ok"}\n', 'utf8')

    // Positive on-disk fixture passes.
    expect(evaluateReleaseGateEligibility(makeManifestFixture(), { manifestDir: runDir }).eligible).toBe(true)

    // Non-real modes fail.
    expect(evaluateReleaseGateEligibility(makeManifestFixture({ mode: 'fake' }), { manifestDir: runDir }).eligible).toBe(false)
    expect(
      evaluateReleaseGateEligibility(
        makeManifestFixture({
          mode: 'scripted',
          credentialsPresent: false,
          models: [{ provider: 'dsh', modelId: 'host-e2e-scripted-1', kind: 'scripted' }],
        }),
        { manifestDir: runDir },
      ).eligible,
    ).toBe(false)

    // Scripted model ID mislabelled with kind='real' fails.
    const scriptedAsReal = evaluateReleaseGateEligibility(
      makeManifestFixture({
        models: [{ provider: 'dsh', modelId: 'host-e2e-scripted-1', kind: 'real' }],
      }),
      { manifestDir: runDir },
    )
    expect(scriptedAsReal.eligible).toBe(false)
    expect(scriptedAsReal.reasons.some(r => r.includes('scripted/fake'))).toBe(true)

    // Omitted models (undefined) fails cleanly without throwing.
    const { models: _omittedModels, ...withoutModels } = makeManifestFixture()
    expect(evaluateReleaseGateEligibility(withoutModels, { manifestDir: runDir }).eligible).toBe(false)

    // Omitted credentialsPresent fails.
    expect(
      evaluateReleaseGateEligibility(makeManifestFixture({ credentialsPresent: null }), { manifestDir: runDir }).eligible,
    ).toBe(false)

    // Deleted / missing traceCount fails (undefined <= 0 must not slip through).
    const { traceCount: _omittedCount, ...withoutCount } = makeManifestFixture()
    expect(evaluateReleaseGateEligibility(withoutCount, { manifestDir: runDir }).eligible).toBe(false)

    // Whitespace-only artifact names fail.
    expect(
      evaluateReleaseGateEligibility(makeManifestFixture({ logFile: '   ', traceFile: '\t' }), { manifestDir: runDir }).eligible,
    ).toBe(false)

    // Deleted on-disk trace artifact fails.
    unlinkSync(join(runDir, 'trace.jsonl'))
    const deletedTrace = evaluateReleaseGateEligibility(makeManifestFixture(), { manifestDir: runDir })
    expect(deletedTrace.eligible).toBe(false)
    expect(deletedTrace.reasons.some(r => r.includes('does not exist'))).toBe(true)
  })

  it('emits index-validated NOT_VERIFIED manifests with credentialsPresent=false under an explicit empty environment', async () => {
    const preflight = await checkRingPreflight({})
    expect(preflight.ready).toBe(false)
    expect(preflight.missingReasons.length).toBeGreaterThan(0)

    const evidenceRoot = makeTempDir('w2-probes-e01-e02-e05')
    tempDirs.push(evidenceRoot)

    const cases: ReadonlyArray<{
      readonly testId: 'E01' | 'E02' | 'E05'
      readonly requirement: 'R01' | 'R03' | 'R08'
      readonly extraMissing: readonly string[]
    }> = [
      { testId: 'E01', requirement: 'R01', extraMissing: [] },
      { testId: 'E02', requirement: 'R03', extraMissing: [] },
      { testId: 'E05', requirement: 'R08', extraMissing: ['@conductable/coordination (tasks, durable decisions)'] },
    ]

    for (const c of cases) {
      const missing = [...preflight.missingReasons, ...c.extraMissing]
      const { written, manifest } = await emitScenarioProbeEvidence({
        requirement: c.requirement,
        testId: c.testId,
        status: 'NOT_VERIFIED',
        credentialsPresent: preflight.ready,
        versions: { ...preflight.versions, node: process.version },
        command: PROBE_COMMAND,
        expected: { testId: c.testId, liveThreeHarnessReady: true },
        actual: {
          preflightReady: preflight.ready,
          agentToolsAvailable: preflight.agentToolsAvailable,
          harnesses: preflight.harnesses.map(h => ({ harness: h.harness, ready: h.ready, cliVersion: h.cliVersion })),
          missing,
        },
        sideEffects: null,
        logs: [`[${c.testId}-probe] preflight ready=${String(preflight.ready)}; missing=${missing.length}`],
        trace: [{ phase: 'preflight', testId: c.testId, ready: preflight.ready, missing }],
        notes: `NOT_VERIFIED: ${missing.join('; ')}`,
        evidenceRoot,
        caseSlug: `${c.testId.toLowerCase()}-preflight`,
      })
      expect(manifest.status).toBe('NOT_VERIFIED')
      expect(manifest.mode).toBe('real')
      expect(manifest.credentialsPresent).toBe(false)
      expect(evaluateReleaseGateEligibility(manifest, { manifestDir: written.dir }).eligible).toBe(false)
    }
  }, 60_000)
})
