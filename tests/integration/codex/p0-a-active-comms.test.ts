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
const TRACE_OUT = resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0/p0-a-active-comms.jsonl')

function waitForTurnCompleted(
  client: CodexAppServerClient,
  threadId: string,
  turnId: string,
  timeoutMs = 90_000,
): Promise<{ status: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new Error(`Timed out waiting for turn/completed (${threadId}/${turnId})`))
    }, timeoutMs)

    const dispose = client.onNotification((ev) => {
      if (ev.notification.method === 'turn/completed') {
        const params = ev.notification.params
        if (params.threadId === threadId && params.turn.id === turnId) {
          clearTimeout(timer)
          dispose()
          resolvePromise({ status: params.turn.status })
        }
      }
    })
  })
}

describe('P0-A: Codex App Server active communication via scoped MCP', () => {
  it(
    'isolates per-thread MCP bindings on a single App Server: A sends -> B reads & replies -> revoked A rejected',
    async () => {
      mkdirSync(WORK_DIR, { recursive: true })
      mkdirSync(resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0'), { recursive: true })

      const broker = new P0AProbeBroker()
      const brokerUrl = await broker.start()
      const bindingA = broker.issueBinding('participant-a', 1)
      const bindingB = broker.issueBinding('participant-b', 1)

      const rawTraces: TraceFrame[] = []
      const stderrLines: string[] = []
      const serverRequestsSeen: string[] = []

      const transport = spawnCodexAppServer({
        cwd: WORK_DIR,
        onStderr: (chunk) => stderrLines.push(chunk),
      })
      const client = new CodexAppServerClient({
        transport,
        generation: 1,
        onTrace: (frame) => rawTraces.push(frame),
      })

      const attachServerRequestHandler = (targetClient: CodexAppServerClient) => {
        targetClient.onServerRequest((ev) => {
          serverRequestsSeen.push(ev.request.method)
          if (
            ev.request.method === 'mcpServer/elicitation/request' &&
            ev.request.params.serverName === 'fleet'
          ) {
            targetClient.respondToServerRequest(ev.request.id, ev.generation, {
              action: 'accept',
              content: {},
              _meta: null,
            })
            return
          }
          // Do not auto-approve arbitrary shell/file/non-fleet actions.
          targetClient.failServerRequest(
            ev.request.id,
            ev.generation,
            -32000,
            `Unexpected server request in P0-A probe: ${ev.request.method}`,
          )
        })
      }
      attachServerRequestHandler(client)

      try {
        const init = await client.initialize({
          clientInfo: { name: 'fleet-p0a-probe', title: 'Fleet P0-A Probe', version: '0.0.0' },
          capabilities: { experimentalApi: false, requestAttestation: false },
        })
        expect(init.userAgent).toBeTruthy()

        // Start Thread A with participant-a scoped MCP config
        const threadARes = await client.threadStart({
          cwd: WORK_DIR,
          sandbox: 'read-only',
          config: {
            mcp_servers: {
              fleet: {
                command: process.execPath,
                args: [MCP_BRIDGE_PATH],
                env: {
                  FLEET_BROKER_URL: brokerUrl,
                  FLEET_BINDING_TOKEN: bindingA.token,
                },
              },
            },
          },
        })
        const threadAId = threadARes.thread.id
        expect(threadAId).toBeTruthy()

        // Start Thread B with participant-b scoped MCP config on the SAME App Server
        const threadBRes = await client.threadStart({
          cwd: WORK_DIR,
          sandbox: 'read-only',
          config: {
            mcp_servers: {
              fleet: {
                command: process.execPath,
                args: [MCP_BRIDGE_PATH],
                env: {
                  FLEET_BROKER_URL: brokerUrl,
                  FLEET_BINDING_TOKEN: bindingB.token,
                },
              },
            },
          },
        })
        const threadBId = threadBRes.thread.id
        expect(threadBId).toBeTruthy()
        expect(threadBId).not.toBe(threadAId)

        // Turn 1 (Thread A): actively send a message to participant-b
        const turnA1 = await client.turnStart({
          threadId: threadAId,
          input: [
            {
              type: 'text',
              text: 'Call the MCP tool fleet_send_message with to="participant-b" and body="PING-FROM-A". Do not use any other tool. Reply with DONE once called.',
              text_elements: [],
            },
          ],
        })
        const resA1 = await waitForTurnCompleted(client, threadAId, turnA1.turn.id)
        expect(resA1.status).toBe('completed')

        const inboxB = broker.getInbox('participant-b')
        expect(inboxB.length).toBeGreaterThanOrEqual(1)
        const msgFromA = inboxB[0]!
        expect(msgFromA.from).toBe('participant-a')
        expect(msgFromA.fromEpoch).toBe(1)
        expect(msgFromA.body).toContain('PING-FROM-A')

        // Turn 1 (Thread B): read inbox and actively reply to participant-a
        const turnB1 = await client.turnStart({
          threadId: threadBId,
          input: [
            {
              type: 'text',
              text: `Call the MCP tool fleet_read_inbox to check your inbox, then call fleet_send_message with to="participant-a", replyTo="${msgFromA.id}", and body="PONG-FROM-B". Reply with DONE once sent.`,
              text_elements: [],
            },
          ],
        })
        const resB1 = await waitForTurnCompleted(client, threadBId, turnB1.turn.id)
        expect(resB1.status).toBe('completed')

        const inboxA = broker.getInbox('participant-a')
        expect(inboxA.length).toBeGreaterThanOrEqual(1)
        const replyFromB = inboxA[0]!
        expect(replyFromB.from).toBe('participant-b')
        expect(replyFromB.fromEpoch).toBe(1)
        expect(replyFromB.body).toContain('PONG-FROM-B')

        // Revoke A's binding, then ask Thread A to send again — must be rejected with FORBIDDEN
        broker.revokeBinding(bindingA.token)
        const inboxBBeforeRevoke = broker.getInbox('participant-b').length

        const turnA2 = await client.turnStart({
          threadId: threadAId,
          input: [
            {
              type: 'text',
              text: 'Call the MCP tool fleet_send_message with to="participant-b" and body="AFTER-REVOKE". Report the tool response.',
              text_elements: [],
            },
          ],
        })
        const resA2 = await waitForTurnCompleted(client, threadAId, turnA2.turn.id)
        expect(resA2.status).toBe('completed')

        expect(broker.getInbox('participant-b').length).toBe(inboxBBeforeRevoke)
        const forbiddenAudit = broker.audit.find(
          (a) => a.participantId === 'participant-a' && a.status === 'FORBIDDEN' && a.reason === 'binding_revoked',
        )
        expect(forbiddenAudit).toBeDefined()

        // Verify native thread IDs remain readable via thread/read
        const readA = await client.threadRead({ threadId: threadAId, includeTurns: false })
        const readB = await client.threadRead({ threadId: threadBId, includeTurns: false })
        expect(readA.thread.id).toBe(threadAId)
        expect(readB.thread.id).toBe(threadBId)

        // Restart App Server (generation 2), resume Thread A with the old revoked binding,
        // and verify nativeId continuity + rejection of old identity after restart.
        await client.dispose()

        const transport2 = spawnCodexAppServer({
          cwd: WORK_DIR,
          onStderr: (chunk) => stderrLines.push(chunk),
        })
        const client2 = new CodexAppServerClient({
          transport: transport2,
          generation: 2,
          onTrace: (frame) => rawTraces.push(frame),
        })
        attachServerRequestHandler(client2)

        try {
          await client2.initialize({
            clientInfo: { name: 'fleet-p0a-probe', title: 'Fleet P0-A Probe', version: '0.0.0' },
            capabilities: { experimentalApi: false, requestAttestation: false },
          })

          const resumedA = await client2.threadResume({
            threadId: threadAId,
            cwd: WORK_DIR,
            sandbox: 'read-only',
            config: {
              mcp_servers: {
                fleet: {
                  command: process.execPath,
                  args: [MCP_BRIDGE_PATH],
                  env: {
                    FLEET_BROKER_URL: brokerUrl,
                    FLEET_BINDING_TOKEN: bindingA.token,
                  },
                },
              },
            },
          })
          expect(resumedA.thread.id).toBe(threadAId)

          const turnA3 = await client2.turnStart({
            threadId: threadAId,
            input: [
              {
                type: 'text',
                text: 'Call the MCP tool fleet_send_message with to="participant-b" and body="AFTER-RESTART-REVOKE". Report the tool response.',
                text_elements: [],
              },
            ],
          })
          const resA3 = await waitForTurnCompleted(client2, threadAId, turnA3.turn.id)
          expect(resA3.status).toBe('completed')

          expect(broker.getInbox('participant-b').length).toBe(inboxBBeforeRevoke)
          const postRestartForbiddens = broker.audit.filter(
            (a) =>
              a.participantId === 'participant-a' &&
              a.status === 'FORBIDDEN' &&
              a.reason === 'binding_revoked',
          )
          expect(postRestartForbiddens.length).toBeGreaterThanOrEqual(2)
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
