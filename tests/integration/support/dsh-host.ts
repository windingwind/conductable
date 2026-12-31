import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml, type ScalarTag } from 'yaml'

const execFileAsync = promisify(execFile)

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'
const DEFAULT_TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')

/**
 * Credential / token env vars stripped by default in isolated DSH_HOME runs so tests never
 * silently consume owner credentials or quotas (AGENTS.md §Setup and isolation; A-06).
 * Callers must pass credentials explicitly via `credentialsEnv`.
 */
const IMPLICIT_CREDENTIAL_ENV_KEYS = [
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODEX_API_KEY',
  'DSH_API_KEY',
  'DSH_TOKEN',
  'TELEGRAM_BOT_TOKEN',
  'DISCORD_BOT_TOKEN',
] as const

const JS_EXPR_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve(value: string) {
    return { __jsExpr: value }
  },
}

const JS_SHORT_TAG: ScalarTag = {
  tag: '!js',
  resolve(value: string) {
    return { __jsExpr: value }
  },
}

export interface ResolveDshCliOptions {
  cliPath?: string
  appPath?: string
}

export interface BuildIsolatedEnvOptions {
  baseEnv?: NodeJS.ProcessEnv
  /** Explicitly opt-in credentials for model-calling or remote tests. */
  credentialsEnv?: Record<string, string>
  /** Additional non-credential env vars to set. */
  extraEnv?: Record<string, string>
}

export interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface DshConfigEntry {
  id?: string
  name?: string
  disabled?: unknown
  config?: unknown
  [key: string]: unknown
}

export interface DumpConfigResult {
  raw: string
  stderr: string
  entries: DshConfigEntry[]
}

export interface PluginMatcher {
  id?: string
  name?: string
  disabled?: boolean
}

export interface InactiveEntry {
  id: string
  name: string
  reason: string
}

export interface StartupLogFile {
  path: string
  name: string
  content: string
}

export interface ActivationReport {
  ok: boolean
  inactiveEntries: InactiveEntry[]
  startupLogs: StartupLogFile[]
  exitCode: number | null
}

export interface BootOptions {
  profile?: string
  patches?: string[]
  /** Override app arguments passed after launcher flags. Defaults to `['--no-open', '--port', '0']` for `web`. */
  appArgs?: string[]
  /** Regex matched against stdout (or stderr if `readyStream === 'stderr'`) to detect readiness. */
  readyPattern?: RegExp
  readyStream?: 'stdout' | 'stderr'
  /** Timeout waiting for readiness or exit. Default 20_000 ms. */
  timeoutMs?: number
  /** When false (default), throws `DshActivationError` if activation fails or reports inactive entries. */
  allowActivationFailure?: boolean
  /** Additional env overrides for this boot only. */
  extraEnv?: Record<string, string>
}

export interface ShutdownOptions {
  signal?: NodeJS.Signals
  timeoutMs?: number
}

export interface ShutdownResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
}

export interface BootedDshProcess {
  readonly pid: number | undefined
  readonly profile: string
  /** Full URL printed by `dsh web` (may include `?token=...`), or null for non-web profiles. */
  readonly url: string | null
  /** Origin without query token (e.g. `http://127.0.0.1:54321`), or null for non-web profiles. */
  readonly baseUrl: string | null
  /** Auth token extracted from `?token=...` if present. */
  readonly token: string | null
  readonly activation: ActivationReport
  readonly stdout: () => string
  readonly stderr: () => string
  readonly isRunning: () => boolean
  shutdown(options?: ShutdownOptions): Promise<ShutdownResult>
}

export interface CreateIsolatedDshHostOptions {
  cliPath?: string
  appPath?: string
  /** Default profile name used by helper methods. Defaults to `'web'`. */
  profile?: string
  /** Prefix for the temp DSH_HOME directory under `baseDir`. Defaults to `'dsh-host'`. */
  prefix?: string
  /** Parent directory for isolated DSH_HOME. Defaults to `<repo>/artifacts/tmp`. */
  baseDir?: string
  /** Opt-in credentials; never copied from `~/.dsh` or implicitly inherited. */
  credentialsEnv?: Record<string, string>
  /** Extra non-credential env vars. */
  extraEnv?: Record<string, string>
  /** Keep the temp DSH_HOME directory on `cleanup()` (also honored if `KEEP_DSH_TMP=1`). */
  keep?: boolean
}

export class DshActivationError extends Error {
  readonly activation: ActivationReport
  readonly stdout: string
  readonly stderr: string

  constructor(message: string, activation: ActivationReport, stdout: string, stderr: string) {
    super(message)
    this.name = 'DshActivationError'
    this.activation = activation
    this.stdout = redactTokens(stdout)
    this.stderr = redactTokens(stderr)
  }
}

export function redactTokens(text: string): string {
  return text.replace(/([?&]token=)[^&\s]+/g, '$1[REDACTED]')
}

export function resolveDshCli(options: ResolveDshCliOptions = {}): string {
  const appPath = options.appPath ?? process.env.DSH_APP ?? DEFAULT_DSH_APP
  const candidate =
    options.cliPath ??
    process.env.DSH_CLI ??
    join(appPath, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')

  if (!existsSync(candidate)) {
    throw new Error(
      `dsh CLI not found at "${candidate}". Set DSH_CLI or install the pinned DeepSeek Harness app.`,
    )
  }
  try {
    accessSync(candidate, constants.X_OK)
  } catch {
    throw new Error(`dsh CLI at "${candidate}" is not executable.`)
  }
  return candidate
}

export function getDshVersion(cliPath?: string): string {
  const bin = resolveDshCli(cliPath !== undefined ? { cliPath } : {})
  return execFileSync(bin, ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export function buildIsolatedEnv(
  homeDir: string,
  options: BuildIsolatedEnvOptions = {},
): NodeJS.ProcessEnv {
  const resolvedHome = resolve(homeDir)
  const ownerDshHome = resolve(homedir(), '.dsh')
  if (resolvedHome === ownerDshHome || resolvedHome.startsWith(ownerDshHome + sep)) {
    throw new Error(`Refusing to use owner DSH home "${resolvedHome}" for isolated tests.`)
  }

  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
  for (const key of IMPLICIT_CREDENTIAL_ENV_KEYS) {
    delete env[key]
  }
  env.DSH_HOME = resolvedHome
  if (options.extraEnv) {
    Object.assign(env, options.extraEnv)
  }
  if (options.credentialsEnv) {
    Object.assign(env, options.credentialsEnv)
  }
  return env
}

export function parseDumpConfigYaml(raw: string): DshConfigEntry[] {
  if (!raw.trim()) return []
  const parsed: unknown = parseYaml(raw, {
    customTags: [JS_EXPR_TAG, JS_SHORT_TAG],
  })
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected --dump-config YAML to be a sequence, got ${typeof parsed}`)
  }
  return parsed as DshConfigEntry[]
}

export function assertHasPlugin(dump: DumpConfigResult, matcher: PluginMatcher): DshConfigEntry {
  const found = dump.entries.find((entry) => {
    if (matcher.id !== undefined && entry.id !== matcher.id) return false
    if (matcher.name !== undefined && entry.name !== matcher.name) return false
    if (matcher.disabled !== undefined && (entry.disabled === true) !== matcher.disabled) return false
    return true
  })
  if (!found) {
    throw new Error(
      `Expected --dump-config to contain plugin matching ${JSON.stringify(matcher)}, but none matched across ${dump.entries.length} entries.`,
    )
  }
  return found
}

export function assertNoPlugin(dump: DumpConfigResult, matcher: Pick<PluginMatcher, 'id' | 'name'>): void {
  const found = dump.entries.find((entry) => {
    if (matcher.id !== undefined && entry.id !== matcher.id) return false
    if (matcher.name !== undefined && entry.name !== matcher.name) return false
    return true
  })
  if (found) {
    throw new Error(
      `Expected --dump-config NOT to contain plugin matching ${JSON.stringify(matcher)}, but found ${JSON.stringify({ id: found.id, name: found.name })}.`,
    )
  }
}

export function parseInactiveWarnings(stderr: string): InactiveEntry[] {
  const lines = stderr.split(/\r?\n/)
  const entries: InactiveEntry[] = []
  let inWarningBlock = false

  for (const line of lines) {
    if (/^dsh: warning: \d+ entr(?:y|ies) did not activate/.test(line)) {
      inWarningBlock = true
      continue
    }
    if (!inWarningBlock) continue
    if (!line.trim()) {
      inWarningBlock = false
      continue
    }
    if (/^\s+/.test(line)) {
      // Stack frame or indented detail belonging to the previous entry.
      continue
    }
    const match = /^([^\s(]+)\s+\(([^)]+)\):\s*(.+)$/.exec(line)
    if (match && match[1] && match[2] && match[3]) {
      entries.push({
        id: match[1],
        name: match[2],
        reason: match[3].trim(),
      })
    }
  }
  return entries
}

export function collectStartupLogsSync(homeDir: string): StartupLogFile[] {
  const logsDir = join(homeDir, 'logs')
  if (!existsSync(logsDir)) return []
  const files = readdirSync(logsDir)
    .filter((f) => f.startsWith('startup-') && f.endsWith('.log'))
    .toSorted()
  return files.map((name) => {
    const filePath = join(logsDir, name)
    return {
      name,
      path: filePath,
      content: readFileSync(filePath, 'utf8'),
    }
  })
}

async function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<ShutdownResult | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exitCode: child.exitCode, signal: child.signalCode }
  }
  return await new Promise<ShutdownResult | null>((resolvePromise) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolvePromise(null)
    }, timeoutMs)
    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer)
      resolvePromise({ exitCode, signal })
    }
    child.once('exit', onExit)
  })
}

async function shutdownChild(
  child: ChildProcess,
  options: ShutdownOptions = {},
): Promise<ShutdownResult> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exitCode: child.exitCode, signal: child.signalCode }
  }
  const signal = options.signal ?? 'SIGINT'
  const timeoutMs = options.timeoutMs ?? 8_000

  child.kill(signal)
  const first = await waitForChildExit(child, timeoutMs)
  if (first) return first

  child.kill('SIGTERM')
  const second = await waitForChildExit(child, 3_000)
  if (second) return second

  child.kill('SIGKILL')
  const final = await waitForChildExit(child, 2_000)
  return final ?? { exitCode: child.exitCode, signal: child.signalCode }
}

export class IsolatedDshHost {
  readonly cliPath: string
  readonly homeDir: string
  readonly profile: string
  readonly env: NodeJS.ProcessEnv
  private readonly keep: boolean
  private readonly activeProcesses = new Set<BootedDshProcess>()

  constructor(params: {
    cliPath: string
    homeDir: string
    profile: string
    env: NodeJS.ProcessEnv
    keep: boolean
  }) {
    this.cliPath = params.cliPath
    this.homeDir = params.homeDir
    this.profile = params.profile
    this.env = params.env
    this.keep = params.keep
  }

  async exec(
    args: string[],
    options: { timeoutMs?: number; extraEnv?: Record<string, string> } = {},
  ): Promise<ExecResult> {
    const env = options.extraEnv ? { ...this.env, ...options.extraEnv } : this.env
    const { stdout, stderr } = await execFileAsync(this.cliPath, args, {
      env,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 10 * 1024 * 1024,
      encoding: 'utf8',
    })
    return { stdout, stderr, exitCode: 0 }
  }

  async pluginCommand(
    pnpmArgs: string[],
    options: { profile?: string; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    const profile = options.profile ?? this.profile
    return await this.exec(
      ['plugin', '--profile', profile, ...pnpmArgs],
      options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
    )
  }

  async pluginAdd(
    packageSpecs: string | string[],
    options: { profile?: string; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    const specs = Array.isArray(packageSpecs) ? packageSpecs : [packageSpecs]
    if (specs.length === 0) {
      throw new Error('pluginAdd requires at least one package path or specifier.')
    }
    return await this.pluginCommand(['add', ...specs], options)
  }

  async dumpConfig(
    options: {
      profile?: string
      defaultOnly?: boolean
      patches?: string[]
      timeoutMs?: number
    } = {},
  ): Promise<DumpConfigResult> {
    const profile = options.profile ?? this.profile
    const args: string[] = ['--profile', profile]
    for (const patch of options.patches ?? []) {
      args.push('--patch', patch)
    }
    args.push(options.defaultOnly ? '--dump-default-config' : '--dump-config')
    const res = await this.exec(
      args,
      options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
    )
    return {
      raw: res.stdout,
      stderr: res.stderr,
      entries: parseDumpConfigYaml(res.stdout),
    }
  }

  collectStartupLogs(): StartupLogFile[] {
    return collectStartupLogsSync(this.homeDir)
  }

  async boot(options: BootOptions = {}): Promise<BootedDshProcess> {
    const profile = options.profile ?? this.profile
    const args: string[] = ['--profile', profile]
    for (const patch of options.patches ?? []) {
      args.push('--patch', patch)
    }
    const appArgs = options.appArgs ?? (profile === 'web' ? ['--no-open', '--port', '0'] : [])
    args.push(...appArgs)

    const readyPattern =
      options.readyPattern ?? (profile === 'web' ? /dsh web:\s+(https?:\/\/\S+)/ : null)
    const readyStream = options.readyStream ?? 'stdout'
    const timeoutMs = options.timeoutMs ?? 20_000
    const env = options.extraEnv ? { ...this.env, ...options.extraEnv } : this.env

    const child = spawn(this.cliPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdoutBuf = ''
    let stderrBuf = ''
    let readyMatch: RegExpExecArray | null = null
    let running = true

    const readyPromise = new Promise<'ready' | 'exited' | 'timeout'>((resolvePromise) => {
      let settled = false
      const finish = (outcome: 'ready' | 'exited' | 'timeout') => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(outcome)
      }

      const timer = setTimeout(() => finish('timeout'), timeoutMs)

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk
        if (readyPattern && readyStream === 'stdout') {
          const m = readyPattern.exec(stdoutBuf)
          if (m) {
            readyMatch = m
            finish('ready')
          }
        }
      })

      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderrBuf += chunk
        if (readyPattern && readyStream === 'stderr') {
          const m = readyPattern.exec(stderrBuf)
          if (m) {
            readyMatch = m
            finish('ready')
          }
        }
      })

      child.once('exit', () => {
        running = false
        finish('exited')
      })

      child.once('error', () => {
        running = false
        finish('exited')
      })
    })

    const outcome = await readyPromise
    // Give stderr a brief tick to flush any activation warnings emitted right alongside the ready line.
    if (outcome === 'ready') {
      await new Promise((r) => setTimeout(r, 100))
    }

    const inactiveEntries = parseInactiveWarnings(stderrBuf)
    const startupLogs = this.collectStartupLogs()
    const exitCode = child.exitCode

    const rawUrl = readyMatch?.[1] ?? null
    let baseUrl: string | null = null
    let token: string | null = null
    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl)
        baseUrl = parsed.origin
        token = parsed.searchParams.get('token')
      } catch {
        baseUrl = null
        token = null
      }
    }

    const ok =
      outcome === 'ready' &&
      inactiveEntries.length === 0 &&
      startupLogs.length === 0 &&
      exitCode === null

    const activation: ActivationReport = {
      ok,
      inactiveEntries,
      startupLogs,
      exitCode,
    }

    const handle: BootedDshProcess = {
      pid: child.pid,
      profile,
      url: rawUrl,
      baseUrl,
      token,
      activation,
      stdout: () => stdoutBuf,
      stderr: () => stderrBuf,
      isRunning: () => running && child.exitCode === null && child.signalCode === null,
      shutdown: async (shutdownOpts?: ShutdownOptions) => {
        const res = await shutdownChild(child, shutdownOpts)
        running = false
        this.activeProcesses.delete(handle)
        return res
      },
    }

    this.activeProcesses.add(handle)

    if (!ok && !options.allowActivationFailure) {
      await handle.shutdown()
      const detail =
        outcome === 'timeout'
          ? `timed out after ${timeoutMs}ms waiting for readiness`
          : outcome === 'exited'
            ? `exited early with code ${String(exitCode)} (${startupLogs.length} startup log(s))`
            : `${inactiveEntries.length} inactive plugin(s): ${inactiveEntries.map((e) => `${e.id}: ${e.reason}`).join('; ')}`
      throw new DshActivationError(
        `DSH profile "${profile}" failed clean activation: ${detail}`,
        activation,
        stdoutBuf,
        stderrBuf,
      )
    }

    return handle
  }

  async cleanup(): Promise<void> {
    for (const proc of Array.from(this.activeProcesses)) {
      await proc.shutdown()
    }
    this.activeProcesses.clear()
    if (!this.keep && process.env.KEEP_DSH_TMP !== '1') {
      await rm(this.homeDir, { recursive: true, force: true })
    }
  }
}

export async function createIsolatedDshHost(
  options: CreateIsolatedDshHostOptions = {},
): Promise<IsolatedDshHost> {
  const cliPath = resolveDshCli({
    ...(options.cliPath !== undefined ? { cliPath: options.cliPath } : {}),
    ...(options.appPath !== undefined ? { appPath: options.appPath } : {}),
  })
  const baseDir = resolve(options.baseDir ?? DEFAULT_TMP_BASE)
  mkdirSync(baseDir, { recursive: true })
  const prefix = options.prefix ?? 'dsh-host'
  const homeDir = await mkdtemp(join(baseDir, `${prefix}-`))
  const env = buildIsolatedEnv(homeDir, {
    ...(options.credentialsEnv !== undefined ? { credentialsEnv: options.credentialsEnv } : {}),
    ...(options.extraEnv !== undefined ? { extraEnv: options.extraEnv } : {}),
  })

  return new IsolatedDshHost({
    cliPath,
    homeDir,
    profile: options.profile ?? 'web',
    env,
    keep: options.keep ?? false,
  })
}
