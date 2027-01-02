/**
 * Shared evidence writer and `tools/evidence-index` validator for E01/E02/E05 scenario drivers
 * (ADR-0008 §6).
 *
 * Writes redacted `manifest.json`, `redacted.log`, and `trace.jsonl` into a disposable evidence
 * root under `artifacts/tmp/` and validates them through `tools/evidence-index` so deterministic
 * `test:e2e:fake` runs exercise the exact evidence pipeline without polluting `artifacts/evidence/`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { expect } from 'vitest'
import {
  writeProbeEvidence,
  type EvidenceStatus,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../../probes/support/evidence.js'

/** Input descriptor for emitting and index-validating an E01–E07 / MSG-02 fake scenario manifest. */
export interface ScenarioEvidenceInput {
  readonly requirement: 'R01' | 'R02' | 'R03' | 'R04' | 'R05' | 'R06' | 'R07' | 'R08'
  readonly testId: 'E01' | 'E02' | 'E03' | 'E04' | 'E05' | 'E06' | 'E07' | 'MSG-02'
  readonly status: EvidenceStatus
  readonly mode?: 'fake' | 'deterministic'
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

/** Result of writing a scenario manifest and validating it through `tools/evidence-index`. */
export interface ValidatedScenarioEvidence {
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
 * Emits all three evidence artifacts (`manifest.json`, `redacted.log`, `trace.jsonl`) via
 * `writeProbeEvidence` and verifies the manifest passes `tools/evidence-index` validation.
 */
export async function emitAndValidateScenarioEvidence(
  input: ScenarioEvidenceInput,
): Promise<ValidatedScenarioEvidence> {
  if (input.logs.length === 0 || input.trace.length === 0) {
    throw new RangeError('ADR-0008 requires non-empty logs and trace inputs so all three artifacts are emitted.')
  }

  const mode = input.mode ?? 'fake'
  const written = writeProbeEvidence({
    requirement: input.requirement,
    testId: input.testId,
    status: input.status,
    mode,
    command: input.command,
    versions: {
      node: process.version,
      conductable: '0.0.0',
      providers: 'fake-contract-v1',
    },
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
  expect(manifest.mode).toBe(mode)
  expect(manifest.status).toBe(input.status)
  expect(manifest.traceCount).toBe(input.trace.length)

  // Validate against the real tools/evidence-index parser & renderer.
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
