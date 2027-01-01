/**
 * Real-DSH-host integration test for `@conductable/agent-tools` (ADR-0006, ADR-0007, D300c).
 *
 * Boots two sequential pinned DSH 0.4.1-alpha.1 host processes in an isolated `DSH_HOME`
 * under `artifacts/tmp/` with `@conductable/session`, `@conductable/organization`,
 * `@conductable/messaging`, `@conductable/agent-tools`, and `@conductable/provider-dsh`
 * (scripted model):
 * - Boot 1: scripted DSH session turn; tool attachment `resolve` -> pending rejected ->
 *   `confirm` -> real `mcp-stdio` bridge tool call -> `release` (unconfirmed) ->
 *   revoked binding rejected.
 * - Boot 2 (after restart): Boot 1 ephemeral tokens expired, active binding restored on
 *   cold `sessionRef` lookup and callable through `mcp-stdio`, released attachment absent,
 *   revoked binding rejects with `FORBIDDEN` and cannot call tools, zero orphaned grants,
 *   durable messages preserved.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const SESSION_PLUGIN = resolve(REPO_ROOT, 'packages/session/lib/index.js')
const ORG_MODULE = resolve(REPO_ROOT, 'packages/organization/lib/index.js')
const MSG_PLUGIN = resolve(REPO_ROOT, 'packages/messaging/lib/index.js')
const AGENT_TOOLS_MODULE = resolve(REPO_ROOT, 'packages/agent-tools/lib/index.js')
const PROVIDER_DSH_MODULE = resolve(REPO_ROOT, 'packages/provider-dsh/lib/index.js')
const DRIVER_PLUGIN = resolve(import.meta.dirname, 'agent-tools-host-plugin.mjs')

interface HostTraceEvent {
  readonly ts: string
  readonly event: string
  readonly [key: string]: unknown
}

function writeAgentToolsPatchFile(homeDir: string): string {
  const patchPath = join(homeDir, 'agent-tools-host-patch.yml')
  const content = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(SESSION_PLUGIN)}`,
    '    - id: conductable-messaging',
    `      name: ${JSON.stringify(MSG_PLUGIN)}`,
    '    - id: conductable-agent-tools-host-driver',
    `      name: ${JSON.stringify(DRIVER_PLUGIN)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, content, 'utf8')
  return patchPath
}

async function waitForTraceEvent(tracePath: string, targetEvent: string, timeoutMs = 30_000): Promise<HostTraceEvent[]> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const events = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as HostTraceEvent)
      if (events.some((ev) => ev.event === targetEvent || ev.event === 'probe/error')) {
        return events
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for "${targetEvent}" in ${tracePath}`)
}

describe('Real-DSH-host agent-tools lifecycle & restart (ADR-0006, D300c)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('exercises resolve -> confirm -> mcp-stdio call -> release and enforces restoration/revocation across host restart', async () => {
    expect(getDshVersion()).toBe(process.env.DSH_EXPECTED_VERSION ?? '0.4.1-alpha.1')
    const host = await createIsolatedDshHost({ prefix: 'agent-tools-host', profile: 'web' })
    hosts.push(host)

    const patchFile = writeAgentToolsPatchFile(host.homeDir)
    const statePath = join(host.homeDir, 'at-host-state.json')
    const trace1Path = join(host.homeDir, 'at-host-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'at-host-boot2.jsonl')

    const commonEnv = {
      CONDUCTABLE_ORG_MODULE: ORG_MODULE,
      CONDUCTABLE_AGENT_TOOLS_MODULE: AGENT_TOOLS_MODULE,
      CONDUCTABLE_PROVIDER_DSH_MODULE: PROVIDER_DSH_MODULE,
      CONDUCTABLE_AT_HOST_STATE: statePath,
    }

    // Boot 1: scripted provider-dsh turn, resolve -> confirm -> mcp-stdio call, release, revoke
    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...commonEnv,
        CONDUCTABLE_AT_HOST_PHASE: 'boot1',
        CONDUCTABLE_AT_HOST_TRACE: trace1Path,
      },
    })
    const boot1Events = await waitForTraceEvent(trace1Path, 'agent-tools-host/boot1-done', 30_000)
    await boot1.shutdown()

    expect(boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const boot1Summary = boot1Events.find((e) => e.event === 'agent-tools-host/boot1-summary')
    expect(boot1Summary).toBeDefined()
    expect(['dispatched', 'completed']).toContain(boot1Summary?.dshScriptedSendState)
    expect(boot1Summary?.jsonLeaksSecret).toBe(false)
    expect(boot1Summary?.preConfirmCode).toBe('FORBIDDEN')
    expect(boot1Summary?.mcpSendOk).toBe(true)
    expect(boot1Summary?.revokedPreCallOk).toBe(true)
    expect(boot1Summary?.revokedPostCallCode).toBe('FORBIDDEN')
    // 1 default personal owner '*' grant + 4 explicit host-scope grants
    expect(boot1Summary?.grantCount).toBe(5)

    // Boot 2: fresh host process verifies token expiry, binding restoration, revoked FORBIDDEN, no orphaned grants
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...commonEnv,
        CONDUCTABLE_AT_HOST_PHASE: 'boot2',
        CONDUCTABLE_AT_HOST_TRACE: trace2Path,
      },
    })
    const boot2Events = await waitForTraceEvent(trace2Path, 'probe/done', 30_000)
    await boot2.shutdown()

    expect(boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const boot2Summary = boot2Events.find((e) => e.event === 'agent-tools-host/boot2-summary')
    expect(boot2Summary).toBeDefined()
    expect(boot2Summary?.staleTokenStatus).toBe(403)
    expect(boot2Summary?.tokenRotatedAcrossRestart).toBe(true)
    expect(boot2Summary?.boot2McpSendOk).toBe(true)
    expect(boot2Summary?.releasedAfterRestartIsUndefined).toBe(true)
    expect(boot2Summary?.revokedResolveCode).toBe('FORBIDDEN')
    expect(boot2Summary?.revokedTokenStatus).toBe(403)
    expect(boot2Summary?.grantsUnchanged).toBe(true)
    expect(boot2Summary?.boot1MsgPresent).toBe(true)
    expect(boot2Summary?.boot2MsgPresent).toBe(true)
  }, 120_000)
})
