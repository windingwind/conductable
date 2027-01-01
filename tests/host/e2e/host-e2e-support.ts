/**
 * Shared DSH host patch and JSONL trace-polling helpers for `tests/host/e2e/` real-host joint gates.
 *
 * Mounts the built `@conductable/session`, `@conductable/organization`, `@conductable/messaging`,
 * `@conductable/agent-tools`, and `@conductable/provider-dsh` packages inside an isolated pinned
 * DSH 0.4.1-alpha.1 host under `artifacts/tmp/`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** Built package module URLs loaded by `host-e2e-driver-plugin.mjs` inside the real DSH host. */
export const HOST_E2E_MODULE_URLS = {
  session: pathToFileURL(resolve(REPO_ROOT, 'packages/session/lib/index.js')).href,
  organization: pathToFileURL(resolve(REPO_ROOT, 'packages/organization/lib/index.js')).href,
  messaging: pathToFileURL(resolve(REPO_ROOT, 'packages/messaging/lib/index.js')).href,
  agentTools: pathToFileURL(resolve(REPO_ROOT, 'packages/agent-tools/lib/index.js')).href,
  providerDsh: pathToFileURL(resolve(REPO_ROOT, 'packages/provider-dsh/lib/index.js')).href,
  driver: resolve(import.meta.dirname, 'host-e2e-driver-plugin.mjs'),
} as const

/** One JSONL trace record emitted by `host-e2e-driver-plugin.mjs`. */
export interface HostE2eTraceEvent {
  readonly ts: string
  readonly event: string
  readonly [key: string]: unknown
}

/** Writes a Cordis patch YAML mounting the real-host e2e driver plugin inside DSH. */
export function writeHostE2ePatchFile(homeDir: string): string {
  const patchPath = join(homeDir, 'host-e2e-patch.yml')
  const content = [
    '- insert:',
    '    - id: conductable-host-e2e-driver',
    `      name: ${JSON.stringify(HOST_E2E_MODULE_URLS.driver)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, content, 'utf8')
  return patchPath
}

/** Polls `tracePath` until `targetEvent` or `probe/error` appears, returning all parsed records. */
export async function waitForHostE2eEvent(
  tracePath: string,
  targetEvent: string,
  timeoutMs = 30_000,
): Promise<HostE2eTraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const events = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter(line => line.trim().length > 0)
        .map(line => JSON.parse(line) as HostE2eTraceEvent)
      if (events.some(ev => ev.event === targetEvent || ev.event === 'probe/error')) {
        return events
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for "${targetEvent}" in ${tracePath}`)
}
