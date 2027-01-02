/**
 * Shared L2/L3 probe evidence writer (`artifacts/evidence/<TEST-ID>/<timestamp>/`).
 *
 * Enforces directive §9 invariants:
 * - A scripted/fake model can NEVER be labelled `mode: 'real'`.
 * - Missing credentials can NEVER be labelled `status: 'PASS'` (must be `NOT_VERIFIED`).
 * - Every written manifest, log, and trace is scrubbed through the deterministic redactor.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { redactJson, redactLogLines, redactText, type RedactionOptions } from './redactor.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const DEFAULT_EVIDENCE_ROOT = join(REPO_ROOT, 'artifacts', 'evidence')

/** Allowed evidence outcome statuses (fixed by AGENTS.md). */
export const EVIDENCE_STATUSES = [
  'PASS',
  'FAIL',
  'BLOCKED',
  'NOT_VERIFIED',
  'NOT_APPLICABLE',
] as const

/** Outcome status of an acceptance or probe run. */
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number]

/** Execution mode of an evidence run; `real` is reserved exclusively for live LLM models. */
export const EVIDENCE_MODES = ['real', 'scripted', 'fake', 'deterministic'] as const

/** Execution mode discriminator. */
export type EvidenceMode = (typeof EVIDENCE_MODES)[number]

/** Identifies a model invoked during a probe run. */
export interface ModelIdentity {
  /** Provider or harness identifier (e.g. `'dsh'`, `'codex'`, `'claude'`). */
  readonly provider: string
  /** Reported or configured model ID (e.g. `'DeepSeek-V4.1-Flash'`, `'gpt-5.4'`, `'probe-1'`). */
  readonly modelId: string
  /** `'real'` for a live model endpoint; `'scripted'` for an in-process deterministic adapter. */
  readonly kind: 'real' | 'scripted'
}

/** Input descriptor for `writeProbeEvidence`. */
export interface WriteProbeEvidenceInput {
  /** Requirement anchor (e.g. `'R01'`, `'R03'`, `'R08'`). */
  readonly requirement: string
  /** Acceptance test identifier (e.g. `'PROV-01'`, `'MSG-03'`, `'REC-01'`, `'INSTALL-01'`). */
  readonly testId: string
  /** Outcome status; missing credentials MUST use `'NOT_VERIFIED'`. */
  readonly status: EvidenceStatus
  /** Execution mode; `'real'` rejects any scripted model. */
  readonly mode: EvidenceMode
  /** Exact reproducible CLI command used to run this probe. */
  readonly command: string
  /** Observed host, provider, and toolchain versions. */
  readonly versions: Readonly<Record<string, string | null | undefined>>
  /** Models exercised during this run; required non-empty with `kind: 'real'` for real PASS. */
  readonly models?: readonly ModelIdentity[]
  /** Whether real credentials were present; `false` forbids `status: 'PASS'`. */
  readonly credentialsPresent?: boolean
  /** Expected outcome summary (redacted before write). */
  readonly expected?: unknown
  /** Actual observed outcome summary (redacted before write). */
  readonly actual?: unknown
  /** Side-effect count or summary (redacted before write). */
  readonly sideEffects?: unknown
  /** Human-readable notes explaining outcome, blockers, or missing credentials. */
  readonly notes?: string
  /** Raw log lines to redact and save to `redacted.log`. */
  readonly logs?: readonly string[]
  /** Structured trace events to redact and save to `trace.jsonl`. */
  readonly trace?: readonly unknown[]
  /** Secret values and extra patterns to scrub from all outputs. */
  readonly redaction?: RedactionOptions
  /** Optional explicit run directory name; defaults to ISO timestamp (+ optional `caseSlug`). */
  readonly runId?: string
  /** Optional slug appended to the generated timestamp directory name. */
  readonly caseSlug?: string
  /** Optional override for `artifacts/evidence` root (for deterministic tests). */
  readonly rootDir?: string
  /** Optional clock override for deterministic timestamps. */
  readonly now?: () => Date
  /** Optional git commit override; defaults to `git rev-parse HEAD`. */
  readonly gitCommit?: string | null
  /** Optional dirty-tree flag override; defaults to `git status --porcelain` non-empty check. */
  readonly gitDirty?: boolean | null
  /** Optional extra environment fields merged into `manifest.environment`. */
  readonly environment?: Readonly<Record<string, unknown>>
}

/** Persisted evidence manifest written to `manifest.json`. */
export interface ProbeEvidenceManifest {
  readonly requirement: string
  readonly test: string
  readonly status: EvidenceStatus
  readonly mode: EvidenceMode
  readonly credentialsPresent: boolean | null
  readonly models: readonly ModelIdentity[]
  readonly conductableCommit: string | null
  readonly gitDirty: boolean | null
  readonly versions: Readonly<Record<string, string | null>>
  readonly environment: Readonly<Record<string, unknown>>
  readonly command: string
  readonly expected: unknown
  readonly actual: unknown
  readonly sideEffects: unknown
  readonly logFile: string | null
  readonly traceFile: string | null
  readonly traceCount: number
  readonly notes: string
  readonly recordedAt: string
}

/** Return value of `writeProbeEvidence`. */
export interface WrittenProbeEvidence {
  /** Directory containing `manifest.json` and optional `redacted.log` / `trace.jsonl`. */
  readonly dir: string
  /** Absolute path to `manifest.json`. */
  readonly manifestPath: string
  /** Absolute path to `redacted.log`, or `null` when no logs were supplied. */
  readonly logPath: string | null
  /** Absolute path to `trace.jsonl`, or `null` when no trace events were supplied. */
  readonly tracePath: string | null
  /** Redacted manifest object written to disk. */
  readonly manifest: ProbeEvidenceManifest
}

/** Typed error thrown when evidence input violates directive §9 invariants. */
export class EvidenceValidationError extends Error {
  /** Machine-readable validation error code. */
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'EvidenceValidationError'
    this.code = code
  }
}

const SCRIPTED_MODEL_ID_RE = /(?:^|[-_./])(?:probe|scripted|fake|mock)(?:$|[-_./\d])/i
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/

function readGitCommit(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    // Non-git environment or unavailable git binary; record null per manifest schema.
    return null
  }
}

function readGitDirty(): boolean | null {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim().length > 0
  } catch {
    // Non-git environment or unavailable git binary; record null per manifest schema.
    return null
  }
}

function validateSegment(value: string, field: string): void {
  if (!value || !SAFE_SEGMENT_RE.test(value) || value.includes('..')) {
    throw new EvidenceValidationError(
      'INVALID_SEGMENT',
      `${field} must be a non-empty path-safe identifier (got "${value}").`,
    )
  }
}

function validateEvidenceInput(input: WriteProbeEvidenceInput): void {
  validateSegment(input.testId, 'testId')
  if (input.caseSlug !== undefined) validateSegment(input.caseSlug, 'caseSlug')
  if (input.runId !== undefined) validateSegment(input.runId, 'runId')
  if (!EVIDENCE_STATUSES.includes(input.status)) {
    throw new EvidenceValidationError('INVALID_STATUS', `Unsupported status "${String(input.status)}".`)
  }
  if (!EVIDENCE_MODES.includes(input.mode)) {
    throw new EvidenceValidationError('INVALID_MODE', `Unsupported mode "${String(input.mode)}".`)
  }
  if (input.credentialsPresent === false && input.status === 'PASS') {
    throw new EvidenceValidationError(
      'MISSING_CREDENTIALS_PASS',
      'Missing credentials cannot produce status PASS; record NOT_VERIFIED instead.',
    )
  }

  const models = input.models ?? []
  if (input.mode === 'real') {
    if (input.status === 'PASS' && input.credentialsPresent !== true) {
      throw new EvidenceValidationError(
        'MISSING_CREDENTIALS_PASS',
        'A PASS in mode="real" requires affirmative credentialsPresent=true; record NOT_VERIFIED otherwise.',
      )
    }
    for (const model of models) {
      if (model.kind !== 'real' || SCRIPTED_MODEL_ID_RE.test(model.modelId.trim())) {
        throw new EvidenceValidationError(
          'SCRIPTED_MODEL_IN_REAL_MODE',
          `Scripted model "${model.modelId}" (kind=${model.kind}) cannot be labelled mode="real".`,
        )
      }
    }
    if (input.status === 'PASS' && models.length === 0) {
      throw new EvidenceValidationError(
        'REAL_PASS_WITHOUT_MODEL',
        'A PASS in mode="real" must declare at least one real ModelIdentity.',
      )
    }
  }
}

function normalizeVersions(
  versions: Readonly<Record<string, string | null | undefined>>,
  redaction?: RedactionOptions,
): Readonly<Record<string, string | null>> {
  const out: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(versions)) {
    out[key] = typeof value === 'string' ? redactText(value, redaction) : null
  }
  return out
}

/**
 * Validates, redacts, and writes an evidence bundle to `<rootDir>/<testId>/<timestamp>/`.
 *
 * Writes `manifest.json`, plus `redacted.log` (when `logs` is non-empty) and `trace.jsonl`
 * (when `trace` is non-empty). Callers that mint prefixless runtime secrets (such as owner
 * secrets or binding tokens) MUST register them in `input.redaction.secrets`.
 */
export function writeProbeEvidence(input: WriteProbeEvidenceInput): WrittenProbeEvidence {
  validateEvidenceInput(input)

  const now = input.now ? input.now() : new Date()
  const timestamp = now.toISOString().replace(/[:.]/g, '-')
  const runId = input.runId ?? (input.caseSlug ? `${timestamp}-${input.caseSlug}` : timestamp)
  const rootDir = input.rootDir ?? DEFAULT_EVIDENCE_ROOT
  const dir = join(rootDir, input.testId, runId)
  mkdirSync(dir, { recursive: true })

  const redaction = input.redaction
  let logPath: string | null = null
  if (input.logs && input.logs.length > 0) {
    const redactedLogs = redactLogLines(input.logs, redaction)
    logPath = join(dir, 'redacted.log')
    writeFileSync(logPath, `${redactedLogs.join('\n')}\n`, 'utf8')
  }

  let tracePath: string | null = null
  const traceItems = input.trace ?? []
  if (traceItems.length > 0) {
    const redactedLines = traceItems.map((entry) => JSON.stringify(redactJson(entry, redaction)))
    tracePath = join(dir, 'trace.jsonl')
    writeFileSync(tracePath, `${redactedLines.join('\n')}\n`, 'utf8')
  }

  const manifest: ProbeEvidenceManifest = {
    requirement: input.requirement,
    test: input.testId,
    status: input.status,
    mode: input.mode,
    credentialsPresent: input.credentialsPresent ?? null,
    models: input.models ? [...input.models] : [],
    conductableCommit: input.gitCommit !== undefined ? input.gitCommit : readGitCommit(),
    gitDirty: input.gitDirty !== undefined ? input.gitDirty : readGitDirty(),
    versions: normalizeVersions(input.versions, redaction),
    environment: redactJson(
      { os: process.platform, arch: process.arch, node: process.version, ...input.environment },
      redaction,
    ) as Readonly<Record<string, unknown>>,
    command: redactText(input.command, redaction),
    expected: redactJson(input.expected ?? null, redaction),
    actual: redactJson(input.actual ?? null, redaction),
    sideEffects: redactJson(input.sideEffects ?? null, redaction),
    logFile: logPath ? 'redacted.log' : null,
    traceFile: tracePath ? 'trace.jsonl' : null,
    traceCount: traceItems.length,
    notes: redactText(input.notes ?? '', redaction),
    recordedAt: now.toISOString(),
  }

  const manifestPath = join(dir, 'manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { dir, manifestPath, logPath, tracePath, manifest }
}

/** Convenience wrapper that records a `NOT_VERIFIED` evidence bundle when credentials are missing. */
export function writeMissingCredentialsEvidence(
  input: Omit<WriteProbeEvidenceInput, 'status' | 'mode' | 'credentialsPresent'> & {
    readonly reason: string
  },
): WrittenProbeEvidence {
  return writeProbeEvidence({
    ...input,
    status: 'NOT_VERIFIED',
    mode: 'real',
    credentialsPresent: false,
    notes: input.notes ? `${input.reason}; ${input.notes}` : input.reason,
  })
}
