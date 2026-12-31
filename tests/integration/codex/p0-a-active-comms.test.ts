/**
 * Real P0-A integration probe for `@conductable/provider-codex` against pinned `codex-cli 0.180.0`.
 *
 * Verifies per-thread `config.mcp_servers` credential isolation on a single managed stdio App Server,
 * active A -> B send and B -> A reply, native `mcpServer/elicitation/request` approval round-trips,
 * and `FORBIDDEN` rejection of revoked identities both live and after App Server restart + `thread/resume`.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CodexAppServerClient,
  spawnCodexAppServer,
  type TraceFrame,
} from '../../../packages/provider-codex/src/infra/app-server-client.js'
import { P0AProbeBroker } from './p0-a-broker.js'
import { redactValue } from './trace-redactor.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MCP_BRIDGE_PATH = resolve(import.meta.dirname, 'p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/p0-a-codex')
const TRACE_DIR = resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0')
const TRACE_OUT = resolve(TRACE_DIR, 'p0-a-active-comms.jsonl')
const CLIENT_INFO = { name: 'conductable-p0a-probe', title: 'Conductable P0-A Probe', version: '0.0.0' }

function buildMcpConfig(brokerUrl: string, bindingToken: string) {
  return {
    mcp_servers: {
      conductable: {
        command: process.execPath,
        args: [MCP_BRIDGE_PATH],
        env: {
          CONDUCTABLE_BROKER_URL: brokerUrl,
          CONDUCTABLE_BINDING_TOKEN: bindingToken,
        },
      },
    },
  }
}

function attachConductableApprovalHandler(
  client: CodexAppServerClient,
  serverRequestsSeen: string[],
): void {
  client.onServerRequest((ev) => {
    serverRequestsSeen.push(ev.request.method)
    if (
      ev.request.method === 'mcpServer/elicitation/request' &&
      ev.request.params.serverName === 'conductable'
    ) {
      client.respondToServerRequest(ev.request.id, ev.generation, {
        action: 'accept',
        content: {},
        _meta: null,
      })
      return
    }
    // Never auto-approve non-conductable tool calls or shell/file actions.
    client.failServerRequest(
      ev.request.id,
      ev.generation,
      -32000,
      `Unexpected server request in P0-A probe: ${ev.request.method}`,
    )
  })
}

async function runTextTurn(
  client: CodexAppServerClient,
  threadId: string,
  text: string,
  timeoutMs = 90_000,
): Promise<{ status: string }> {
  const started = await client.turnStart({
    threadId,
    input: [{ type: 'text', text, text_elements: [] }],
  })
  const turnId = started.turn.id
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out waiting for turn/completed (${threadId}/${turnId})`))
    }, timeoutMs)

    const dispose = client.onNotification((ev) => {
      if (ev.notification.method !== 'turn/completed') return
      const params = ev.notification.params
      if (params.threadId !== threadId || params.turn.id !== turnId) return
      clearTimeout(timer)
      dispose()
      resolvePromise({ status: params.turn.status })
    })
  })
}

function createProbeClient(
  generation: number,
  rawTraces: TraceFrame[],
  serverRequestsSeen: string[],
): CodexAppServerClient {
  const transport = spawnCodexAppServer({ cwd: WORK_DIR })
  const client = new CodexAppServerClient({
    transport,
    generation,
    onTrace: (frame) => rawTraces.push(frame),
  })
  attachConductableApprovalHandler(client, serverRequestsSeen)
  return client
}

describe('P0-A: Codex App Server active communication via scoped MCP', () => {
  it(
    'isolates per-thread MCP bindings on a single App Server: A sends -> B reads & replies -> revoked A rejected live and after restart',
    async () => {
      mkdirSync(WORK_DIR, { recursive: true })
      mkdirSync(TRACE_DIR, { recursive: true })

      const broker = new P0AProbeBroker()
      const brokerUrl = await broker.start()
      const bindingA = broker.issueBinding('participant-a', 1)
      const bindingB = broker.issueBinding('participant-b', 1)

      const rawTraces: TraceFrame[] = []
      const serverRequestsSeen: string[] = []
      const client = createProbeClient(1, rawTraces, serverRequestsSeen)

      try {
        const init = await client.initialize({
          clientInfo: CLIENT_INFO,
          capabilities: { experimentalApi: false, requestAttestation: false },
        })
        expect(init.userAgent).toBeTruthy()

        const threadARes = await client.threadStart({
          cwd: WORK_DIR,
          sandbox: 'read-only',
          config: buildMcpConfig(brokerUrl, bindingA.token),
        })
        const threadBRes = await client.threadStart({
          cwd: WORK_DIR,
          sandbox: 'read-only',
          config: buildMcpConfig(brokerUrl, bindingB.token),
        })
        const threadAId = threadARes.thread.id
        const threadBId = threadBRes.thread.id
        expect(threadAId).toBeTruthy()
        expect(threadBId).not.toBe(threadAId)

        // Turn 1 (A): actively send to participant-b
        const resA1 = await runTextTurn(
          client,
          threadAId,
          'Call the MCP tool conductable_send_message with to="participant-b" and body="PING-FROM-A". Do not use any other tool. Reply with DONE once called.',
        )
        expect(resA1.status).toBe('completed')

        const msgFromA = broker.getInbox('participant-b')[0]
        expect(msgFromA).toBeDefined()
        if (!msgFromA) throw new Error('Expected message from participant-a in participant-b inbox')
        expect(msgFromA.from).toBe('participant-a')
        expect(msgFromA.fromEpoch).toBe(1)
        expect(msgFromA.body).toContain('PING-FROM-A')

        // Turn 1 (B): read inbox and actively reply to participant-a
        const resB1 = await runTextTurn(
          client,
          threadBId,
          `Call the MCP tool conductable_read_inbox to check your inbox, then call conductable_send_message with to="participant-a", replyTo="${msgFromA.id}", and body="PONG-FROM-B". Reply with DONE once sent.`,
        )
        expect(resB1.status).toBe('completed')

        const replyFromB = broker.getInbox('participant-a')[0]
        expect(replyFromB).toBeDefined()
        if (!replyFromB) throw new Error('Expected reply from participant-b in participant-a inbox')
        expect(replyFromB.from).toBe('participant-b')
        expect(replyFromB.fromEpoch).toBe(1)
        expect(replyFromB.body).toContain('PONG-FROM-B')

        // Revoke A live and verify rejection
        broker.revokeBinding(bindingA.token)
        const inboxBCountBeforeRevoke = broker.getInbox('participant-b').length
        const resA2 = await runTextTurn(
          client,
          threadAId,
          'Call the MCP tool conductable_send_message with to="participant-b" and body="AFTER-REVOKE". Report the tool response.',
        )
        expect(resA2.status).toBe('completed')
        expect(broker.getInbox('participant-b').length).toBe(inboxBCountBeforeRevoke)

        const readA = await client.threadRead({ threadId: threadAId, includeTurns: false })
        const readB = await client.threadRead({ threadId: threadBId, includeTurns: false })
        expect(readA.thread.id).toBe(threadAId)
        expect(readB.thread.id).toBe(threadBId)

        // Restart App Server (generation 2), resume Thread A with revoked token, verify rejection
        await client.dispose()
        const client2 = createProbeClient(2, rawTraces, serverRequestsSeen)
        try {
          await client2.initialize({
            clientInfo: CLIENT_INFO,
            capabilities: { experimentalApi: false, requestAttestation: false },
          })
          const resumedA = await client2.threadResume({
            threadId: threadAId,
            cwd: WORK_DIR,
            sandbox: 'read-only',
            config: buildMcpConfig(brokerUrl, bindingA.token),
          })
          expect(resumedA.thread.id).toBe(threadAId)

          const resA3 = await runTextTurn(
            client2,
            threadAId,
            'Call the MCP tool conductable_send_message with to="participant-b" and body="AFTER-RESTART-REVOKE". Report the tool response.',
          )
          expect(resA3.status).toBe('completed')
          expect(broker.getInbox('participant-b').length).toBe(inboxBCountBeforeRevoke)
          const revokedAudits = broker.audit.filter(
            (a) => a.participantId === 'participant-a' && a.status === 'FORBIDDEN' && a.reason === 'binding_revoked',
          )
          expect(revokedAudits.length).toBeGreaterThanOrEqual(2)
        } finally {
          await client2.dispose()
        }
      } finally {
        await client.dispose()
        await broker.close()
        const redactionCtx = {
          secrets: [
            { value: bindingA.token, label: 'BINDING_TOKEN_A' },
            { value: bindingB.token, label: 'BINDING_TOKEN_B' },
          ],
        }
        const lines = [
          JSON.stringify({
            meta: {
              scenario: 'p0-a-active-comms',
              codexVersion: 'codex-cli 0.180.0',
              scopedToolPath: 'per-thread config.mcp_servers on single App Server',
              serverRequestsSeen,
              auditSummary: broker.audit,
            },
          }),
          ...rawTraces.map((t) => JSON.stringify(redactValue(t, redactionCtx))),
        ]
        writeFileSync(TRACE_OUT, `${lines.join('\n')}\n`, 'utf8')
      }
    },
    180_000,
  )
})
