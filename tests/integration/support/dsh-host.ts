/**
 * High-level isolated DSH host controller shared by all integration test suites.
 *
 * Wraps a temporary `DSH_HOME` under `artifacts/tmp/`, validates the temp root before creation,
 * enforces allowlist env on every spawn, and guarantees deterministic child/temp cleanup.
 */
import { execFile } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parseDumpConfigYaml, type DumpConfigResult } from './dsh-config.js'
import {
  assertNotOwnerDshHome,
  buildIsolatedEnv,
  collectStartupLogsSync,
  mergeIsolatedChildEnv,
  resolveDshCli,
  type StartupLogFile,
} from './dsh-env.js'
import {
  bootDshProcess,
  type BootedDshProcess,
  type BootOptions,
  type BootProcessDeps,
} from './dsh-process.js'
import { DshArgumentError } from './errors.js'

const execFileAsync = promisify(execFile)
const REPO_ROOT = join(import.meta.dirname, '../../..')
const DEFAULT_TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')
const DEFAULT_EXEC_TIMEOUT_MS = 60_000
const MAX_EXEC_BUFFER_BYTES = 10 * 1024 * 1024

/** Output returned by one-shot `dsh` CLI commands (`plugin`, `--dump-config`, etc.). */
export interface ExecResult {
  /** Standard output decoded as UTF-8. */
  readonly stdout: string
  /** Standard error decoded as UTF-8. */
  readonly stderr: string
  /** Process exit status (always `0` on resolved promises). */
  readonly exitCode: number
}

/** Options for creating an isolated DSH host workspace under `artifacts/tmp/`. */
export interface CreateIsolatedDshHostOptions {
  /** Explicit `dsh` CLI path; overrides `DSH_CLI`. */
  cliPath?: string
  /** Explicit `.app` bundle path when `cliPath` and `DSH_CLI` are unset. */
  appPath?: string
  /** Default profile name used by helper methods; defaults to `'web'`. */
  profile?: string
  /** Directory prefix under `baseDir`; defaults to `'dsh-host'`. */
  prefix?: string
  /** Parent directory for temp homes; defaults to `<repo>/artifacts/tmp`. */
  baseDir?: string
  /** Opt-in credentials; never copied from `~/.dsh` or implicitly inherited. */
  credentialsEnv?: Record<string, string>
  /** Extra non-credential env vars merged into child processes. */
  extraEnv?: Record<string, string>
  /** Retain `homeDir` on `cleanup()` (also honored when `KEEP_DSH_TMP=1`). */
  keep?: boolean
  /** Optional injected boot dependencies for deterministic unit tests. */
  bootDeps?: BootProcessDeps
}

/** Manages one isolated `DSH_HOME` directory and any `dsh` processes spawned inside it. */
export class IsolatedDshHost {
  /** Absolute path to the resolved pinned `dsh` binary. */
  readonly cliPath: string
  /** Absolute path to the temporary isolated `DSH_HOME` directory. */
  readonly homeDir: string
  /** Default profile name for commands and boots. */
  readonly profile: string
  /** Frozen allowlist child-process environment with `DSH_HOME` bound to `homeDir`. */
  readonly env: Readonly<NodeJS.ProcessEnv>
  private readonly keep: boolean
  private readonly bootDeps: BootProcessDeps | undefined
  private readonly activeProcesses = new Set<BootedDshProcess>()

  constructor(params: {
    cliPath: string
    homeDir: string
    profile: string
    env: Readonly<NodeJS.ProcessEnv>
    keep: boolean
    bootDeps?: BootProcessDeps
  }) {
    this.cliPath = params.cliPath
    this.homeDir = params.homeDir
    this.profile = params.profile
    this.env = Object.freeze({ ...params.env })
    this.keep = params.keep
    this.bootDeps = params.bootDeps
  }

  /** Runs a one-shot `dsh` command inside the isolated `DSH_HOME`; rejects reserved env overrides. */
  async exec(
    args: string[],
    options: { timeoutMs?: number; extraEnv?: Record<string, string> } = {},
  ): Promise<ExecResult> {
    const env = mergeIsolatedChildEnv(this.env, options.extraEnv)
    const { stdout, stderr } = await execFileAsync(this.cliPath, args, {
      env,
      timeout: options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      maxBuffer: MAX_EXEC_BUFFER_BYTES,
      encoding: 'utf8',
    })
    return { stdout, stderr, exitCode: 0 }
  }

  /** Forwards pnpm arguments to `dsh plugin --profile <profile> ...`. */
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

  /** Installs one or more local paths or package specs into the profile via `dsh plugin add`. */
  async pluginAdd(
    packageSpecs: string | string[],
    options: { profile?: string; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    const specs = Array.isArray(packageSpecs) ? packageSpecs : [packageSpecs]
    if (specs.length === 0) {
      throw new DshArgumentError('pluginAdd requires at least one package path or specifier.')
    }
    return await this.pluginCommand(['add', ...specs], options)
  }

  /** Runs `--dump-config` (or `--dump-default-config`) and returns raw YAML plus parsed entries. */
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
    return { raw: res.stdout, stderr: res.stderr, entries: parseDumpConfigYaml(res.stdout) }
  }

  /** Reads all `$DSH_HOME/logs/startup-*.log` files currently present in this isolated home. */
  collectStartupLogs(): StartupLogFile[] {
    return collectStartupLogsSync(this.homeDir)
  }

  /** Boots the profile, waits for readiness, audits activation, and tracks the child for cleanup. */
  async boot(options: BootOptions = {}): Promise<BootedDshProcess> {
    const handle = await bootDshProcess({
      cliPath: this.cliPath,
      homeDir: this.homeDir,
      profile: options.profile ?? this.profile,
      env: this.env,
      options,
      onShutdown: (proc) => {
        this.activeProcesses.delete(proc)
      },
      ...(this.bootDeps !== undefined ? { deps: this.bootDeps } : {}),
    })
    this.activeProcesses.add(handle)
    return handle
  }

  /** Shuts down all still-running child processes and removes `homeDir` unless kept. */
  async cleanup(): Promise<void> {
    try {
      for (const proc of Array.from(this.activeProcesses)) {
        await proc.shutdown()
      }
      this.activeProcesses.clear()
    } finally {
      if (!this.keep && process.env.KEEP_DSH_TMP !== '1') {
        await rm(this.homeDir, { recursive: true, force: true })
      }
    }
  }
}

/** Validates the temp root, creates a fresh isolated `DSH_HOME` under `artifacts/tmp/`, and returns its controller. */
export async function createIsolatedDshHost(
  options: CreateIsolatedDshHostOptions = {},
): Promise<IsolatedDshHost> {
  const cliPath = resolveDshCli({
    ...(options.cliPath !== undefined ? { cliPath: options.cliPath } : {}),
    ...(options.appPath !== undefined ? { appPath: options.appPath } : {}),
  })
  const realBaseDir = assertNotOwnerDshHome(options.baseDir ?? DEFAULT_TMP_BASE)
  mkdirSync(realBaseDir, { recursive: true })
  const homeDir = await mkdtemp(join(realBaseDir, `${options.prefix ?? 'dsh-host'}-`))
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
    ...(options.bootDeps !== undefined ? { bootDeps: options.bootDeps } : {}),
  })
}
