/**
 * Pinned DSH CLI resolution, isolated `DSH_HOME` environment construction, and startup log collection.
 *
 * Enforces isolation rules (AGENTS.md §Setup and isolation; A-06): never targets `~/.dsh` and strips
 * implicit credential env vars unless the caller explicitly opts in via `credentialsEnv`.
 */
import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DshArgumentError } from './errors.js'

const DEFAULT_DSH_APP = '/Applications/DeepSeek Harness.app'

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

/** Options for locating the pinned `dsh` CLI executable. */
export interface ResolveDshCliOptions {
  /** Explicit `dsh` binary path; takes precedence over `DSH_CLI` and `appPath`. */
  cliPath?: string
  /** Override for the `.app` bundle path when `cliPath` and `DSH_CLI` are unset. */
  appPath?: string
}

/** Options for constructing a sanitized child-process environment. */
export interface BuildIsolatedEnvOptions {
  /** Base environment to clone; defaults to `process.env`. */
  baseEnv?: NodeJS.ProcessEnv
  /** Opt-in credential env vars for model-calling or remote tests. */
  credentialsEnv?: Record<string, string>
  /** Additional non-credential env vars merged into the child environment. */
  extraEnv?: Record<string, string>
}

/** Contents of a `$DSH_HOME/logs/startup-*.log` diagnostic file. */
export interface StartupLogFile {
  /** Absolute path to the log file on disk. */
  path: string
  /** Basename of the log file (e.g. `startup-2026-...log`). */
  name: string
  /** Raw UTF-8 text of the startup diagnostic report. */
  content: string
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

/** Returns the trimmed `--version` string reported by the pinned `dsh` CLI. */
export function getDshVersion(cliPath?: string): string {
  const bin = resolveDshCli(cliPath !== undefined ? { cliPath } : {})
  return execFileSync(bin, ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

/** Builds an isolated `DSH_HOME` environment with implicit credentials stripped; throws if `homeDir` targets `~/.dsh`. */
export function buildIsolatedEnv(
  homeDir: string,
  options: BuildIsolatedEnvOptions = {},
): NodeJS.ProcessEnv {
  const resolvedHome = resolve(homeDir)
  const ownerDshHome = resolve(homedir(), '.dsh')
  if (resolvedHome === ownerDshHome || resolvedHome.startsWith(ownerDshHome + sep)) {
    throw new DshArgumentError(`Refusing to use owner DSH home "${resolvedHome}" for isolated tests.`)
  }

  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) }
  for (const key of IMPLICIT_CREDENTIAL_ENV_KEYS) {
    delete env[key]
  }
  env.DSH_HOME = resolvedHome
  if (options.extraEnv) Object.assign(env, options.extraEnv)
  if (options.credentialsEnv) Object.assign(env, options.credentialsEnv)
  return env
}

/** Reads all `$DSH_HOME/logs/startup-*.log` files sorted by filename; returns `[]` if the logs directory is absent. */
export function collectStartupLogsSync(homeDir: string): StartupLogFile[] {
  const logsDir = join(homeDir, 'logs')
  if (!existsSync(logsDir)) return []
  return readdirSync(logsDir)
    .filter((file) => file.startsWith('startup-') && file.endsWith('.log'))
    .toSorted()
    .map((name) => {
      const filePath = join(logsDir, name)
      return { name, path: filePath, content: readFileSync(filePath, 'utf8') }
    })
}
