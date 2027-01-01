/**
 * Wave-2 live-tier scenario probe drivers E01, E02, and E05 (`tests/probes/scenarios/`, ADR-0008).
 *
 * Uses `checkRingPreflight` over isolated DSH/Codex/Claude homes (never `~/.dsh`, `~/.codex`, or
 * `~/.claude`). When any isolated credential is absent or a Wave-2 prerequisite is pending, emits
 * honest `status: 'NOT_VERIFIED'` (`mode: 'real'`, `credentialsPresent: false`) manifests with
 * `redacted.log` and `trace.jsonl`, validates them through `tools/evidence-index`, and verifies
 * `evaluateReleaseGateEligibility` rejects non-real or credential-less manifests.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkRingPreflight } from '../ring/ring-preflight.js'
import type { ProbeEvidenceManifest } from '../support/evidence.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROBE_COMMAND = 'corepack pnpm@11.28.5 run test:probes tests/probes/scenarios/e01-e02-e05.probe.test.ts'

function makeTempEvidenceRoot(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function makeManifestFixture(overrides: Partial<ProbeEvidenceManifest>): ProbeEvidenceManifest {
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

  it('rejects non-real, credential-less, scripted-model, and artifact-incomplete manifests at release gate', () => {
    expect(evaluateReleaseGateEligibility(makeManifestFixture({})).eligible).toBe(true)

    const fakePass = evaluateReleaseGateEligibility(makeManifestFixture({ mode: 'fake' }))
    expect(fakePass.eligible).toBe(false)

    const scriptedPass = evaluateReleaseGateEligibility(
      makeManifestFixture({
        mode: 'scripted',
        credentialsPresent: false,
        models: [{ provider: 'dsh', modelId: 'host-e2e-scripted-1', kind: 'scripted' }],
      }),
    )
    expect(scriptedPass.eligible).toBe(false)

    const omittedCreds = evaluateReleaseGateEligibility(
      makeManifestFixture({ credentialsPresent: null, models: [] }),
    )
    expect(omittedCreds.eligible).toBe(false)
    expect(omittedCreds.reasons.length).toBeGreaterThanOrEqual(2)

    const missingArtifacts = evaluateReleaseGateEligibility(
      makeManifestFixture({ logFile: null, traceFile: null, traceCount: 0 }),
    )
    expect(missingArtifacts.eligible).toBe(false)
  })

  it('emits index-validated NOT_VERIFIED manifests for E01, E02, and E05 when live three-harness prerequisites are absent', async () => {
    const preflight = await checkRingPreflight()
    const evidenceRoot = makeTempEvidenceRoot('w2-probes-e01-e02-e05')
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
      const { manifest } = await emitScenarioProbeEvidence({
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
        notes:
          missing.length > 0
            ? `NOT_VERIFIED: ${missing.join('; ')}`
            : `NOT_VERIFIED: live ${c.testId} orchestrator execution gated on explicit live run.`,
        evidenceRoot,
        caseSlug: `${c.testId.toLowerCase()}-preflight`,
      })
      expect(manifest.status).toBe('NOT_VERIFIED')
      expect(manifest.mode).toBe('real')
      expect(evaluateReleaseGateEligibility(manifest).eligible).toBe(false)
    }
  }, 60_000)
})
