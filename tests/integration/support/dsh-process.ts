/**
 * Spawning, readiness detection, activation auditing, and graceful shutdown for a `dsh` process.
 *
 * Escalates shutdown `SIGINT -> SIGTERM -> SIGKILL` so no orphan host process leaks after tests.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { parseInactiveWarnings, type InactiveEntry } from './dsh-config.js'
import { collectStartupLogsSync, type StartupLogFile } from './dsh-env.js'
import { DshActivationError } from './errors.js'

const DEFAULT_BOOT_TIMEOUT_MS = 20_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8_000
const STDERR_FLUSH_GRACE_MS = 100

/** Activation outcome captured once a booted profile reaches readiness or exits. */
export interface ActivationReport {
  /** True only when ready, zero inactive plugins, zero startup logs, and still running. */
  ok: boolean
  /** Optional plugins reported inactive on stderr. */
  inactiveEntries: InactiveEntry[]
  /** Fatal diagnostic logs written under `$DSH_HOME/logs/startup-*.log`. */
  startupLogs: StartupLogFile[]
  /** Child exit code if the process exited before readiness, otherwise `null`. */
  exitCode: number | null
}

/** Options for booting a DSH profile via `host.boot()`. */
export interface BootOptions {
  /** Profile name override; defaults to the host's configured profile. */
  profile?: string
  /** Repeatable `--patch <path>` overlays applied after the profile layer. */
  patches?: string[]
  /** App arguments after launcher flags; defaults to `['--no-open', '--port', '0']` for `web`. */
  appArgs?: string[]
  /** Regex matched against `readyStream` to detect readiness. */
  readyPattern?: RegExp
  /** Stream inspected for `readyPattern`; defaults to `'stdout'`. */
  readyStream?: 'stdout' | 'stderr'
  /** Timeout in milliseconds waiting for readiness or early exit; defaults to `20_000`. */
  timeoutMs?: number
  /** When `true`, returns the handle on activation failure instead of throwing `DshActivationError`. */
  allowActivationFailure?: boolean
  /** Extra env overrides scoped to this boot invocation. */
  extraEnv?: Record<string, string>
}

/** Options for shutting down a booted DSH child process. */
export interface ShutdownOptions {
  /** Initial signal sent to trigger Cordis disposal; defaults to `'SIGINT'`. */
  signal?: NodeJS.Signals
  /** Milliseconds to wait after the initial signal before escalating; defaults to `8_000`. */
  timeoutMs?: number
}

/** Exit metadata returned by `shutdown()`. */
export interface ShutdownResult {
  /** Process exit code, or `null` when terminated by signal. */
  exitCode: number | null
  /** Terminating signal, or `null` when exited with a status code. */
  signal: NodeJS.Signals | null
}

/** Live handle to a spawned `dsh` process with activation status and clean shutdown. */
export interface BootedDshProcess {
  /** OS process id, or `undefined` if spawning failed. */
  readonly pid: number | undefined
  /** Profile name that was booted. */
  readonly profile: string
  /** Full URL printed by `dsh web` (including `?token=...` when present), or `null`. */
  readonly url: string | null
  /** Origin URL without query token (e.g. `http://127.0.0.1:54321`), or `null`. */
  readonly baseUrl: string | null
  /** Auth token extracted from `?token=...`, or `null`. */
  readonly token: string | null
  /** Activation audit captured at readiness or early exit. */
  readonly activation: ActivationReport
  /** Returns accumulated stdout text. */
  readonly stdout: () => string
  /** Returns accumulated stderr text. */
  readonly stderr: () => string
  /** Returns `true` while the child process has not yet exited. */
  readonly isRunning: () => boolean
  /** Gracefully stops the process and waits for exit. */
  shutdown(options?: ShutdownOptions): Promise<ShutdownResult>
}

type BootOutcome =
  | { kind: 'ready'; match: RegExpExecArray }
  | { kind: 'exited' }
  | { kind: 'timeout' }

interface BootParams {
  cliPath: string
  homeDir: string
  profile: string
  env: NodeJS.ProcessEnv
  options: BootOptions
  onShutdown: (handle: BootedDshProcess) => void
}

function buildBootArgs(profile: string, options: BootOptions): string[] {
  const args: string[] = ['--profile', profile]
  for (const patch of options.patches ?? []) {
    args.push('--patch', patch)
  }
  const appArgs = options.appArgs ?? (profile === 'web' ? ['--no-open', '--port', '0'] : [])
  args.push(...appArgs)
  return args
}

function parseReadyUrl(rawUrl: string | null): { baseUrl: string | null; token: string | null } {
  if (!rawUrl) return { baseUrl: null, token: null }
  try {
    const parsed = new URL(rawUrl)
    return { baseUrl: parsed.origin, token: parsed.searchParams.get('token') }
  } catch {
    // Non-URL readiness matches (custom profiles) leave baseUrl and token as null.
    return { baseUrl: null, token: null }
  }
}

async function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<ShutdownResult | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exitCode: child.exitCode, signal: child.signalCode }
  }
  return await new Promise<ShutdownResult | null>((resolvePromise) => {
    const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer)
      resolvePromise({ exitCode, signal })
    }
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolvePromise(null)
    }, timeoutMs)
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
  child.kill(options.signal ?? 'SIGINT')
  const first = await waitForChildExit(child, options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS)
  if (first) return first

  child.kill('SIGTERM')
  const second = await waitForChildExit(child, 3_000)
  if (second) return second

  child.kill('SIGKILL')
  const final = await waitForChildExit(child, 2_000)
  return final ?? { exitCode: child.exitCode, signal: child.signalCode }
}

function waitForBootOutcome(
  child: ChildProcess,
  readyPattern: RegExp | null,
  readyStream: 'stdout' | 'stderr',
  timeoutMs: number,
  buffers: { stdout: string; stderr: string },
): Promise<BootOutcome> {
  return new Promise<BootOutcome>((resolvePromise) => {
    let settled = false
    const finish = (outcome: BootOutcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(outcome)
    }
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
    const onChunk = (stream: 'stdout' | 'stderr') => (chunk: string) => {
      buffers[stream] += chunk
      if (readyPattern && readyStream === stream) {
        const match = readyPattern.exec(buffers[stream])
        if (match) finish({ kind: 'ready', match })
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', onChunk('stdout'))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', onChunk('stderr'))
    child.once('exit', () => finish({ kind: 'exited' }))
    child.once('error', () => finish({ kind: 'exited' }))
  })
}

function describeFailure(
  profile: string,
  outcome: BootOutcome,
  timeoutMs: number,
  activation: ActivationReport,
): string {
  if (outcome.kind === 'timeout') {
    return `DSH profile "${profile}" failed clean activation: timed out after ${timeoutMs}ms waiting for readiness`
  }
  if (outcome.kind === 'exited') {
    return `DSH profile "${profile}" failed clean activation: exited early with code ${String(activation.exitCode)} (${activation.startupLogs.length} startup log(s))`
  }
  const summary = activation.inactiveEntries.map((e) => `${e.id}: ${e.reason}`).join('; ')
  return `DSH profile "${profile}" failed clean activation: ${activation.inactiveEntries.length} inactive plugin(s): ${summary}`
}

/** Spawns `dsh`, waits for readiness or exit, audits activation, and returns a managed process handle. */
export async function bootDshProcess(params: BootParams): Promise<BootedDshProcess> {
  const { cliPath, homeDir, profile, options, onShutdown } = params
  const args = buildBootArgs(profile, options)
  const readyPattern = options.readyPattern ?? (profile === 'web' ? /dsh web:\s+(https?:\/\/\S+)/ : null)
  const readyStream = options.readyStream ?? 'stdout'
  const timeoutMs = options.timeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS
  const env = options.extraEnv ? { ...params.env, ...options.extraEnv } : params.env

  const child = spawn(cliPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const buffers = { stdout: '', stderr: '' }
  const outcome = await waitForBootOutcome(child, readyPattern, readyStream, timeoutMs, buffers)
  if (outcome.kind === 'ready') {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, STDERR_FLUSH_GRACE_MS))
  }

  const inactiveEntries = parseInactiveWarnings(buffers.stderr)
  const startupLogs = collectStartupLogsSync(homeDir)
  const exitCode = child.exitCode
  const ok =
    outcome.kind === 'ready' &&
    inactiveEntries.length === 0 &&
    startupLogs.length === 0 &&
    exitCode === null
  const activation: ActivationReport = { ok, inactiveEntries, startupLogs, exitCode }
  const rawUrl = outcome.kind === 'ready' ? (outcome.match[1] ?? null) : null
  const { baseUrl, token } = parseReadyUrl(rawUrl)

  const handle: BootedDshProcess = {
    pid: child.pid,
    profile,
    url: rawUrl,
    baseUrl,
    token,
    activation,
    stdout: () => buffers.stdout,
    stderr: () => buffers.stderr,
    isRunning: () => child.exitCode === null && child.signalCode === null,
    shutdown: async (shutdownOpts?: ShutdownOptions) => {
      try {
        return await shutdownChild(child, shutdownOpts)
      } finally {
        onShutdown(handle)
      }
    },
  }

  if (!ok && !options.allowActivationFailure) {
    await handle.shutdown()
    throw new DshActivationError(
      describeFailure(profile, outcome, timeoutMs, activation),
      activation,
      buffers.stdout,
      buffers.stderr,
    )
  }
  return handle
}
