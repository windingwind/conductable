/**
 * P0-A active-communication verification for `@conductable/provider-codex` (`codex-cli 0.180.0`).
 *
 * Includes:
 * 1. A deterministic trace-replay test (always runs in CI without credentials) validating the
 *    committed redacted trace fixture's redaction hygiene, approvals, and audit invariants.
 * 2. The live `codex-cli 0.180.0` probe (gated behind `CONDUCTABLE_REAL_CODEX=1` so unprovisioned
 *    CI runners keep real runs visibly skipped/unverified rather than failing on missing auth).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CodexAppServerClient,
  spawnCodexAppServer,
  type TraceFrame,
} from '../../../packages/provider-codex/src/infra/app-server-client.js'
import { P0AProbeBroker, type ConductableProbeMessage } from './p0-a-broker.js'
import { projectTraceFrame } from './trace-redactor.js'

const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'
const RUN_REAL_CODEX = process.env['CONDUCTABLE_REAL_CODEX'] === '1'
const UPDATE_TRACE = process.env['UPDATE_CODEX_TRACE'] === '1'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const MCP_BRIDGE_PATH = resolve(import.meta.dirname, 'p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/p0-a-codex')
const LOG_DIR = resolve(WORK_DIR, 'logs')
const TMP_TRACE_OUT = resolve(WORK_DIR, 'p0-a-active-comms.jsonl')
const FIXTURE_DIR = resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0')
const FIXTURE_TRACE = resolve(FIXTURE_DIR, 'p0-a-active-comms.jsonl')
const CLIENT_INFO = { name: 'conductable-p0a-probe', title: 'conductable p0-a probe', version: '0.0.0' }

interface ApprovalRecord {
  readonly generation: number
  readonly method: string
  readonly serverName: string
  readonly approvalKind: string | null
  readonly toolName: string | null
}

class ProbeError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ProbeError'
    this.code = code
  }
}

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

function attachApprovalHandler(client: CodexAppServerClient, approvals: ApprovalRecord[]): void {
  client.onServerRequest((ev) => {
    if (
      ev.request.method === 'mcpServer/elicitation/request' &&
      ev.request.params.serverName === 'conductable'
    ) {
      const meta = (ev.request.params as { _meta?: Record<string, unknown> | null })._meta ?? null
      approvals.push({
        generation: ev.generation,
        method: ev.request.method,
        serverName: ev.request.params.serverName,
        approvalKind: typeof meta?.['codex_approval_kind'] === 'string' ? meta['codex_approval_kind'] : null,
        toolName: typeof meta?.['tool_name'] === 'string' ? meta['tool_name'] : null,
      })
      client.respondToServerRequest(ev.request.id, ev.generation, {
        action: 'accept',
        content: {},
        _meta: null,
      })
      return
    }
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
      rejectPromise(new ProbeError('TURN_TIMEOUT', `Timed out waiting for turn/completed (${threadId}/${turnId})`))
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
  approvals: ApprovalRecord[],
): CodexAppServerClient {
  const transport = spawnCodexAppServer({ cwd: WORK_DIR, args: ['--log-dir', LOG_DIR] })
  const client = new CodexAppServerClient({
    transport,
    generation,
    onTrace: (frame) => rawTraces.push(frame),
  })
  attachApprovalHandler(client, approvals)
  return client
}

async function runPhaseASend(
  client: CodexAppServerClient,
  threadAId: string,
  broker: P0AProbeBroker,
): Promise<ConductableProbeMessage> {
  const res = await runTextTurn(
    client,
    threadAId,
    'Call the MCP tool conductable_send_message with to="participant-b" and body="PING-FROM-A". Do not use any other tool. Reply with DONE once called.',
  )
  expect(res.status).toBe('completed')
  const msg = broker.getInbox('participant-b')[0]
  expect(msg).toBeDefined()
  if (!msg) throw new ProbeError('MISSING_MSG_A', 'Expected message from participant-a in participant-b inbox')
  expect(msg.from).toBe('participant-a')
  expect(msg.fromEpoch).toBe(1)
  expect(msg.body).toContain('PING-FROM-A')
  return msg
}

async function runPhaseBReadAndReply(
  client: CodexAppServerClient,
  threadBId: string,
  broker: P0AProbeBroker,
  expectedReplyToId: string,
): Promise<void> {
  const res = await runTextTurn(
    client,
    threadBId,
    'Call the MCP tool conductable_read_inbox to inspect your inbox, then call conductable_send_message with to="participant-a", replyTo set to the exact message id from your inbox, and body="PONG-FROM-B". Reply with DONE once sent.',
  )
  expect(res.status).toBe('completed')

  const bReadAudit = broker.audit.find(
    (a) => a.participantId === 'participant-b' && a.tool === 'conductable_read_inbox' && a.status === 'ACCEPTED',
  )
  expect(bReadAudit).toBeDefined()

  const reply = broker.getInbox('participant-a')[0]
  expect(reply).toBeDefined()
  if (!reply) throw new ProbeError('MISSING_REPLY_B', 'Expected reply from participant-b in participant-a inbox')
  expect(reply.from).toBe('participant-b')
  expect(reply.fromEpoch).toBe(1)
  expect(reply.replyTo).toBe(expectedReplyToId)
  expect(reply.body).toContain('PONG-FROM-B')
}

async function runPhaseRevokedTurn(
  client: CodexAppServerClient,
  threadAId: string,
  broker: P0AProbeBroker,
  body: string,
): Promise<void> {
  const inboxBefore = broker.getInbox('participant-b').length
  const auditStart = broker.audit.length
  const res = await runTextTurn(
    client,
    threadAId,
    `Call the MCP tool conductable_send_message with to="participant-b" and body="${body}". Report the tool response.`,
  )
  expect(res.status).toBe('completed')
  expect(broker.getInbox('participant-b').length).toBe(inboxBefore)
  const newRevoked = broker.audit
    .slice(auditStart)
    .filter((a) => a.participantId === 'participant-a' && a.status === 'FORBIDDEN' && a.reason === 'binding_revoked')
  expect(newRevoked.length).toBeGreaterThanOrEqual(1)
}

describe('P0-A: Codex App Server active communication via scoped MCP', () => {
  it('replays committed redacted trace fixture and verifies redaction, approval, and audit invariants', () => {
    const raw = readFileSync(FIXTURE_TRACE, 'utf8')
    expect(raw).not.toMatch(/\/Users\/|\/Volumes\/|fritz\.box|account\/rateLimits|cua_repl|node_repl/)

    const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const meta = lines[0]?.['meta'] as Record<string, unknown> | undefined
    expect(meta?.['codexVersion']).toBe(PINNED_CODEX_VERSION)

    const audit = (meta?.['auditSummary'] ?? []) as Array<Record<string, unknown>>
    expect(audit.some((a) => a['participantId'] === 'participant-a' && a['tool'] === 'conductable_send_message' && a['status'] === 'ACCEPTED')).toBe(true)
    expect(audit.some((a) => a['participantId'] === 'participant-b' && a['tool'] === 'conductable_read_inbox' && a['status'] === 'ACCEPTED')).toBe(true)
    expect(audit.some((a) => a['participantId'] === 'participant-b' && a['tool'] === 'conductable_send_message' && a['status'] === 'ACCEPTED')).toBe(true)
    const forbiddens = audit.filter((a) => a['participantId'] === 'participant-a' && a['status'] === 'FORBIDDEN' && a['reason'] === 'binding_revoked')
    expect(forbiddens.length).toBeGreaterThanOrEqual(2)
  })

  it.skipIf(!RUN_REAL_CODEX)(
    'isolates per-thread MCP bindings on a single App Server: A sends -> B reads & replies -> revoked A rejected live and after restart',
    async () => {
      const actualVersion = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim()
      expect(actualVersion).toBe(PINNED_CODEX_VERSION)

      mkdirSync(LOG_DIR, { recursive: true })
      const broker = new P0AProbeBroker()
      const brokerUrl = await broker.start()
      const bindingA = broker.issueBinding('participant-a', 1)
      const bindingB = broker.issueBinding('participant-b', 1)

      const rawTraces: TraceFrame[] = []
      const approvals: ApprovalRecord[] = []
      const client = createProbeClient(1, rawTraces, approvals)
      let passed = false

      try {
        const init = await client.initialize({
          clientInfo: CLIENT_INFO,
          capabilities: { experimentalApi: false, requestAttestation: false },
        })
        expect(init.userAgent).toBeTruthy()

        const threadAId = (
          await client.threadStart({ cwd: WORK_DIR, sandbox: 'read-only', config: buildMcpConfig(brokerUrl, bindingA.token) })
        ).thread.id
        const threadBId = (
          await client.threadStart({ cwd: WORK_DIR, sandbox: 'read-only', config: buildMcpConfig(brokerUrl, bindingB.token) })
        ).thread.id
        expect(threadAId).toBeTruthy()
        expect(threadBId).not.toBe(threadAId)

        const msgFromA = await runPhaseASend(client, threadAId, broker)
        await runPhaseBReadAndReply(client, threadBId, broker, msgFromA.id)

        broker.revokeBinding(bindingA.token)
        await runPhaseRevokedTurn(client, threadAId, broker, 'AFTER-REVOKE')

        expect((await client.threadRead({ threadId: threadAId, includeTurns: false })).thread.id).toBe(threadAId)
        expect((await client.threadRead({ threadId: threadBId, includeTurns: false })).thread.id).toBe(threadBId)

        await client.dispose()
        const client2 = createProbeClient(2, rawTraces, approvals)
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
          await runPhaseRevokedTurn(client2, threadAId, broker, 'AFTER-RESTART-REVOKE')
        } finally {
          await client2.dispose()
        }

        expect(approvals.some((a) => a.approvalKind === 'mcp_tool_call' && a.toolName === 'conductable_send_message')).toBe(true)
        expect(approvals.some((a) => a.approvalKind === 'mcp_tool_call' && a.toolName === 'conductable_read_inbox')).toBe(true)
        passed = true
      } finally {
        await client.dispose()
        await broker.close()
        const redactionCtx = {
          secrets: [
            { value: bindingA.token, label: 'BINDING_TOKEN_A' },
            { value: bindingB.token, label: 'BINDING_TOKEN_B' },
          ],
        }
        const projected = rawTraces
          .map((t) => projectTraceFrame(t, redactionCtx))
          .filter((f): f is Record<string, unknown> => f !== null)
        const lines = [
          JSON.stringify({
            meta: {
              scenario: 'p0-a-active-comms',
              codexVersion: actualVersion,
              scopedToolPath: 'per-thread config.mcp_servers on single App Server',
              approvals,
              auditSummary: broker.audit,
            },
          }),
          ...projected.map((f) => JSON.stringify(f)),
        ]
        const serialized = `${lines.join('\n')}\n`
        writeFileSync(TMP_TRACE_OUT, serialized, 'utf8')
        if (passed && UPDATE_TRACE) {
          mkdirSync(FIXTURE_DIR, { recursive: true })
          writeFileSync(FIXTURE_TRACE, serialized, 'utf8')
        }
      }
    },
    180_000,
  )
})
