/**
 * Pinned DSH CLI resolution, allowlist-based isolated `DSH_HOME` env construction, and log reading.
 *
 * Enforces isolation rules (AGENTS.md §Setup and isolation; A-06): validates real paths against
 * `~/.dsh`, builds child env from a strict allowlist, and rejects reserved `DSH_*` overrides.
 */
import { execFileSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { DshArgumentError } from './errors.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const DEFAULT_TMP_BASE = join(REPO_ROOT, 'artifacts', 'tmp')
const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'

/** Baseline OS/runtime env vars permitted in isolated child processes; all credentials are excluded. */
const SAFE_AMBIENT_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TZ',
  'SYSTEMROOT',
  'COMSPEC',
  'NODE_OPTIONS',
  'COREPACK_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
] as const

/** Reserved variables that callers may not override via `extraEnv` or `credentialsEnv`. */
const RESERVED_ENV_KEYS = new Set(['DSH_HOME', 'DSH_APP', 'DSH_CLI'])

/** Options for locating the pinned `dsh` CLI executable. */
export interface ResolveDshCliOptions {
  /** Explicit `dsh` binary path; takes precedence over `DSH_CLI` and `appPath`. */
  cliPath?: string
  /** Override for the `.app` bundle path when `cliPath` and `DSH_CLI` are unset. */
  appPath?: string
}

/** Options for constructing a sanitized child-process environment. */
export interface BuildIsolatedEnvOptions {
  /** Base environment to read allowlisted OS vars from; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv
  /** Opt-in credential env vars for model-calling or remote tests. */
  credentialsEnv?: Record<string, string>
  /** Additional non-credential env vars merged into the child environment. */
  extraEnv?: Record<string, string>
}

/** Contents of a `$DSH_HOME/logs/startup-*.log` diagnostic file. */
export interface StartupLogFile {
  /** Absolute path to the log file on disk. */
  readonly path: string
  /** Basename of the log file (e.g. `startup-2026-...log`). */
  readonly name: string
  /** Raw UTF-8 text of the startup diagnostic report. */
  readonly content: string
}

function isDanglingSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    // ENOENT / ENOTDIR means no symlink entry exists at this path; safe to walk up.
    return false
  }
}

/** Resolves the real filesystem path of `target`; rejects dangling symlinks with `DshArgumentError`. */
export function resolveRealPath(target: string): string {
  const abs = resolve(target)
  const suffix: string[] = []
  let current = abs
  while (!existsSync(current)) {
    if (isDanglingSymlink(current)) {
      throw new DshArgumentError(`Refusing unresolved symlink "${current}" for isolated DSH path.`)
    }
    const parent = dirname(current)
    if (parent === current) return abs
    suffix.unshift(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)))
    current = parent
  }
  const realBase = realpathSync(current)
  return suffix.length > 0 ? join(realBase, ...suffix) : realBase
}

/** Throws `DshArgumentError` if `candidatePath` (including via symlink) targets `~/.dsh`. */
export function assertNotOwnerDshHome(candidatePath: string): string {
  const realTarget = resolveRealPath(candidatePath)
  const ownerReal = resolveRealPath(join(homedir(), '.dsh'))
  if (realTarget === ownerReal || realTarget.startsWith(ownerReal + sep)) {
    throw new DshArgumentError(`Refusing to use owner DSH home "${candidatePath}" for isolated tests.`)
  }
  return realTarget
}

/** Throws `DshArgumentError` if `overrides` tries to set reserved `DSH_HOME`, `DSH_APP`, or `DSH_CLI`. */
export function assertNoReservedEnvOverrides(
  overrides: Readonly<Record<string, string>> | undefined,
  sourceName: string,
): void {
  if (!overrides) return
  for (const key of Object.keys(overrides)) {
    if (RESERVED_ENV_KEYS.has(key)) {
      throw new DshArgumentError(`Reserved environment variable "${key}" cannot be set via ${sourceName}.`)
    }
  }
}

/** Builds a frozen allowlist-only environment without ambient credentials or `DSH_HOME`. */
export function buildSanitizedBaseEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Readonly<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {}
  for (const key of SAFE_AMBIENT_ENV_KEYS) {
    const value = baseEnv[key]
    if (value !== undefined) env[key] = value
  }
  return Object.freeze(env)
}

/** Resolves and verifies executability of the pinned `dsh` CLI binary; throws `DshArgumentError` if missing. */
export function resolveDshCli(options: ResolveDshCliOptions = {}): string {
  const appPath = options.appPath ?? process.env.DSH_APP ?? DEFAULT_DSH_APP
  const candidate =
    options.cliPath ??
    process.env.DSH_CLI ??
    join(appPath, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')

  if (!existsSync(candidate)) {
    throw new DshArgumentError(
      `dsh CLI not found at "${candidate}". Set DSH_CLI or install the pinned DeepSeek Harness app.`,
    )
  }
  try {
    accessSync(candidate, constants.X_OK)
  } catch {
    // Non-executable binary cannot be spawned; surface a clear argument error with the path.
    throw new DshArgumentError(`dsh CLI at "${candidate}" is not executable.`)
  }
  return candidate
}

/** Returns the trimmed `--version` string reported by `dsh` using a sanitized env and temporary `DSH_HOME`. */
export function getDshVersion(cliPath?: string): string {
  const bin = resolveDshCli(cliPath !== undefined ? { cliPath } : {})
  const realBase = assertNotOwnerDshHome(DEFAULT_TMP_BASE)
  mkdirSync(realBase, { recursive: true })
  const tempHome = mkdtempSync(join(realBase, 'dsh-version-'))
  try {
    const env = buildIsolatedEnv(tempHome)
    return execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
}

/** Builds a frozen isolated `DSH_HOME` env from the safe allowlist; rejects `~/.dsh` and reserved overrides. */
export function buildIsolatedEnv(
  homeDir: string,
  options: BuildIsolatedEnvOptions = {},
): Readonly<NodeJS.ProcessEnv> {
  const realHome = assertNotOwnerDshHome(homeDir)
  assertNoReservedEnvOverrides(options.extraEnv, 'extraEnv')
  assertNoReservedEnvOverrides(options.credentialsEnv, 'credentialsEnv')

  const env: NodeJS.ProcessEnv = {
    ...buildSanitizedBaseEnv(options.baseEnv),
    // Disable outbound OTEL telemetry flush by default on isolated test hosts (callers may override via extraEnv).
    DSH_TELEMETRY_DISABLED: '1',
  }
  if (options.extraEnv) Object.assign(env, options.extraEnv)
  if (options.credentialsEnv) Object.assign(env, options.credentialsEnv)
  env.DSH_HOME = realHome
  return Object.freeze(env)
}

/** Merges per-invocation `extraEnv` onto a frozen isolated env after rejecting reserved overrides. */
export function mergeIsolatedChildEnv(
  isolatedEnv: Readonly<NodeJS.ProcessEnv>,
  extraEnv?: Record<string, string>,
): Readonly<NodeJS.ProcessEnv> {
  assertNoReservedEnvOverrides(extraEnv, 'extraEnv')
  if (!extraEnv) return isolatedEnv
  return Object.freeze({ ...isolatedEnv, ...extraEnv })
}

/** Returns sorted basenames of `$DSH_HOME/logs/startup-*.log`; returns `[]` if logs dir is absent. */
export function listStartupLogNamesSync(homeDir: string): string[] {
  const logsDir = join(homeDir, 'logs')
  if (!existsSync(logsDir)) return []
  return readdirSync(logsDir)
    .filter((file) => file.startsWith('startup-') && file.endsWith('.log'))
    .toSorted()
}

/** Reads `$DSH_HOME/logs/startup-*.log` files, optionally excluding pre-existing filenames from earlier boots. */
export function collectStartupLogsSync(
  homeDir: string,
  excludeNames?: ReadonlySet<string>,
): StartupLogFile[] {
  const logsDir = join(homeDir, 'logs')
  return listStartupLogNamesSync(homeDir)
    .filter((name) => !excludeNames?.has(name))
    .map((name) => {
      const filePath = join(logsDir, name)
      return { name, path: filePath, content: readFileSync(filePath, 'utf8') }
    })
}
