/**
 * Release-gate eligibility checker and evidence helper for live `E01`/`E02`/`E05` probes
 * (`tests/probes/scenarios/`, ADR-0008 §6).
 *
 * Separates writer/index checks from release-gate eligibility: a release consumer MUST verify
 * `mode === 'real'`, affirmative `credentialsPresent === true`, non-empty real `models`
 * (rejecting scripted/fake model IDs), positive integer `traceCount`, non-blank `logFile` and
 * `traceFile`, and on-disk artifact presence before accepting `PASS`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { expect } from 'vitest'
import {
  writeProbeEvidence,
  type EvidenceStatus,
  type ModelIdentity,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../support/evidence.js'

const SCRIPTED_MODEL_RE = /(?:^|[^a-z0-9])(probe-1|scripted|fake|mock|stub|synthetic)(?:$|[^a-z0-9])/i

/** Result of checking whether a scenario evidence manifest qualifies as an R1 release-gate PASS. */
export interface ReleaseGateEligibility {
  readonly eligible: boolean
  readonly reasons: readonly string[]
}

/** Options for `evaluateReleaseGateEligibility`. */
export interface ReleaseGateCheckOptions {
  /** Run directory containing `manifest.json`; when supplied, `logFile` and `traceFile` are verified on disk. */
  readonly manifestDir?: string
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function resolveInsideDir(baseDir: string, relFile: string): string | null {
  if (isAbsolute(relFile)) return null
  const resolvedBase = resolve(baseDir)
  const resolvedTarget = resolve(resolvedBase, relFile)
  const rel = relative(resolvedBase, resolvedTarget)
  if (rel.startsWith('..') || isAbsolute(rel) || rel.length === 0) return null
  return resolvedTarget
}

/**
 * Evaluates ADR-0008 §6 release-gate eligibility directly on a parsed manifest object.
 * Never throws on omitted/malformed fields; fails closed on non-real modes, omitted/false
 * credentials, scripted/missing models, invalid trace counts, or missing on-disk artifacts.
 */
export function evaluateReleaseGateEligibility(
  manifest: Partial<ProbeEvidenceManifest>,
  options?: ReleaseGateCheckOptions,
): ReleaseGateEligibility {
  const reasons: string[] = []
  if (manifest.status !== 'PASS') {
    reasons.push(`status is "${String(manifest.status)}", expected "PASS"`)
  }
  if (manifest.mode !== 'real') {
    reasons.push(`mode is "${String(manifest.mode)}", release gate requires "real"`)
  }
  if (manifest.credentialsPresent !== true) {
    reasons.push('credentialsPresent must be explicitly true for release-gate PASS')
  }

  const rawModels = manifest.models
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    reasons.push('models must be a non-empty array for release-gate PASS')
  } else {
    for (const entry of rawModels) {
      if (!entry || typeof entry !== 'object') {
        reasons.push('models contains a non-object entry')
        continue
      }
      const m = entry as Partial<ModelIdentity>
      if (m.kind !== 'real' || !isNonBlankString(m.provider) || !isNonBlankString(m.modelId)) {
        reasons.push(`model ${String(m.provider)}/${String(m.modelId)} is not a valid real model (kind="${String(m.kind)}")`)
        continue
      }
      if (SCRIPTED_MODEL_RE.test(m.modelId) || SCRIPTED_MODEL_RE.test(m.provider)) {
        reasons.push(`model ${m.provider}/${m.modelId} matches scripted/fake model pattern`)
      }
    }
  }

  const traceCount = manifest.traceCount
  if (typeof traceCount !== 'number' || !Number.isSafeInteger(traceCount) || traceCount <= 0) {
    reasons.push(`traceCount must be a positive safe integer (got ${String(traceCount)})`)
  }

  const logFileValid = isNonBlankString(manifest.logFile)
  const traceFileValid = isNonBlankString(manifest.traceFile)
  if (!logFileValid || !traceFileValid) {
    reasons.push('non-blank logFile and traceFile are required for release-gate PASS')
  } else if (options?.manifestDir) {
    const logPath = resolveInsideDir(options.manifestDir, manifest.logFile as string)
    const tracePath = resolveInsideDir(options.manifestDir, manifest.traceFile as string)
    if (!logPath || !existsSync(logPath)) {
      reasons.push(`logFile "${String(manifest.logFile)}" does not exist inside manifestDir`)
    }
    if (!tracePath || !existsSync(tracePath)) {
      reasons.push(`traceFile "${String(manifest.traceFile)}" does not exist inside manifestDir`)
    } else if (readFileSync(tracePath, 'utf8').trim().length === 0) {
      reasons.push(`traceFile "${String(manifest.traceFile)}" is empty`)
    }
  }

  return { eligible: reasons.length === 0, reasons }
}

/** Input for emitting and index-validating a live-tier scenario probe manifest. */
export interface ScenarioProbeEvidenceInput {
  readonly requirement: 'R01' | 'R03' | 'R08'
  readonly testId: 'E01' | 'E02' | 'E05'
  readonly status: EvidenceStatus
  readonly credentialsPresent: boolean
  readonly models?: readonly ModelIdentity[]
  readonly versions: Readonly<Record<string, string | null | undefined>>
  readonly command: string
  readonly expected: Record<string, unknown>
  readonly actual: Record<string, unknown>
  readonly sideEffects: Record<string, unknown> | null
  readonly logs: readonly string[]
  readonly trace: readonly Record<string, unknown>[]
  readonly notes: string
  readonly evidenceRoot: string
  readonly caseSlug: string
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

/** Writes all three artifacts via `writeProbeEvidence` and validates them via `tools/evidence-index`. */
export async function emitScenarioProbeEvidence(
  input: ScenarioProbeEvidenceInput,
): Promise<{ readonly written: WrittenProbeEvidence; readonly manifest: ProbeEvidenceManifest }> {
  if (input.logs.length === 0 || input.trace.length === 0) {
    throw new RangeError('ADR-0008 requires non-empty logs and trace inputs so all three artifacts are emitted.')
  }

  const written = writeProbeEvidence({
    requirement: input.requirement,
    testId: input.testId,
    status: input.status,
    mode: 'real',
    credentialsPresent: input.credentialsPresent,
    ...(input.models ? { models: input.models } : {}),
    versions: input.versions,
    command: input.command,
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
  const manifest = JSON.parse(readFileSync(written.manifestPath, 'utf8')) as ProbeEvidenceManifest

  const indexMod = (await import('../../../tools/evidence-index/index.mjs')) as unknown as EvidenceIndexModule
  const generated = indexMod.generateEvidenceIndex({
    evidenceDir: input.evidenceRoot,
    checkOnly: true,
  })
  expect(generated.entries.some(e => e['testId'] === input.testId && e['status'] === input.status)).toBe(true)

  return { written, manifest }
}
