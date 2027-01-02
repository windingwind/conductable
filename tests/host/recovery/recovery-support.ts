/**
 * Shared DSH host patch and trace-polling helpers for REC-01 and REC-02 recovery tests.
 *
 * Mounts the built `@conductable/organization`, `@conductable/messaging`, and recovery driver
 * plugins into a disposable isolated `DSH_HOME` under `artifacts/tmp/`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** Built plugin paths required by real-host recovery tests. */
export const RECOVERY_PLUGIN_PATHS = {
  session: resolve(REPO_ROOT, 'packages/session/lib/index.js'),
  org: resolve(REPO_ROOT, 'packages/organization/lib/index.js'),
  msg: resolve(REPO_ROOT, 'packages/messaging/lib/index.js'),
  coord: resolve(REPO_ROOT, 'packages/coordination/lib/index.js'),
  conductor: resolve(REPO_ROOT, 'packages/conductor/lib/index.js'),
  apiSession: resolve(REPO_ROOT, 'packages/api-v1/lib/session/index.js'),
  cp1MessagingWrapper: resolve(import.meta.dirname, 'rec-cp1-messaging-wrapper.mjs'),
  providerDsh: resolve(REPO_ROOT, 'packages/provider-dsh/lib/index.js'),
  driver: resolve(import.meta.dirname, 'rec-recovery-plugin.mjs'),
} as const

/** One JSONL trace record emitted by `rec-recovery-plugin.mjs`. */
export interface RecoveryTraceEvent {
  readonly ts: string
  readonly event: string
  readonly [key: string]: unknown
}

/** Writes a Cordis patch YAML mounting org, messaging, optional coordination/conductor, and the recovery driver plugin. */
export function writeRecoveryPatchFile(
  homeDir: string,
  options?: {
    readonly filename?: string
    readonly messagingPluginPath?: string
    readonly includeCoordinationConductor?: boolean
  },
): string {
  const patchPath = join(homeDir, options?.filename ?? 'recovery-patch.yml')
  const msgPath = options?.messagingPluginPath ?? RECOVERY_PLUGIN_PATHS.msg
  const lines = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(RECOVERY_PLUGIN_PATHS.session)}`,
    '    - id: conductable-organization',
    `      name: ${JSON.stringify(RECOVERY_PLUGIN_PATHS.org)}`,
    '    - id: conductable-messaging',
    `      name: ${JSON.stringify(msgPath)}`,
  ]
  if (options?.includeCoordinationConductor) {
    lines.push(
      '    - id: conductable-coordination',
      `      name: ${JSON.stringify(RECOVERY_PLUGIN_PATHS.coord)}`,
      '    - id: conductable-conductor',
      `      name: ${JSON.stringify(RECOVERY_PLUGIN_PATHS.conductor)}`,
    )
  }
  lines.push(
    '    - id: conductable-recovery-driver',
    `      name: ${JSON.stringify(RECOVERY_PLUGIN_PATHS.driver)}`,
    '',
  )
  writeFileSync(patchPath, lines.join('\n'), 'utf8')
  return patchPath
}

/** Polls `tracePath` until `targetEvent` or `probe/error` appears, returning all parsed records. */
export async function waitForRecoveryEvent(
  tracePath: string,
  targetEvent: string,
  timeoutMs = 25_000,
): Promise<RecoveryTraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const events = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as RecoveryTraceEvent)
      if (events.some((ev) => ev.event === targetEvent || ev.event === 'probe/error')) {
        return events
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for "${targetEvent}" in ${tracePath}`)
}
