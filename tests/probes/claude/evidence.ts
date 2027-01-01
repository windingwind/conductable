/**
 * Claude-specific credential resolution and thin wrappers over shared `tests/probes/support`
 * evidence writers (`artifacts/evidence/PROV-03/<timestamp>-<probe>/manifest.json`).
 */
import { CLAUDE_RUNTIME_VERSION } from '../../../packages/provider-claude/src/index.js'
import {
  createEphemeralClaudeConfigDir,
  hasClaudeConfigAuth,
  resolveClaudeLiveCredentials,
} from '../../integration/claude/p0-b-support.mjs'
import {
  EvidenceValidationError,
  writeMissingCredentialsEvidence,
  writeProbeEvidence,
  type EvidenceStatus,
  type WrittenProbeEvidence,
} from '../support/index.js'

export { EvidenceValidationError, createEphemeralClaudeConfigDir, hasClaudeConfigAuth }

/** Default pinned Claude model used by L3 probes. */
export const CLAUDE_PROBE_MODEL = 'claude-haiku-4-5-20251001' as const

/** Pinned versions recorded in every PROV-03 L3 evidence manifest. */
export const CLAUDE_PROBE_VERSIONS = Object.freeze({
  claudeRuntime: CLAUDE_RUNTIME_VERSION,
  sdk: '0.3.358',
  bundledCli: '2.1.358',
  model: CLAUDE_PROBE_MODEL,
})

const PROBE_COMMAND = 'corepack pnpm@11.28.5 test:probes tests/probes/claude/prov-03.probes.test.ts'

/** Resolved authentication availability for L3 Claude probes (never copies credentials). */
export interface ClaudeProbeAuth {
  readonly hasCredentials: boolean
  readonly configDir: string | null
  readonly authMode: 'api-key' | 'config-dir' | 'none'
}

/** Input payload for `writeClaudeProbeEvidence`. */
export interface ClaudeProbeEvidenceInput {
  readonly probeName: string
  readonly status: EvidenceStatus
  readonly expected: unknown
  readonly actual: unknown
  readonly traceEvents?: readonly Readonly<Record<string, unknown>>[]
  readonly notes?: string
  readonly authMode: ClaudeProbeAuth['authMode']
  /** Optional override for `artifacts/evidence` root (used by deterministic tests). */
  readonly rootDir?: string
}

const CLAUDE_EXTRA_REDACTION_PATTERNS: readonly RegExp[] = [
  /Bearer\s+(?!<REDACTED_)[A-Za-z0-9._\-+/=]+/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
]

/**
 * Resolves live Claude probe credentials strictly from `CONDUCTABLE_TEST_CLAUDE_HOME`.
 * Ignores ambient `CLAUDE_CONFIG_DIR` and `ANTHROPIC_API_KEY` and never derives a path under `HOME`.
 */
export function resolveClaudeProbeAuth(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeProbeAuth {
  const resolved = resolveClaudeLiveCredentials(baseEnv)
  return {
    hasCredentials: resolved.hasCredentials,
    configDir: resolved.configDir,
    authMode: resolved.authMode,
  }
}

/** Writes a redacted PROV-03 L3 evidence bundle via shared `tests/probes/support`. */
export function writeClaudeProbeEvidence(
  input: ClaudeProbeEvidenceInput,
  secretTokens: readonly string[] = [],
): WrittenProbeEvidence {
  return writeProbeEvidence({
    requirement: 'R01',
    testId: 'PROV-03',
    caseSlug: input.probeName,
    status: input.status,
    mode: 'real',
    command: PROBE_COMMAND,
    versions: CLAUDE_PROBE_VERSIONS,
    models: [{ provider: 'claude', modelId: CLAUDE_PROBE_MODEL, kind: 'real' }],
    credentialsPresent: input.authMode !== 'none',
    expected: input.expected,
    actual: input.actual,
    ...(input.traceEvents && input.traceEvents.length > 0 ? { trace: input.traceEvents } : {}),
    sideEffects: 'isolated artifacts/tmp workspace only; ~/.dsh untouched',
    environment: { authMode: input.authMode, probe: input.probeName },
    ...(input.notes ? { notes: input.notes } : {}),
    ...(input.rootDir ? { rootDir: input.rootDir } : {}),
    redaction: {
      secrets: secretTokens.map((value, idx) => ({ value, label: `SECRET_${idx + 1}` })),
      extraPatterns: CLAUDE_EXTRA_REDACTION_PATTERNS,
    },
  })
}

/** Records a `NOT_VERIFIED` PROV-03 evidence bundle via shared `tests/probes/support` when credentials are absent. */
export function writeClaudeMissingCredentialsEvidence(probeName: string, rootDir?: string): WrittenProbeEvidence {
  return writeMissingCredentialsEvidence({
    requirement: 'R01',
    testId: 'PROV-03',
    caseSlug: probeName,
    command: PROBE_COMMAND,
    versions: CLAUDE_PROBE_VERSIONS,
    models: [{ provider: 'claude', modelId: CLAUDE_PROBE_MODEL, kind: 'real' }],
    expected: `Real Claude Code L3 probe "${probeName}" passes`,
    actual: 'No authenticated CONDUCTABLE_TEST_CLAUDE_HOME (a dedicated Claude config dir) available on this runner',
    environment: { authMode: 'none', probe: probeName },
    reason: 'Set CONDUCTABLE_TEST_CLAUDE_HOME to a dedicated authenticated Claude config dir (ambient CLAUDE_CONFIG_DIR and ANTHROPIC_API_KEY are ignored; NOT_VERIFIED, never PASS).',
    ...(rootDir ? { rootDir } : {}),
  })
}
