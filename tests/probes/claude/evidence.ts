/**
 * Claude-specific credential resolution and thin wrappers over shared `tests/probes/support`
 * evidence writers (`artifacts/evidence/PROV-03/<timestamp>-<probe>/manifest.json`).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_RUNTIME_VERSION } from '../../../packages/provider-claude/src/index.js'
import {
  EvidenceValidationError,
  writeMissingCredentialsEvidence,
  writeProbeEvidence,
  type EvidenceStatus,
  type WrittenProbeEvidence,
} from '../support/index.js'

export { EvidenceValidationError }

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

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function hasValidCredentialsJson(filePath: string): boolean {
  if (!existsSync(filePath)) return false
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    for (const key of ['accessToken', 'apiKey', 'token', 'oauthToken']) {
      if (hasNonEmptyString(parsed[key])) return true
    }
    const oauth = parsed['claudeAiOauth']
    if (oauth !== null && typeof oauth === 'object' && !Array.isArray(oauth)) {
      const oauthObj = oauth as Record<string, unknown>
      if (hasNonEmptyString(oauthObj['accessToken']) || hasNonEmptyString(oauthObj['refreshToken'])) return true
    }
  } catch {
    return false
  }
  return false
}

/** Returns true only when `configDir` contains actual Claude auth configuration (not an empty dir or `{}`). */
export function hasClaudeConfigAuth(configDir: string): boolean {
  if (!existsSync(configDir)) return false
  for (const credFile of ['.credentials.json', 'credentials.json']) {
    if (hasValidCredentialsJson(join(configDir, credFile))) return true
  }
  const settingsPath = join(configDir, 'settings.json')
  if (!existsSync(settingsPath)) return false
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    if (hasNonEmptyString(parsed['apiKeyHelper'])) return true
    const env = parsed['env']
    if (env !== null && typeof env === 'object') {
      const envObj = env as Record<string, unknown>
      if (hasNonEmptyString(envObj['ANTHROPIC_API_KEY']) || hasNonEmptyString(envObj['ANTHROPIC_AUTH_TOKEN'])) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

function readTrimmedEnv(baseEnv: Readonly<Record<string, string | undefined>>, key: string): string {
  const raw = baseEnv[key]
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * Resolves Claude credentials strictly from explicit `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`,
 * or `CONDUCTABLE_TEST_CLAUDE_HOME`. Never derives a default path under `HOME`.
 */
export function resolveClaudeProbeAuth(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeProbeAuth {
  const configuredDir =
    readTrimmedEnv(baseEnv, 'CLAUDE_CONFIG_DIR') || readTrimmedEnv(baseEnv, 'CONDUCTABLE_TEST_CLAUDE_HOME')
  if (configuredDir.length > 0 && hasClaudeConfigAuth(configuredDir)) {
    return { hasCredentials: true, configDir: configuredDir, authMode: 'config-dir' }
  }
  if (readTrimmedEnv(baseEnv, 'ANTHROPIC_API_KEY').length > 0) {
    return { hasCredentials: true, configDir: null, authMode: 'api-key' }
  }
  return { hasCredentials: false, configDir: null, authMode: 'none' }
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
    actual: 'No ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR, or CONDUCTABLE_TEST_CLAUDE_HOME (a dedicated Claude config dir) available on this runner',
    environment: { authMode: 'none', probe: probeName },
    reason: 'Missing credentials: set ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR, or CONDUCTABLE_TEST_CLAUDE_HOME (NOT_VERIFIED, never PASS).',
    ...(rootDir ? { rootDir } : {}),
  })
}
