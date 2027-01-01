/**
 * Minimal local L3 evidence writer and credential resolver for `tests/probes/claude/**`
 * (directive §9). Writes `artifacts/evidence/PROV-03/<timestamp>/manifest.json` and redacted
 * `trace.jsonl`. Temporary local helper until L9's shared `tests/probes/support` lands.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { CLAUDE_RUNTIME_VERSION } from '../../../packages/provider-claude/src/index.js'

/** Fixed probe status vocabulary (AGENTS.md, directive §9). */
export type ProbeStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_VERIFIED' | 'NOT_APPLICABLE'

/** Default pinned Claude model used by L3 probes. */
export const CLAUDE_PROBE_MODEL = 'claude-haiku-4-5-20251001' as const

/** Pinned versions recorded in every PROV-03 L3 evidence manifest. */
export const CLAUDE_PROBE_VERSIONS = Object.freeze({
  claudeRuntime: CLAUDE_RUNTIME_VERSION,
  sdk: '0.3.358',
  bundledCli: '2.1.358',
  model: CLAUDE_PROBE_MODEL,
})

/** Resolved authentication availability for L3 Claude probes (never copies credentials). */
export interface ClaudeProbeAuth {
  readonly hasCredentials: boolean
  readonly configDir: string | null
  readonly authMode: 'api-key' | 'config-dir' | 'none'
}

/** Input payload for `writeProbeEvidence`. */
export interface ProbeEvidenceInput {
  readonly probeName: string
  readonly status: ProbeStatus
  readonly expected: unknown
  readonly actual: unknown
  readonly traceEvents?: readonly Readonly<Record<string, unknown>>[]
  readonly notes?: string
  readonly authMode: ClaudeProbeAuth['authMode']
}

/** Typed error thrown when a probe attempts to record PASS without credentials. */
export class ProbeEvidenceError extends Error {
  readonly code = 'INVALID_EVIDENCE'
  constructor(message: string) {
    super(message)
    this.name = 'ProbeEvidenceError'
  }
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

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

/** Resolves Claude credentials from `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`, or `~/.claude-rai`. */
export function resolveClaudeProbeAuth(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeProbeAuth {
  const configuredDir = baseEnv['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude-rai')
  if (hasClaudeConfigAuth(configuredDir)) {
    return { hasCredentials: true, configDir: configuredDir, authMode: 'config-dir' }
  }
  if (baseEnv['ANTHROPIC_API_KEY'] && baseEnv['ANTHROPIC_API_KEY'].trim().length > 0) {
    return { hasCredentials: true, configDir: null, authMode: 'api-key' }
  }
  return { hasCredentials: false, configDir: null, authMode: 'none' }
}

/** Redacts bearer tokens, Anthropic keys, and emails from strings and nested plain objects. */
export function redactProbeValue(value: unknown, secretTokens: readonly string[] = []): unknown {
  if (typeof value === 'string') {
    let out = value
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer <REDACTED>')
      .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-<REDACTED>')
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<REDACTED_EMAIL>')
    for (const secret of secretTokens) {
      if (secret.length > 0) out = out.replaceAll(secret, '<REDACTED_SECRET>')
    }
    return out
  }
  if (Array.isArray(value)) return value.map((item) => redactProbeValue(item, secretTokens))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactProbeValue(v, secretTokens)
    }
    return out
  }
  return value
}

/** Writes `artifacts/evidence/PROV-03/<timestamp>-<probeName>/manifest.json` + optional `trace.jsonl`. */
export function writeProbeEvidence(
  input: ProbeEvidenceInput,
  secretTokens: readonly string[] = [],
): { readonly dir: string; readonly manifestPath: string } {
  if (input.status === 'PASS' && input.authMode === 'none') {
    throw new ProbeEvidenceError('Cannot record PASS for an L3 probe without real credentials.')
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const runId = `${stamp}-${input.probeName}`
  const dir = join(REPO_ROOT, 'artifacts', 'evidence', 'PROV-03', runId)
  mkdirSync(dir, { recursive: true })

  const tracePaths: string[] = []
  if (input.traceEvents && input.traceEvents.length > 0) {
    const tracePath = join(dir, 'trace.jsonl')
    const lines = input.traceEvents.map((ev) => JSON.stringify(redactProbeValue(ev, secretTokens)))
    writeFileSync(tracePath, `${lines.join('\n')}\n`, 'utf8')
    tracePaths.push(tracePath)
  }

  const manifest = {
    requirement: 'R01',
    test: 'PROV-03',
    probe: input.probeName,
    status: input.status,
    mode: 'real',
    conductableCommit: readGitHead(),
    versions: CLAUDE_PROBE_VERSIONS,
    environment: {
      os: process.platform,
      arch: process.arch,
      node: process.version,
      authMode: input.authMode,
    },
    command: 'corepack pnpm@11.28.5 test:probes tests/probes/claude/prov-03.probes.test.ts',
    expected: redactProbeValue(input.expected, secretTokens),
    actual: redactProbeValue(input.actual, secretTokens),
    trace: tracePaths,
    sideEffects: 'isolated artifacts/tmp workspace only; ~/.dsh untouched',
    notes: input.notes ?? 'Local evidence helper pending L9 tests/probes/support.',
    recordedAt: new Date().toISOString(),
  }
  const manifestPath = join(dir, 'manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return { dir, manifestPath }
}

function readGitHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}
