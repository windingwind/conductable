/**
 * Preflight, credential-isolation, and trace-contract helpers for the real three-harness ring
 * probe (`MSG-03`, R03: DSH <-> Codex <-> Claude via `@conductable/agent-tools` without conductor).
 *
 * Strictly enforces credential isolation (never reads or copies `~/.dsh`, `~/.codex`, or
 * `~/.claude`) and reports exact missing preconditions so callers record `NOT_VERIFIED`, never `PASS`.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { resolveIsolatedHarnessHome, type ModelIdentity } from '../support/index.js'

/** One verified hop in a three-harness ring trace. */
export interface RingHopRecord {
  /** Ring direction (`'forward'` = DSH->Codex->Claude->DSH, `'reverse'` = DSH->Claude->Codex->DSH). */
  readonly direction: 'forward' | 'reverse'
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
  readonly forwardHops: readonly RingHopRecord[]
  readonly reverseHops: readonly RingHopRecord[]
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

function checkCodexLoggedIn(codexHome: string): boolean {
  try {
    const out = execFileSync('codex', ['login', 'status'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? codexHome,
        CODEX_HOME: codexHome,
      },
    })
    return /logged in/i.test(out)
  } catch {
    // Non-zero exit indicates the isolated CODEX_HOME is not logged in.
    return false
  }
}

function checkDshPreflight(env: NodeJS.ProcessEnv): HarnessPreflightStatus {
  const home = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_DSH_HOME', 'dsh', env)
  const dshCli =
    env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
  const version = existsSync(dshCli) ? runVersion(dshCli, ['--version']) : null
  if (!home.ok) {
    return { harness: 'dsh', ready: false, homeDir: null, cliVersion: version, reason: home.reason }
  }
  const hasCreds = existsSync(join(home.homeDir, '.credentials.yaml'))
  if (!hasCreds) {
    return {
      harness: 'dsh',
      ready: false,
      homeDir: home.homeDir,
      cliVersion: version,
      reason: 'CONDUCTABLE_TEST_DSH_HOME does not contain .credentials.yaml',
    }
  }
  return {
    harness: 'dsh',
    ready: Boolean(version),
    homeDir: home.homeDir,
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

function checkClaudePreflight(env: NodeJS.ProcessEnv): HarnessPreflightStatus {
  const apiKey = env.CONDUCTABLE_TEST_ANTHROPIC_API_KEY?.trim()
  if (apiKey) {
    const version = runVersion('claude', ['--version'])
    return {
      harness: 'claude',
      ready: Boolean(version),
      homeDir: null,
      cliVersion: version,
      reason: version ? null : 'claude CLI not found',
    }
  }
  const home = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CLAUDE_HOME', 'claude', env)
  const version = runVersion('claude', ['--version'])
  if (!home.ok) {
    return {
      harness: 'claude',
      ready: false,
      homeDir: null,
      cliVersion: version,
      reason: 'Neither CONDUCTABLE_TEST_ANTHROPIC_API_KEY nor CONDUCTABLE_TEST_CLAUDE_HOME is set (never ~/.claude).',
    }
  }
  return {
    harness: 'claude',
    ready: Boolean(version),
    homeDir: home.homeDir,
    cliVersion: version,
    reason: version ? null : 'claude CLI not found',
  }
}

/** Evaluates all preconditions for the real three-harness ring without touching owner homes. */
export async function checkRingPreflight(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RingPreflightReport> {
  // Validate all configured harness home paths before spawning any version probe subprocess.
  resolveIsolatedHarnessHome('CONDUCTABLE_TEST_DSH_HOME', 'dsh', env)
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
