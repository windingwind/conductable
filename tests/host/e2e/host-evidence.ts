/**
 * Shared evidence writer and `tools/evidence-index` validator for real-DSH-host `E01`/`E02`/`E05`/`E06`/`E07`
 * scripted scenario drivers (`tests/host/e2e/`, ADR-0008 §6).
 *
 * Emits `mode: 'scripted'` manifests with explicitly labelled scripted `ModelIdentity` entries,
 * non-empty `logs` and `trace`, and validates them through `tools/evidence-index` in a disposable
 * `artifacts/tmp/` evidence root.
 */
import { existsSync, readFileSync } from 'node:fs'
import { expect } from 'vitest'
import { getDshVersion } from '../../integration/support/index.js'
import {
  writeProbeEvidence,
  type EvidenceStatus,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../../probes/support/evidence.js'

/** Input descriptor for emitting and index-validating a real-DSH-host scripted scenario manifest. */
export interface HostScenarioEvidenceInput {
  readonly requirement: 'R01' | 'R03' | 'R07' | 'R08'
  readonly testId: 'E01' | 'E02' | 'E05' | 'E06' | 'E07'
  readonly status: EvidenceStatus
  readonly command: string
  readonly expected: Record<string, unknown>
  readonly actual: Record<string, unknown>
  readonly sideEffects: Record<string, unknown>
  readonly logs: readonly string[]
  readonly trace: readonly Record<string, unknown>[]
  readonly notes: string
  readonly evidenceRoot: string
  readonly caseSlug: string
}

/** Result of emitting and validating a real-host scripted evidence manifest. */
export interface ValidatedHostScenarioEvidence {
  readonly written: WrittenProbeEvidence
  readonly manifest: ProbeEvidenceManifest
  readonly indexMarkdown: string
}

interface EvidenceIndexModule {
  generateEvidenceIndex(options: {
    readonly evidenceDir: string
    readonly checkOnly?: boolean
  }): {
    readonly markdown: string
    readonly entries: ReadonlyArray<Record<string, string>>
    readonly changed: boolean
  }
}

/**
 * Writes `manifest.json`, `redacted.log`, and `trace.jsonl` with `mode: 'scripted'` and
 * verifies the output passes `tools/evidence-index` validation.
 */
export async function emitAndValidateHostScenarioEvidence(
  input: HostScenarioEvidenceInput,
): Promise<ValidatedHostScenarioEvidence> {
  if (input.logs.length === 0 || input.trace.length === 0) {
    throw new RangeError('ADR-0008 requires non-empty logs and trace inputs so all three artifacts are emitted.')
  }

  const expectedDsh = process.env['DSH_EXPECTED_VERSION'] ?? '0.4.1-alpha.1'
  const observedDsh = getDshVersion()
  if (input.status === 'PASS' && observedDsh !== expectedDsh) {
    throw new Error(`Observed DSH version "${observedDsh}" does not match pinned DSH_EXPECTED_VERSION "${expectedDsh}"`)
  }

  const written = writeProbeEvidence({
    requirement: input.requirement,
    testId: input.testId,
    status: input.status,
    mode: 'scripted',
    command: input.command,
    versions: {
      node: process.version,
      dsh: observedDsh,
      conductable: '0.0.0',
    },
    models: [
      {
        provider: 'dsh',
        modelId: 'host-e2e-scripted-1',
        kind: 'scripted',
      },
    ],
    expected: input.expected,
    actual: input.actual,
    sideEffects: input.sideEffects,
    logs: input.logs,
    trace: input.trace,
    notes: input.notes,
    rootDir: input.evidenceRoot,
    caseSlug: input.caseSlug,
  })

  expect(existsSync(written.manifestPath)).toBe(true)
  expect(written.logPath).not.toBeNull()
  expect(written.tracePath).not.toBeNull()
  if (written.logPath) expect(existsSync(written.logPath)).toBe(true)
  if (written.tracePath) expect(existsSync(written.tracePath)).toBe(true)

  const manifest = JSON.parse(readFileSync(written.manifestPath, 'utf8')) as ProbeEvidenceManifest
  expect(manifest.test).toBe(input.testId)
  expect(manifest.mode).toBe('scripted')
  expect(manifest.status).toBe(input.status)
  expect(manifest.models).toEqual([{ provider: 'dsh', modelId: 'host-e2e-scripted-1', kind: 'scripted' }])
  expect(manifest.traceCount).toBe(input.trace.length)

  const indexMod = (await import('../../../tools/evidence-index/index.mjs')) as unknown as EvidenceIndexModule
  const generated = indexMod.generateEvidenceIndex({
    evidenceDir: input.evidenceRoot,
    checkOnly: true,
  })
  expect(generated.entries).toHaveLength(1)
  expect(generated.entries[0]?.['testId']).toBe(input.testId)
  expect(generated.entries[0]?.['status']).toBe(input.status)
  expect(generated.markdown).toContain(`| ${input.testId} |`)

  return { written, manifest, indexMarkdown: generated.markdown }
}
