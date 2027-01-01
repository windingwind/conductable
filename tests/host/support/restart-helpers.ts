/**
 * Shared real-DSH-host restart & crash-injection helpers for L1 (`tests/host/session-restart/`),
 * L2 (`tests/host/codex/`), and L3 (`tests/host/claude/`).
 *
 * Wraps `createIsolatedDshHost` (`tests/integration/support/`) with Cordis patch generation,
 * JSONL trace polling, `SIGKILL` crash injection, and ADR-0005 profile-local SQLite/backup checks.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { BootedDshProcess, ShutdownResult } from '../../integration/support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** Built plugin entry paths commonly mounted in real-host restart tests. */
export const HOST_RESTART_PLUGINS = {
  session: resolve(REPO_ROOT, 'packages/session/lib/index.js'),
  providerDsh: resolve(REPO_ROOT, 'packages/provider-dsh/lib/index.js'),
  providerCodex: resolve(REPO_ROOT, 'packages/provider-codex/lib/index.js'),
  providerClaude: resolve(REPO_ROOT, 'packages/provider-claude/lib/index.js'),
} as const

/** One plugin entry inserted into a DSH Cordis patch YAML. */
export interface HostPatchPluginEntry {
  /** Stable Cordis plugin patch id. */
  readonly id: string
  /** Absolute path to the built JS/MJS plugin module. */
  readonly name: string
  /** Optional plain JSON-serializable plugin config object. */
  readonly config?: Readonly<Record<string, unknown>>
}

/** One JSONL trace event emitted by a host restart driver plugin. */
export interface HostRestartTraceEvent {
  readonly ts: string
  readonly event: string
  readonly [key: string]: unknown
}

/** Writes a Cordis patch YAML mounting `plugins` into an isolated `DSH_HOME`. */
export function writeHostRestartPatch(
  homeDir: string,
  plugins: readonly HostPatchPluginEntry[],
  fileName = 'session-restart-patch.yml',
): string {
  const patchPath = join(homeDir, fileName)
  const lines: string[] = ['- insert:']
  for (const plugin of plugins) {
    lines.push(`    - id: ${plugin.id}`)
    lines.push(`      name: ${JSON.stringify(plugin.name)}`)
    if (plugin.config && Object.keys(plugin.config).length > 0) {
      lines.push('      config:')
      for (const [key, value] of Object.entries(plugin.config)) {
        lines.push(`        ${key}: ${JSON.stringify(value)}`)
      }
    }
  }
  lines.push('')
  writeFileSync(patchPath, lines.join('\n'), 'utf8')
  return patchPath
}

/** Polls `tracePath` until `targetEvent` or `'probe/error'` appears, returning all parsed events. */
export async function waitForHostRestartEvent(
  tracePath: string,
  targetEvent: string,
  timeoutMs = 25_000,
): Promise<HostRestartTraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const events = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter(line => line.trim().length > 0)
        .map(line => JSON.parse(line) as HostRestartTraceEvent)
      if (events.some(ev => ev.event === targetEvent || ev.event === 'probe/error')) {
        return events
      }
    }
    await new Promise(r => setTimeout(r, 80))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for "${targetEvent}" in ${tracePath}`)
}

/** Terminates a booted DSH host abruptly via `SIGKILL` to simulate a process crash. */
export async function killHostWithSigkill(boot: BootedDshProcess): Promise<ShutdownResult> {
  return await boot.shutdown({ signal: 'SIGKILL', timeoutMs: 10_000 })
}

/** Verifies profile-local `session.sqlite`, `owner.secret`, and optional pre-migration backups under `homeDir`. */
export function inspectProfileSessionStorage(
  homeDir: string,
  profile: string,
): {
  readonly dbFile: string
  readonly secretFile: string
  readonly backupDir: string
  readonly dbExists: boolean
  readonly secretExists: boolean
  readonly dbMode: number | undefined
  readonly secretMode: number | undefined
  readonly backupFiles: readonly string[]
} {
  const dataDir = join(homeDir, 'data', 'profiles', profile, 'conductable-session')
  const backupDir = join(homeDir, 'backup', 'profiles', profile, 'conductable-session')
  const dbFile = join(dataDir, 'session.sqlite')
  const secretFile = join(dataDir, 'owner.secret')
  const dbExists = existsSync(dbFile)
  const secretExists = existsSync(secretFile)
  const backupFiles = existsSync(backupDir)
    ? readdirSync(backupDir)
        .filter(name => name.endsWith('.sqlite'))
        .map(name => join(backupDir, name))
    : []
  return {
    dbFile,
    secretFile,
    backupDir,
    dbExists,
    secretExists,
    dbMode: dbExists ? statSync(dbFile).mode & 0o777 : undefined,
    secretMode: secretExists ? statSync(secretFile).mode & 0o777 : undefined,
    backupFiles,
  }
}
