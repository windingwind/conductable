/**
 * Spawning, readiness detection, activation auditing, and graceful shutdown for a `dsh` process.
 *
 * Guards child ownership from spawn through handoff, compares startup logs per boot, checks both
 * `exitCode` and `signalCode`, and escalates shutdown `SIGTERM -> second SIGTERM (force exit) -> SIGKILL`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseInactiveWarnings, type InactiveEntry } from './dsh-config.js'
import {
  collectStartupLogsSync,
  listStartupLogNamesSync,
  mergeIsolatedChildEnv,
  type StartupLogFile,
} from './dsh-env.js'
import { DshActivationError, type ActivationErrorSummary } from './errors.js'

const DEFAULT_BOOT_TIMEOUT_MS = 30_000
/**
 * Default grace after the initial shutdown signal before escalating.
 * Sized from the serial macOS measurement (~3.8s for one `dsh --profile web` to close
 * FSEvents handles and exit 0) plus margin so genuine shutdown regressions still fail fast.
 */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000
const SECOND_SIGNAL_TIMEOUT_MS = 5_000
/** Grace window after readiness output for concurrent stderr activation warnings (A-L4-02). */
const STDERR_FLUSH_GRACE_MS = 100

/** Activation outcome captured once a booted profile reaches readiness or exits. */
export interface ActivationReport {
  /** True only when ready, zero inactive plugins, zero new startup logs, and still running. */
  readonly ok: boolean
  /** Optional plugins reported inactive on stderr. */
  readonly inactiveEntries: readonly InactiveEntry[]
  /** Fatal diagnostic logs newly created under `$DSH_HOME/logs/startup-*.log` during this boot. */
  readonly startupLogs: readonly StartupLogFile[]
  /** Child exit code if the process exited before audit, otherwise `null`. */
  readonly exitCode: number | null
  /** Terminating signal if the process was signalled before audit, otherwise `null`. */
  readonly signal: NodeJS.Signals | null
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
  /** When `true`, ignores `readyPattern` and waits explicitly for process exit within `timeoutMs`. */
  expectExit?: boolean
  /** Timeout in milliseconds waiting for readiness or exit; defaults to `30_000`. */
  timeoutMs?: number
  /** When `true`, returns the handle on activation failure instead of throwing `DshActivationError`. */
  allowActivationFailure?: boolean
  /** Extra non-reserved env overrides scoped to this boot invocation. */
  extraEnv?: Record<string, string>
  /**
   * Keep DSH's `hmr` file watcher enabled on this boot. Defaults to `false`, which prepends a
   * documented `- id: hmr / disabled: true` patch (same as DSH's own `headless`/`sdk-app` bundles)
   * to avoid unnecessary macOS `uv__fsevents_close` teardown latency on isolated test hosts.
   */
  enableHmr?: boolean
}

/** Options for shutting down a booted DSH child process. */
export interface ShutdownOptions {
  /** Initial signal sent to trigger Cordis disposal; defaults to `'SIGTERM'`. */
  signal?: NodeJS.Signals
  /** Milliseconds to wait after the initial signal before escalating; defaults to `15_000`. */
  timeoutMs?: number
}

/** Phase at which a booted child exited during `shutdown()`. */
export type ShutdownPhase = 'already-exited' | 'first-signal' | 'second-signal' | 'sigkill'

/** Exit metadata returned by `shutdown()`. */
export interface ShutdownResult {
  /** Process exit code, or `null` when terminated by signal. */
  readonly exitCode: number | null
  /** Terminating signal, or `null` when exited with a status code. */
  readonly signal: NodeJS.Signals | null
  /** Wall-clock milliseconds spent waiting for exit during `shutdown()`. */
  readonly elapsedMs: number
  /** Escalation phase that terminated the child process. */
  readonly phase: ShutdownPhase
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

/** Injected I/O dependencies for deterministic testing of `bootDshProcess`. */
export interface BootProcessDeps {
  /** Startup log name lister; defaults to `listStartupLogNamesSync`. */
  readonly listStartupLogs?: (homeDir: string) => string[]
  /** Startup log reader; defaults to `collectStartupLogsSync`. */
  readonly collectStartupLogs?: (
    homeDir: string,
    excludeNames?: ReadonlySet<string>,
  ) => StartupLogFile[]
  /** Grace delay after readiness before auditing stderr; defaults to `100` ms. */
  readonly stderrFlushGraceMs?: number
}

type BootOutcome =
  | { readonly kind: 'ready'; readonly match: RegExpExecArray }
  | { readonly kind: 'exited' }
  | { readonly kind: 'timeout' }

interface BootParams {
  readonly cliPath: string
  readonly homeDir: string
  readonly profile: string
  readonly env: Readonly<NodeJS.ProcessEnv>
  readonly options: BootOptions
  readonly onShutdown: (handle: BootedDshProcess) => void
  readonly deps?: BootProcessDeps
}

const NO_HMR_PATCH_FILENAME = '.conductable-no-hmr.patch.yml'
const NO_HMR_PATCH_YAML = '- id: hmr\n  disabled: true\n'

function ensureNoHmrPatch(homeDir: string): string | null {
  if (!existsSync(homeDir)) return null
  const patchPath = join(homeDir, NO_HMR_PATCH_FILENAME)
  writeFileSync(patchPath, NO_HMR_PATCH_YAML, 'utf8')
  return patchPath
}

function buildBootArgs(profile: string, options: BootOptions, noHmrPatchPath: string | null): string[] {
  const args: string[] = ['--profile', profile]
  if (noHmrPatchPath) {
    args.push('--patch', noHmrPatchPath)
  }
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
): Promise<{ readonly exitCode: number | null; readonly signal: NodeJS.Signals | null } | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exitCode: child.exitCode, signal: child.signalCode }
  }
  return await new Promise<{ readonly exitCode: number | null; readonly signal: NodeJS.Signals | null } | null>(
    (resolvePromise) => {
      const onExit = (exitCode: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timer)
        resolvePromise({ exitCode, signal })
      }
      const timer = setTimeout(() => {
        child.off('exit', onExit)
        resolvePromise(null)
      }, timeoutMs)
      child.once('exit', onExit)
    },
  )
}

async function shutdownChild(
  child: ChildProcess,
  options: ShutdownOptions = {},
): Promise<ShutdownResult> {
  const startedAt = Date.now()
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exitCode: child.exitCode, signal: child.signalCode, elapsedMs: 0, phase: 'already-exited' }
  }
  const initialSignal = options.signal ?? 'SIGTERM'
  child.kill(initialSignal)
  const first = await waitForChildExit(child, options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS)
  if (first) return { ...first, elapsedMs: Date.now() - startedAt, phase: 'first-signal' }

  // DSH treats a second SIGTERM/SIGINT as an immediate force-exit request with the same exit code.
  child.kill(initialSignal)
  const second = await waitForChildExit(child, SECOND_SIGNAL_TIMEOUT_MS)
  if (second) return { ...second, elapsedMs: Date.now() - startedAt, phase: 'second-signal' }

  child.kill('SIGKILL')
  const final = await waitForChildExit(child, 2_000)
  return {
    exitCode: final?.exitCode ?? child.exitCode,
    signal: final?.signal ?? child.signalCode,
    elapsedMs: Date.now() - startedAt,
    phase: 'sigkill',
  }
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

function buildErrorSummary(
  profile: string,
  outcome: BootOutcome,
  activation: ActivationReport,
): ActivationErrorSummary {
  return {
    profile,
    outcomeKind: outcome.kind,
    exitCode: activation.exitCode,
    signal: activation.signal,
    inactiveCount: activation.inactiveEntries.length,
    inactivePlugins: activation.inactiveEntries.map((e) => ({ id: e.id, name: e.name })),
    startupLogNames: activation.startupLogs.map((l) => l.name),
    startupLogPaths: activation.startupLogs.map((l) => l.path),
  }
}

function formatSafeFailureMessage(
  summary: ActivationErrorSummary,
  timeoutMs: number,
): string {
  if (summary.outcomeKind === 'timeout') {
    return `DSH profile "${summary.profile}" failed clean activation: timed out after ${timeoutMs}ms`
  }
  if (summary.exitCode !== null || summary.signal !== null) {
    const why = summary.signal ? `signal ${summary.signal}` : `exit code ${String(summary.exitCode)}`
    const logs = summary.startupLogNames.length > 0 ? ` (${summary.startupLogNames.join(', ')})` : ''
    return `DSH profile "${summary.profile}" failed clean activation: terminated with ${why}${logs}`
  }
  const ids = summary.inactivePlugins.map((p) => p.id).join(', ')
  return `DSH profile "${summary.profile}" failed clean activation: ${summary.inactiveCount} inactive plugin(s) [${ids}]`
}

function createBootHandle(
  child: ChildProcess,
  profile: string,
  outcome: BootOutcome,
  activation: ActivationReport,
  buffers: { stdout: string; stderr: string },
  onShutdown: (handle: BootedDshProcess) => void,
): BootedDshProcess {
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
  return handle
}

function auditActivation(
  child: ChildProcess,
  outcome: BootOutcome,
  stderr: string,
  startupLogs: readonly StartupLogFile[],
): ActivationReport {
  const inactiveEntries = parseInactiveWarnings(stderr)
  const exitCode = child.exitCode
  const signal = child.signalCode
  const ok =
    outcome.kind === 'ready' &&
    inactiveEntries.length === 0 &&
    startupLogs.length === 0 &&
    exitCode === null &&
    signal === null
  return { ok, inactiveEntries, startupLogs, exitCode, signal }
}

/** Spawns `dsh`, waits for readiness or exit, audits activation per boot, and guards child cleanup. */
export async function bootDshProcess(params: BootParams): Promise<BootedDshProcess> {
  const { cliPath, homeDir, profile, options, onShutdown, deps } = params
  const env = mergeIsolatedChildEnv(params.env, options.extraEnv)
  const priorLogs = new Set((deps?.listStartupLogs ?? listStartupLogNamesSync)(homeDir))
  const readyPattern = options.expectExit
    ? null
    : (options.readyPattern ?? (profile === 'web' ? /dsh web:\s+(https?:\/\/\S+)/ : null))
  const timeoutMs = options.timeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS
  const graceMs = deps?.stderrFlushGraceMs ?? STDERR_FLUSH_GRACE_MS

  const noHmrPatchPath = options.enableHmr === true ? null : ensureNoHmrPatch(homeDir)
  const child = spawn(cliPath, buildBootArgs(profile, options, noHmrPatchPath), {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const buffers = { stdout: '', stderr: '' }
  let handedOff = false
  try {
    const outcome = await waitForBootOutcome(child, readyPattern, options.readyStream ?? 'stdout', timeoutMs, buffers)
    if (outcome.kind === 'ready' && graceMs > 0) {
      await new Promise((r) => setTimeout(r, graceMs))
    }
    const startupLogs = (deps?.collectStartupLogs ?? collectStartupLogsSync)(homeDir, priorLogs)
    const activation = auditActivation(child, outcome, buffers.stderr, startupLogs)
    const handle = createBootHandle(child, profile, outcome, activation, buffers, onShutdown)
    if (!activation.ok && !options.allowActivationFailure) {
      const summary = buildErrorSummary(profile, outcome, activation)
      throw new DshActivationError(formatSafeFailureMessage(summary, timeoutMs), summary)
    }
    handedOff = true
    return handle
  } finally {
    if (!handedOff) await shutdownChild(child)
  }
}
