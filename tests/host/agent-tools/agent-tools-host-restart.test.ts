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
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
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

interface InMemoryTokenHandoff {
  readonly url: string
  readonly secret: string
  enableBoot2Probe(): void
  readonly getCapturedTokens: () => {
    readonly boot1McpToken?: string
    readonly boot1RevokedToken?: string
    readonly boot2McpToken?: string
  }
  close(): Promise<void>
}

function isExpectedLoopbackBrokerUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.pathname === '/rpc'
  } catch {
    return false
  }
}

function matchesSecret(actual: string | string[] | undefined, expected: string): boolean {
  if (typeof actual !== 'string') return false
  const a = Buffer.from(actual, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

async function startInMemoryTokenHandoff(): Promise<InMemoryTokenHandoff> {
  const secret = randomBytes(24).toString('hex')
  let boot1McpToken: string | undefined
  let boot1RevokedToken: string | undefined
  let boot2McpToken: string | undefined
  let boot2ProbeAllowed = false
  const server: Server = createServer((req, res) => {
    if (!matchesSecret(req.headers['x-handoff-secret'], secret)) {
      res.writeHead(403).end()
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
        if (req.method === 'POST' && req.url === '/boot1-tokens') {
          if (boot2ProbeAllowed) {
            res.writeHead(403).end()
            return
          }
          boot1McpToken = typeof body['boot1McpToken'] === 'string' ? body['boot1McpToken'] : undefined
          boot1RevokedToken = typeof body['boot1RevokedToken'] === 'string' ? body['boot1RevokedToken'] : undefined
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{"ok":true}')
          return
        }
        if (req.method === 'POST' && req.url === '/probe-boot2') {
          if (!boot2ProbeAllowed) {
            res.writeHead(403).end()
            return
          }
          const brokerUrl = typeof body['brokerUrl'] === 'string' ? body['brokerUrl'] : ''
          if (!isExpectedLoopbackBrokerUrl(brokerUrl)) {
            res.writeHead(400).end()
            return
          }
          boot2McpToken = typeof body['boot2McpToken'] === 'string' ? body['boot2McpToken'] : undefined
          const staleRes = await fetch(brokerUrl, {
            method: 'POST',
            headers: { authorization: `Bearer ${boot1McpToken ?? ''}`, 'content-type': 'application/json' },
            body: JSON.stringify({ tool: 'conductable_inbox', args: { scopeId: 's_host' } }),
            redirect: 'error',
          })
          const revokedRes = await fetch(brokerUrl, {
            method: 'POST',
            headers: { authorization: `Bearer ${boot1RevokedToken ?? ''}`, 'content-type': 'application/json' },
            body: JSON.stringify({ tool: 'conductable_inbox', args: { scopeId: 's_host' } }),
            redirect: 'error',
          })
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              staleTokenStatus: staleRes.status,
              revokedTokenStatus: revokedRes.status,
              tokenRotatedAcrossRestart: Boolean(boot2McpToken && boot1McpToken && boot2McpToken !== boot1McpToken),
            }),
          )
          return
        }
        res.writeHead(404).end()
      } catch {
        res.writeHead(500).end()
      }
    })
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw new Error('failed to bind in-memory token handoff server')
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    secret,
    enableBoot2Probe() {
      boot2ProbeAllowed = true
    },
    getCapturedTokens: () => ({
      ...(boot1McpToken !== undefined ? { boot1McpToken } : {}),
      ...(boot1RevokedToken !== undefined ? { boot1RevokedToken } : {}),
      ...(boot2McpToken !== undefined ? { boot2McpToken } : {}),
    }),
    close: () => new Promise<void>((resolveClose, rejectClose) => server.close((e) => (e ? rejectClose(e) : resolveClose()))),
  }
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
    const handoff = await startInMemoryTokenHandoff()

    const commonEnv = {
      CONDUCTABLE_ORG_MODULE: ORG_MODULE,
      CONDUCTABLE_AGENT_TOOLS_MODULE: AGENT_TOOLS_MODULE,
      CONDUCTABLE_PROVIDER_DSH_MODULE: PROVIDER_DSH_MODULE,
      CONDUCTABLE_AT_HOST_STATE: statePath,
      CONDUCTABLE_AT_HANDOFF_URL: handoff.url,
      CONDUCTABLE_AT_HANDOFF_SECRET: handoff.secret,
    }

    try {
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
      expect(boot1Summary?.dshScriptedSendState).toBe('completed')
      expect(boot1Summary?.dshScriptedTurnCount).toBeGreaterThanOrEqual(1)
      expect(boot1Summary?.dshScriptedReplyPresent).toBe(true)
      expect(boot1Summary?.jsonLeaksSecret).toBe(false)
      expect(boot1Summary?.preConfirmCode).toBe('FORBIDDEN')
      expect(boot1Summary?.mcpSendOk).toBe(true)
      expect(boot1Summary?.releasedResolveCode).toBe('FORBIDDEN')
      expect(boot1Summary?.revokedPreCallOk).toBe(true)
      expect(boot1Summary?.revokedPostCallCode).toBe('FORBIDDEN')
      // 1 default personal owner '*' grant + 4 explicit host-scope grants
      expect(boot1Summary?.grantCount).toBe(5)

      // Boot 2: enable probe route ONLY after Boot 1 has exited cleanly
      handoff.enableBoot2Probe()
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

      // ADR-0006 §5: raw bearer tokens must NEVER appear in on-disk state or trace files
      // Use boolean checks with fixed diagnostics so assertion failures never log raw tokens.
      const { boot1McpToken, boot1RevokedToken, boot2McpToken } = handoff.getCapturedTokens()
      expect(typeof boot1McpToken === 'string' && boot1McpToken.length > 0, 'boot1 MCP token captured').toBe(true)
      expect(typeof boot1RevokedToken === 'string' && boot1RevokedToken.length > 0, 'boot1 revoked token captured').toBe(true)
      expect(typeof boot2McpToken === 'string' && boot2McpToken.length > 0, 'boot2 MCP token captured').toBe(true)
      const diskContents = [
        readFileSync(statePath, 'utf8'),
        readFileSync(trace1Path, 'utf8'),
        readFileSync(trace2Path, 'utf8'),
      ].join('\n')
      if (boot1McpToken) {
        expect(diskContents.includes(boot1McpToken), 'boot1 MCP token must not appear on disk').toBe(false)
      }
      if (boot1RevokedToken) {
        expect(diskContents.includes(boot1RevokedToken), 'boot1 revoked token must not appear on disk').toBe(false)
      }
      if (boot2McpToken) {
        expect(diskContents.includes(boot2McpToken), 'boot2 MCP token must not appear on disk').toBe(false)
      }
    } finally {
      await handoff.close()
    }
  }, 120_000)
})
