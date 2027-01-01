/**
 * Wave-2 live-tier scenario probe drivers E01, E02, and E05 (`tests/probes/scenarios/`, ADR-0008).
 *
 * Uses `checkRingPreflight` over designated isolated DSH/Codex/Claude homes (never `~/.dsh`,
 * `~/.codex`, or `~/.claude`). Verifies on-disk release-gate eligibility (requiring `manifestDir`,
 * rejecting fake/scripted modes, scripted model IDs marked `real`, omitted `models`, missing
 * `traceCount`, whitespace artifact names, symlinks, directories, and deleted artifact files)
 * and emits index-validated `NOT_VERIFIED` manifests for empty-env, ambient-isolated, and
 * ready-injected preflight paths.
 */
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkRingPreflight, type RingPreflightReport } from '../ring/ring-preflight.js'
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

async function emitPreflightManifests(preflight: RingPreflightReport, evidenceRoot: string) {
  const cases: ReadonlyArray<{
    readonly testId: 'E01' | 'E02' | 'E05'
    readonly requirement: 'R01' | 'R03' | 'R08'
    readonly extraOutstanding: readonly string[]
  }> = [
    { testId: 'E01', requirement: 'R01', extraOutstanding: ['live three-harness E01 execution not yet run'] },
    { testId: 'E02', requirement: 'R03', extraOutstanding: ['live three-harness E02 execution not yet run'] },
    {
      testId: 'E05',
      requirement: 'R08',
      extraOutstanding: ['@conductable/coordination (tasks, durable decisions)', 'live E05 restart execution not yet run'],
    },
  ]

  const out: Array<{ readonly testId: 'E01' | 'E02' | 'E05'; readonly manifest: ProbeEvidenceManifest; readonly dir: string }> = []
  for (const c of cases) {
    const outstanding = [...preflight.missingReasons, ...c.extraOutstanding]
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
        outstanding,
      },
      sideEffects: null,
      logs: [`[${c.testId}-probe] preflight ready=${String(preflight.ready)}; outstanding=${outstanding.length}`],
      trace: [{ phase: 'preflight', testId: c.testId, ready: preflight.ready, outstanding }],
      notes: `NOT_VERIFIED: ${outstanding.join('; ')}`,
      evidenceRoot,
      caseSlug: `${c.testId.toLowerCase()}-preflight`,
    })
    out.push({ testId: c.testId, manifest, dir: written.dir })
  }
  return out
}

describe('Wave-2 live-tier scenario drivers E01/E02/E05 and release-gate eligibility (ADR-0008)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('requires manifestDir, validates canonical regular artifacts, and rejects scripted IDs, symlinks, dirs, and missing fields', () => {
    const runDir = makeTempDir('w2-release-gate-fixture')
    const otherRunDir = makeTempDir('w2-release-gate-other')
    tempDirs.push(runDir, otherRunDir)
    writeFileSync(join(runDir, 'redacted.log'), '[E02] ok\n', 'utf8')
    writeFileSync(join(runDir, 'trace.jsonl'), '{"step":"ok"}\n', 'utf8')
    writeFileSync(join(otherRunDir, 'foreign-trace.jsonl'), '{"step":"foreign"}\n', 'utf8')

    // Positive on-disk fixture passes.
    expect(evaluateReleaseGateEligibility(makeManifestFixture(), { manifestDir: runDir }).eligible).toBe(true)

    // Omitting manifestDir MUST fail closed (disk validation is never optional).
    expect(evaluateReleaseGateEligibility(makeManifestFixture()).eligible).toBe(false)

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

    // Omitted models / credentialsPresent / traceCount fail cleanly without throwing.
    const { models: _m, ...withoutModels } = makeManifestFixture()
    expect(evaluateReleaseGateEligibility(withoutModels, { manifestDir: runDir }).eligible).toBe(false)
    expect(
      evaluateReleaseGateEligibility(makeManifestFixture({ credentialsPresent: null }), { manifestDir: runDir }).eligible,
    ).toBe(false)
    const { traceCount: _c, ...withoutCount } = makeManifestFixture()
    expect(evaluateReleaseGateEligibility(withoutCount, { manifestDir: runDir }).eligible).toBe(false)

    // Whitespace-only artifact names fail.
    expect(
      evaluateReleaseGateEligibility(makeManifestFixture({ logFile: '   ', traceFile: '\t' }), { manifestDir: runDir }).eligible,
    ).toBe(false)

    // Directory as traceFile fails cleanly without throwing EISDIR.
    mkdirSync(join(runDir, 'trace-dir'))
    const dirAsTrace = evaluateReleaseGateEligibility(
      makeManifestFixture({ traceFile: 'trace-dir' }),
      { manifestDir: runDir },
    )
    expect(dirAsTrace.eligible).toBe(false)
    expect(dirAsTrace.reasons.some(r => r.includes('not a regular file'))).toBe(true)

    // Symlinked trace.jsonl pointing to another run's file fails.
    unlinkSync(join(runDir, 'trace.jsonl'))
    symlinkSync(join(otherRunDir, 'foreign-trace.jsonl'), join(runDir, 'trace.jsonl'))
    const symlinkTrace = evaluateReleaseGateEligibility(makeManifestFixture(), { manifestDir: runDir })
    expect(symlinkTrace.eligible).toBe(false)
    expect(symlinkTrace.reasons.some(r => r.includes('symbolic link'))).toBe(true)

    // Deleted trace.jsonl fails.
    unlinkSync(join(runDir, 'trace.jsonl'))
    expect(evaluateReleaseGateEligibility(makeManifestFixture(), { manifestDir: runDir }).eligible).toBe(false)
  })

  it('records NOT_VERIFIED with credentialsPresent=false under an explicit empty environment', async () => {
    const preflight = await checkRingPreflight({})
    expect(preflight.ready).toBe(false)
    expect(preflight.missingReasons.length).toBeGreaterThan(0)

    const evidenceRoot = makeTempDir('w2-probes-empty-env')
    tempDirs.push(evidenceRoot)
    const results = await emitPreflightManifests(preflight, evidenceRoot)
    expect(results).toHaveLength(3)
    for (const r of results) {
      expect(r.manifest.status).toBe('NOT_VERIFIED')
      expect(r.manifest.credentialsPresent).toBe(false)
      expect(evaluateReleaseGateEligibility(r.manifest, { manifestDir: r.dir }).eligible).toBe(false)
    }
  }, 60_000)

  it('runs preflight over designated isolated env and preserves NOT_VERIFIED with outstanding reasons when injected ready', async () => {
    // Live preflight over the designated isolated env vars (never guessing ~/.dsh, ~/.codex, ~/.claude).
    const ambientPreflight = await checkRingPreflight()
    const ambientRoot = makeTempDir('w2-probes-ambient')
    tempDirs.push(ambientRoot)
    const ambientResults = await emitPreflightManifests(ambientPreflight, ambientRoot)
    expect(ambientResults).toHaveLength(3)
    for (const r of ambientResults) {
      expect(r.manifest.status).toBe('NOT_VERIFIED')
      expect(r.manifest.credentialsPresent).toBe(ambientPreflight.ready)
    }

    // Injected ready preflight: credentialsPresent=true, but still NOT_VERIFIED with concrete outstanding reasons.
    const readyPreflight: RingPreflightReport = {
      ready: true,
      dshClaudeReady: true,
      agentToolsAvailable: true,
      harnesses: [
        { harness: 'dsh', ready: true, homeDir: 'isolated/dsh', cliVersion: '0.4.1-alpha.1', reason: null },
        { harness: 'codex', ready: true, homeDir: 'isolated/codex', cliVersion: '0.180.0', reason: null },
        { harness: 'claude', ready: true, homeDir: 'isolated/claude', cliVersion: '2.1.358', reason: null },
      ],
      missingReasons: [],
      versions: { dsh: '0.4.1-alpha.1', codex: '0.180.0', claude: '2.1.358' },
    }
    const readyRoot = makeTempDir('w2-probes-ready-injected')
    tempDirs.push(readyRoot)
    const readyResults = await emitPreflightManifests(readyPreflight, readyRoot)
    for (const r of readyResults) {
      expect(r.manifest.status).toBe('NOT_VERIFIED')
      expect(r.manifest.credentialsPresent).toBe(true)
      expect(r.manifest.notes).toContain('not yet run')
      if (r.testId === 'E05') expect(r.manifest.notes).toContain('@conductable/coordination')
      expect(evaluateReleaseGateEligibility(r.manifest, { manifestDir: r.dir }).eligible).toBe(false)
    }
  }, 60_000)
})
