/**
 * Preflight, credential-isolation, and trace-contract helpers for the real three-harness ring
 * probe (`MSG-03`, R03: DSH <-> Codex <-> Claude via `@conductable/agent-tools` without conductor).
 *
 * Strictly enforces credential isolation: `~/.codex` and `~/.claude` are always rejected with
 * `HarnessIsolationError`, while `CONDUCTABLE_TEST_DSH_HOME` is read strictly as a read-only
 * `.credentials.yaml` source (copied `0600` into a disposable `artifacts/tmp/` host deleted in
 * `finally`; see `docs/assumptions/L9.md` `A-L9-06`). Verifies usable auth configuration before
 * marking any harness ready, so missing or empty fixtures always record `NOT_VERIFIED`, never `PASS`.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import {
  resolveCanonicalPath,
  resolveIsolatedHarnessHome,
  writeMissingCredentialsEvidence,
  writeProbeEvidence,
  type ModelIdentity,
  type WrittenProbeEvidence,
} from '../support/index.js'

/** One verified hop in a three-harness ring trace. */
export interface RingHopRecord {
  /** Ring direction (`'forward'` = DSH->Codex->Claude->DSH, `'reverse'` = DSH->Claude->Codex->DSH). */
  readonly direction: 'forward' | 'reverse'
  /** Whether this hop was a direct `conductable_send` or a linked `conductable_reply`. */
  readonly kind: 'send' | 'reply'
  /** Authenticated sender harness. */
  readonly from: 'dsh' | 'codex' | 'claude'
  /** Target recipient harness. */
  readonly to: 'dsh' | 'codex' | 'claude'
  /** Message ID assigned by `@conductable/messaging`. */
  readonly messageId: string
  /** Delivery ID assigned by `@conductable/messaging`. */
  readonly deliveryId: string
  /** Optional `replyTo` message ID linking reply hops. */
  readonly replyTo: string | null
  /** Distinct delivery lifecycle states observed in order (`accepted` -> `delivered` -> `processed`). */
  readonly observedStates: readonly ('accepted' | 'delivered' | 'processed')[]
}

/** Aggregated verification summary for a ring run. */
export interface RingVerificationSummary {
  readonly forwardSends: readonly RingHopRecord[]
  readonly forwardReplies: readonly RingHopRecord[]
  readonly reverseSends: readonly RingHopRecord[]
  readonly reverseReplies: readonly RingHopRecord[]
  /** Must be `0`: no conductor turn may relay ring messages (R03). */
  readonly conductorTurns: number
  /** Real or deterministic model identities observed. */
  readonly models: readonly ModelIdentity[]
  /** Per-harness verdict (`PASS` when exercised live, `NOT_VERIFIED` when credentials absent). */
  readonly harnessStatus: Readonly<Record<'dsh' | 'codex' | 'claude', 'PASS' | 'NOT_VERIFIED'>>
}

/** Status of one harness precondition during ring preflight. */
export interface HarnessPreflightStatus {
  readonly harness: 'dsh' | 'codex' | 'claude'
  readonly ready: boolean
  readonly homeDir: string | null
  readonly cliVersion: string | null
  readonly reason: string | null
}

/** Complete preflight report for `MSG-03`. */
export interface RingPreflightReport {
  /** True only when `@conductable/agent-tools` AND all three isolated harnesses are ready. */
  readonly ready: boolean
  /** True when `@conductable/agent-tools`, DSH, and Claude are ready (Codex may still be NOT_VERIFIED). */
  readonly dshClaudeReady: boolean
  readonly agentToolsAvailable: boolean
  readonly harnesses: readonly HarnessPreflightStatus[]
  readonly missingReasons: readonly string[]
  readonly versions: Readonly<Record<string, string | null>>
}

/** Outcome of evaluating live ring preconditions before live execution. */
export interface LiveRingEvaluation {
  readonly action: 'skip'
  readonly status: 'NOT_VERIFIED' | 'BLOCKED'
  readonly evidence: WrittenProbeEvidence
}

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function hasAnyField(obj: Record<string, unknown> | null, keys: readonly string[]): boolean {
  if (!obj) return false
  return keys.some((key) => isNonEmptyStr(obj[key]))
}

const DSH_PROVIDER_SECTIONS = ['deepseek-account', 'deepseek', 'anthropic', 'openai', 'openrouter'] as const
const DSH_DRIVER_RECORD_TYPES = new Set(['deepseek-account-platform', 'deepseek-account'])
const DSH_CREDENTIAL_FIELDS = ['accessToken', 'access_token', 'refreshToken', 'refresh_token', 'apiKey', 'api_key', 'token'] as const
const CLAUDE_OAUTH_FIELDS = ['accessToken', 'access_token', 'refreshToken', 'refresh_token'] as const
const CLAUDE_TOP_LEVEL_FIELDS = ['accessToken', 'access_token', 'oauthToken', 'apiKey', 'api_key', 'sessionKey'] as const

/** Ambient Anthropic env vars forwarded by `@conductable/provider-claude`'s subprocess allowlist. */
export const AMBIENT_CLAUDE_OVERRIDE_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
] as const

/** Returns any non-empty ambient Anthropic auth/endpoint override variables set in `env`. */
export function findAmbientClaudeOverrideVars(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return AMBIENT_CLAUDE_OVERRIDE_VARS.filter((key) => Boolean(env[key]?.trim()))
}

function runVersion(bin: string, args: readonly string[], env?: NodeJS.ProcessEnv): string | null {
  try {
    return execFileSync(bin, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      ...(env ? { env } : {}),
    }).trim()
  } catch {
    // Missing binary or non-zero version probe; recorded as null in evidence versions.
    return null
  }
}

export function hasUsableDshCredentials(homeDir: string): boolean {
  const credsPath = join(homeDir, '.credentials.yaml')
  if (!existsSync(credsPath)) return false
  try {
    const root = asRecord(parseYaml(readFileSync(credsPath, 'utf8')))
    if (!root) return false
    const providers = asRecord(root['providers'])
    for (const section of DSH_PROVIDER_SECTIONS) {
      if (hasAnyField(asRecord(root[section]), DSH_CREDENTIAL_FIELDS)) return true
      if (hasAnyField(asRecord(providers?.[section]), DSH_CREDENTIAL_FIELDS)) return true
    }
    // DSH 0.4.x stores account tokens under `records["<recordType>/<account>"].payload.{token,...}`.
    // Match exact record types usable by the live DSH driver (`deepseek-account`), never arbitrary prefixes.
    const records = asRecord(root['records'])
    if (records) {
      for (const [key, entry] of Object.entries(records)) {
        const slashIdx = key.indexOf('/')
        if (slashIdx <= 0) continue
        const recordType = key.slice(0, slashIdx)
        if (!DSH_DRIVER_RECORD_TYPES.has(recordType)) continue
        const rec = asRecord(entry)
        const payload = asRecord(rec?.['payload'])
        if (hasAnyField(payload, DSH_CREDENTIAL_FIELDS)) return true
      }
    }
    return false
  } catch {
    // Unreadable or malformed YAML credential file is treated as unusable.
    return false
  }
}

export function hasUsableClaudeHomeAuth(homeDir: string): boolean {
  for (const filename of ['.credentials.json', 'auth.json']) {
    const candidate = join(homeDir, filename)
    if (!existsSync(candidate)) continue
    try {
      const root = asRecord(JSON.parse(readFileSync(candidate, 'utf8')))
      if (!root) continue
      if (hasAnyField(asRecord(root['claudeAiOauth']), CLAUDE_OAUTH_FIELDS)) return true
      if (hasAnyField(asRecord(root['oauthAccount']), CLAUDE_OAUTH_FIELDS)) return true
      if (hasAnyField(root, CLAUDE_TOP_LEVEL_FIELDS)) return true
    } catch {
      // Malformed JSON is not usable auth.
    }
  }
  return false
}

function checkCodexLoggedIn(codexHome: string): boolean {
  const result = spawnSync('codex', ['login', 'status'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? codexHome,
      CODEX_HOME: codexHome,
    },
  })
  if (result.status !== 0) return false
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  return /logged in/i.test(combined)
}

function checkDshPreflight(env: NodeJS.ProcessEnv): HarnessPreflightStatus {
  const rawHome = env['CONDUCTABLE_TEST_DSH_HOME']?.trim()
  const dshCli =
    env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  const version = existsSync(dshCli) ? runVersion(dshCli, ['--version']) : null
  if (!rawHome) {
    return {
      harness: 'dsh',
      ready: false,
      homeDir: null,
      cliVersion: version,
      reason: 'CONDUCTABLE_TEST_DSH_HOME is not set; DSH credentials source is required.',
    }
  }
  // CONDUCTABLE_TEST_DSH_HOME is used strictly as a read-only .credentials.yaml source (A-L9-06):
  // live sessions copy .credentials.yaml (0600) into a disposable artifacts/tmp/ DSH_HOME and
  // never boot or write inside CONDUCTABLE_TEST_DSH_HOME.
  const homeDir = resolveCanonicalPath(rawHome)
  if (!hasUsableDshCredentials(homeDir)) {
    return {
      harness: 'dsh',
      ready: false,
      homeDir,
      cliVersion: version,
      reason: 'CONDUCTABLE_TEST_DSH_HOME/.credentials.yaml is missing or contains no credential entries.',
    }
  }
  return {
    harness: 'dsh',
    ready: Boolean(version),
    homeDir,
    cliVersion: version,
    reason: version ? null : 'DSH CLI not found',
  }
}

function checkCodexPreflight(env: NodeJS.ProcessEnv): HarnessPreflightStatus {
  const home = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CODEX_HOME', 'codex', env)
  const version = runVersion('codex', ['--version'])
  if (!home.ok) {
    return { harness: 'codex', ready: false, homeDir: null, cliVersion: version, reason: home.reason }
  }
  if (!checkCodexLoggedIn(home.homeDir)) {
    return {
      harness: 'codex',
      ready: false,
      homeDir: home.homeDir,
      cliVersion: version,
      reason: 'CONDUCTABLE_TEST_CODEX_HOME is not logged in (`codex login status` failed); stays NOT_VERIFIED until logged in.',
    }
  }
  return {
    harness: 'codex',
    ready: Boolean(version),
    homeDir: home.homeDir,
    cliVersion: version,
    reason: version ? null : 'codex CLI not found',
  }
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/**
 * Reads the Claude Code CLI version bundled inside `@anthropic-ai/claude-agent-sdk`
 * (the binary the provider actually executes) rather than any `claude` binary on PATH.
 */
export function readBundledClaudeSdkVersion(repoRoot: string = REPO_ROOT): string | null {
  try {
    const req = createRequire(import.meta.url)
    const entryPath = req.resolve('@anthropic-ai/claude-agent-sdk', {
      paths: [resolve(repoRoot, 'packages/provider-claude'), repoRoot],
    })
    const sdkDir = dirname(entryPath)
    const manifestPath = join(sdkDir, 'manifest.json')
    const pkgPath = join(sdkDir, 'package.json')
    const manifestRaw = existsSync(manifestPath)
      ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown })
      : null
    const pkgRaw = existsSync(pkgPath)
      ? (JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown })
      : null
    const cliVersion = typeof manifestRaw?.version === 'string' ? manifestRaw.version.trim() : ''
    const sdkVersion = typeof pkgRaw?.version === 'string' ? pkgRaw.version.trim() : ''
    if (!cliVersion) return null
    return sdkVersion ? `${cliVersion} (Claude Code; SDK ${sdkVersion})` : `${cliVersion} (Claude Code)`
  } catch {
    return null
  }
}

function checkClaudePreflight(env: NodeJS.ProcessEnv): HarnessPreflightStatus {
  const home = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CLAUDE_HOME', 'claude', env)
  const version = readBundledClaudeSdkVersion()
  if (!home.ok) {
    const apiKeyOnly = Boolean(env.CONDUCTABLE_TEST_ANTHROPIC_API_KEY?.trim())
    return {
      harness: 'claude',
      ready: false,
      homeDir: null,
      cliVersion: version,
      reason: apiKeyOnly
        ? 'CONDUCTABLE_TEST_ANTHROPIC_API_KEY alone is not supported for isolated live Claude runs; set CONDUCTABLE_TEST_CLAUDE_HOME to a dedicated isolated Claude profile (never ~/.claude).'
        : 'CONDUCTABLE_TEST_CLAUDE_HOME is not set (never ~/.claude).',
    }
  }
  if (!hasUsableClaudeHomeAuth(home.homeDir)) {
    return {
      harness: 'claude',
      ready: false,
      homeDir: home.homeDir,
      cliVersion: version,
      reason: 'CONDUCTABLE_TEST_CLAUDE_HOME has no usable auth credentials (.credentials.json or auth.json).',
    }
  }
  const ambientOverrides = findAmbientClaudeOverrideVars(env)
  if (ambientOverrides.length > 0) {
    return {
      harness: 'claude',
      ready: false,
      homeDir: home.homeDir,
      cliVersion: version,
      reason: `Ambient Claude auth/endpoint override env vars present (${ambientOverrides.join(', ')}); unset them so isolated CONDUCTABLE_TEST_CLAUDE_HOME is used exclusively.`,
    }
  }
  return {
    harness: 'claude',
    ready: Boolean(version),
    homeDir: home.homeDir,
    cliVersion: version,
    reason: version ? null : '@anthropic-ai/claude-agent-sdk bundled Claude Code version not found',
  }
}

/** Evaluates all preconditions for the real three-harness ring without touching owner homes. */
export async function checkRingPreflight(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RingPreflightReport> {
  // Validate Codex and Claude home isolation before spawning any version probe subprocess.
  // (CONDUCTABLE_TEST_DSH_HOME is used strictly as a read-only .credentials.yaml source; A-L9-06.)
  resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CODEX_HOME', 'codex', env)
  resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CLAUDE_HOME', 'claude', env)

  const agentToolsMod = (await import('../../../packages/agent-tools/src/index.js')) as Record<
    string,
    unknown
  >
  const agentToolsAvailable =
    typeof agentToolsMod['createAgentToolsRuntime'] === 'function'

  const dsh = checkDshPreflight(env)
  const codex = checkCodexPreflight(env)
  const claude = checkClaudePreflight(env)
  const harnesses = [dsh, codex, claude] as const

  const missingReasons: string[] = []
  if (!agentToolsAvailable) {
    missingReasons.push('@conductable/agent-tools runtime is not landed on this branch yet (awaiting PR #30)')
  }
  for (const h of harnesses) {
    if (!h.ready && h.reason) missingReasons.push(`${h.harness}: ${h.reason}`)
  }

  return {
    ready: agentToolsAvailable && harnesses.every((h) => h.ready),
    dshClaudeReady: agentToolsAvailable && dsh.ready && claude.ready,
    agentToolsAvailable,
    harnesses,
    missingReasons,
    versions: {
      dsh: dsh.cliVersion,
      codex: codex.cliVersion,
      claude: claude.cliVersion,
      node: process.version,
    },
  }
}

/**
 * Records evidence for the live three-harness ring branch:
 * - Missing credentials or unlanded agent-tools -> `NOT_VERIFIED` (`credentialsPresent: false`)
 * - All credentials ready before live three-provider orchestration is wired -> `BLOCKED`
 */
export function evaluateLiveRingPreconditions(
  report: RingPreflightReport,
  options: { readonly rootDir?: string } = {},
): LiveRingEvaluation {
  const command = 'pnpm test:probes tests/probes/ring/three-harness-ring.test.ts'
  const expected = {
    forward: ['dsh->codex', 'codex->claude', 'claude->dsh'],
    reverse: ['dsh->claude', 'claude->codex', 'codex->dsh'],
    conductorTurns: 0,
  }

  if (!report.ready) {
    const evidence = writeMissingCredentialsEvidence({
      requirement: 'R03',
      testId: 'MSG-03',
      caseSlug: 'three-harness-ring',
      command,
      versions: report.versions,
      reason: report.missingReasons.join(' | '),
      expected,
      actual: {
        ready: false,
        dshClaudeReady: report.dshClaudeReady,
        agentToolsAvailable: report.agentToolsAvailable,
        harnesses: report.harnesses,
      },
      ...(options.rootDir ? { rootDir: options.rootDir } : {}),
    })
    return { action: 'skip', status: 'NOT_VERIFIED', evidence }
  }

  const evidence = writeProbeEvidence({
    requirement: 'R03',
    testId: 'MSG-03',
    caseSlug: 'three-harness-ring-live-blocked',
    status: 'BLOCKED',
    mode: 'real',
    credentialsPresent: true,
    command,
    versions: report.versions,
    expected,
    actual: {
      ready: true,
      dshClaudeReady: report.dshClaudeReady,
      agentToolsAvailable: report.agentToolsAvailable,
      harnesses: report.harnesses,
    },
    notes:
      'All isolated harness preconditions are ready; live three-provider ring execution is BLOCKED pending live provider orchestration wiring once PR #30 lands on integration/m2.',
    ...(options.rootDir ? { rootDir: options.rootDir } : {}),
  })
  return { action: 'skip', status: 'BLOCKED', evidence }
}
