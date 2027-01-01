/**
 * L1 contract & gate tests for `@conductable/agent-tools` (D300c, D300d, ADR-0006, R03).
 *
 * Exercises:
 * 1. Three-harness ring (DSH <-> Codex <-> Claude) with NO conductor, using real spawned
 *    `mcp-stdio` bridge processes for Codex & Claude and the DSH native host tool adapter
 *    for DSH, over `AccessServiceV1` + `@conductable/organization` + `@conductable/messaging`.
 * 2. ADR-0006 attachment lifecycle: `issueAttachmentRef` (`session.attachTools` gated),
 *    requester-namespace binding, pending-token rejection, one-shot `confirm` (`CONFLICT` on
 *    second), `release`, cold-resume `sessionRef` lookup, and binding-revocation invalidation.
 * 3. Credential isolation: no secrets in tool schemas, `ResolvedToolAttachmentV1.toJSON()`, or DTOs.
 * 4. D300d standalone fail-closed: without organization authority, every agent tool returns `UNAVAILABLE`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessPrincipalV1,
  type IngressVerifierV1,
} from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  ok,
  toIsoTimestamp,
  type IdentityNamespace,
  type PayloadDigest,
  type ResultV1,
  type Revision,
} from '../../packages/api-v1/src/common/index.js'
import {
  asDecisionId,
  type CoordinationClientV1,
  type DecisionId,
  type DecisionRouteExplanationV1,
  type DecisionV1,
  type EscalateDecisionInputV1,
  type RespondDecisionInputV1,
} from '../../packages/api-v1/src/coordination/index.js'
import {
  MESSAGING_SERVICE_KEY,
  type InboxEntryV1,
  type SendReceiptV1,
} from '../../packages/api-v1/src/messaging/index.js'
import {
  SESSION_SERVICE_KEY,
  makeSessionRef,
  type NativeSessionId,
  type ProviderInstanceId,
  type RuntimeProviderV1,
  type SessionClientV1,
  type SessionObservation,
  type SessionRef,
  type ToolAttachmentResolverV1,
} from '../../packages/api-v1/src/session/index.js'
import { createSessionRegistry } from '../../packages/session/src/index.js'
import { describe, expect, it } from 'vitest'
import {
  AGENT_TOOLS_DSH_INGRESS_ID,
  AGENT_TOOLS_MCP_INGRESS_ID,
  apply as applyAgentToolsPlugin,
  createAgentEndpointTransport,
  createAgentToolsRuntime,
  createSqliteWakeCorrelationStore,
  executeAgentTool,
  inject as agentToolsInject,
  name as agentToolsName,
  startLoopbackBroker,
  type AgentToolsRuntime,
  type DshToolRegistrationSpec,
} from '../../packages/agent-tools/src/index.js'
import {
  DeliveryWorker,
  MessagingRepository,
  createMessagingRuntime,
  openMessagingDb,
} from '../../packages/messaging/src/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { createAccessService, InMemoryOwnerSecretStore } from '../../packages/session/src/index.js'
import { createTestAccessService, unwrapOk } from './access-fixture.js'

const OWNER_CRED = { kind: 'localOwner' as const, secret: 'test-local-owner-secret' }

interface McpClient {
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<ResultV1<T>>
  close(): Promise<void>
}

function spawnMcpBridge(command: string, args: readonly string[], env: Readonly<Record<string, string>>): McpClient {
  const child: ChildProcessWithoutNullStreams = spawn(command, [...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let nextId = 1
  const rl = createInterface({ input: child.stdout })
  rl.on('line', line => {
    if (!line.trim()) return
    const parsed = JSON.parse(line) as { id?: number }
    if (typeof parsed.id === 'number') {
      const resolve = pending.get(parsed.id)
      if (resolve) {
        pending.delete(parsed.id)
        resolve(parsed as Record<string, unknown>)
      }
    }
  })

  const request = (method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`, err => {
        if (err) {
          pending.delete(id)
          reject(err)
        }
      })
    })

  return {
    request,
    async callTool<T = unknown>(name: string, toolArgs: Record<string, unknown>): Promise<ResultV1<T>> {
      const resp = await request('tools/call', { name, arguments: toolArgs })
      const result = resp['result'] as { content: Array<{ text: string }> }
      return JSON.parse(result.content[0]?.text ?? '{}') as ResultV1<T>
    },
    async close(): Promise<void> {
      rl.close()
      child.stdin.end()
      await new Promise<void>(resolve => {
        if (child.exitCode !== null) {
          resolve()
          return
        }
        child.once('exit', () => resolve())
        child.kill('SIGTERM')
      })
    },
  }
}

function makeOwnerPrincipal(namespace: IdentityNamespace): AccessPrincipalV1 {
  return {
    subject: { kind: 'localOwner', participantId: 'owner' },
    namespace,
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => {},
  }
}

describe('@conductable/agent-tools L1 contract & three-harness ring gate', () => {
  it('D300c gate: three harnesses (DSH, Codex, Claude) message in forward & reverse rings without conductor, with credential isolation', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    let agentTools: AgentToolsRuntime | undefined
    let codexMcp: McpClient | undefined
    let claudeMcp: McpClient | undefined

    try {
      const orgRepo = new OrganizationRepository(orgDb, () => 10_000)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo, clock: () => 10_000 })
      const msgRepo = new MessagingRepository(msgDb, () => 10_000)
      const msgRuntime = createMessagingRuntime({ repository: msgRepo, clock: () => 10_000 })

      const access = createTestAccessService()
      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)

      const ownerClient = unwrapOk(await access.authenticate(OWNER_CRED))
      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: asRequestId('ring-setup'),
          changes: [
            { kind: 'createParticipant', id: 'p_dsh', participantKind: 'agent', name: 'DSH Agent' },
            { kind: 'createParticipant', id: 'p_codex', participantKind: 'agent', name: 'Codex Agent' },
            { kind: 'createParticipant', id: 'p_claude', participantKind: 'agent', name: 'Claude Agent' },
            { kind: 'grantCapability', principalId: 'p_dsh', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_codex', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_claude', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )
      // DSH uses native host tools (no session tool attachment); bind its native agent endpoint
      unwrapOk(
        await ownerClient.organization.command('bindEndpoint', {
          requestId: asRequestId('bind-dsh'),
          participantId: 'p_dsh',
          endpointRef: 'dsh:agent-1',
        }),
      )

      agentTools = await createAgentToolsRuntime({
        getAccess: () => access,
        getAuthority: () => orgRuntime.authority,
        bindExecutionEndpoint: async ({ participantId, endpointRef }) =>
          ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId(`bind_${participantId}_${endpointRef}`),
            participantId,
            endpointRef,
          }),
      })
      access.register('ingress', agentTools.mcpIngress)
      access.register('ingress', agentTools.dshIngress)
      orgRuntime.authority.onBindingInvalidated(bindingId => agentTools?.store.invalidateBinding(bindingId))

      const ownerNs = 'ns:localOwner' as IdentityNamespace
      const ownerPrincipal = makeOwnerPrincipal(ownerNs)

      // Attach Codex and Claude via ADR-0006 resolve -> confirm
      const codexRef = unwrapOk(await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_codex' }))
      const codexResolved = await agentTools.attachments.resolver.resolve({ kind: 'attachmentRef', attachmentRef: codexRef, requester: ownerNs })
      if (!codexResolved) throw new Error('expected codex attachment')

      const claudeRef = unwrapOk(await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_claude' }))
      const claudeResolved = await agentTools.attachments.resolver.resolve({ kind: 'attachmentRef', attachmentRef: claudeRef, requester: ownerNs })
      if (!claudeResolved) throw new Error('expected claude attachment')

      // Credential isolation: distinct tokens, and JSON.stringify redacts launch.env
      const codexToken = codexResolved.launch.env['CONDUCTABLE_BINDING_TOKEN']
      const claudeToken = claudeResolved.launch.env['CONDUCTABLE_BINDING_TOKEN']
      if (!codexToken || !claudeToken) throw new Error('expected binding tokens')
      expect(codexToken).not.toBe(claudeToken)
      expect(JSON.stringify(codexResolved)).not.toContain(codexToken)
      expect(JSON.parse(JSON.stringify(codexResolved))).toMatchObject({ kind: 'mcp-stdio', redacted: true })

      // Spawn real stdio MCP bridges before confirm -> pending token MUST be rejected with FORBIDDEN
      codexMcp = spawnMcpBridge(codexResolved.launch.command, codexResolved.launch.args, codexResolved.launch.env)
      claudeMcp = spawnMcpBridge(claudeResolved.launch.command, claudeResolved.launch.args, claudeResolved.launch.env)
      await codexMcp.request('initialize')
      await claudeMcp.request('initialize')

      // Verify MCP tools/list exposes all 10 tools with zero sender/reader/approver/secret fields
      const listResp = await codexMcp.request('tools/list')
      const tools = (listResp['result'] as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> }).tools
      expect(tools.map(t => t.name)).toEqual([
        'conductable_send',
        'conductable_reply',
        'conductable_ack',
        'conductable_inbox',
        'conductable_decision_get',
        'conductable_decision_explain_route',
        'conductable_decision_respond',
        'conductable_decision_escalate',
        'conductable_session_get',
        'conductable_session_history',
      ])
      const serializedSchemas = JSON.stringify(tools)
      expect(serializedSchemas).not.toContain('"from"')
      expect(serializedSchemas).not.toContain('"sender"')
      expect(serializedSchemas).not.toContain('"reader"')
      expect(serializedSchemas).not.toContain('"approverId"')
      expect(serializedSchemas).not.toContain('"decidedBy"')
      expect(serializedSchemas).not.toContain(codexToken)

      const beforeConfirm = await codexMcp.callTool('conductable_inbox', {})
      expect(beforeConfirm.ok).toBe(false)
      if (!beforeConfirm.ok) expect(beforeConfirm.error.code).toBe('FORBIDDEN')

      // Confirm both sessions -> activates credentials and creates organization bindings
      const codexSession: SessionRef = makeSessionRef('codex' as ProviderInstanceId, 'sess-codex-1' as NativeSessionId)
      const claudeSession: SessionRef = makeSessionRef('claude' as ProviderInstanceId, 'sess-claude-1' as NativeSessionId)
      await agentTools.attachments.resolver.confirm(codexRef, codexSession, ownerNs)
      await agentTools.attachments.resolver.confirm(claudeRef, claudeSession, ownerNs)

      // Second confirm -> CONFLICT
      await expect(agentTools.attachments.resolver.confirm(codexRef, codexSession, ownerNs)).rejects.toMatchObject({ code: 'CONFLICT' })

      // Forged `from` in MCP tool arguments -> FORBIDDEN
      const forgedMcp = await codexMcp.callTool('conductable_send', {
        from: 'p_dsh',
        to: 'p_claude',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        kind: 'direct',
        content: [{ kind: 'text', text: 'spoof' }],
        delivery: 'inbox',
      })
      expect(forgedMcp.ok).toBe(false)
      if (!forgedMcp.ok) expect(forgedMcp.error.code).toBe('FORBIDDEN')

      // Codex Minor: malformed supplied requestId rejected with INVALID; same-ID retry deduplicates
      const emptyReqId = await codexMcp.callTool('conductable_send', {
        requestId: '',
        to: 'p_claude',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        kind: 'direct',
        content: [{ kind: 'text', text: 'bad-id' }],
        delivery: 'inbox',
      })
      expect(emptyReqId.ok).toBe(false)
      if (!emptyReqId.ok) expect(emptyReqId.error.code).toBe('INVALID')

      const nonStringReqId = await codexMcp.callTool('conductable_send', {
        requestId: 123,
        to: 'p_claude',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        kind: 'direct',
        content: [{ kind: 'text', text: 'bad-id-num' }],
        delivery: 'inbox',
      })
      expect(nonStringReqId.ok).toBe(false)
      if (!nonStringReqId.ok) expect(nonStringReqId.error.code).toBe('INVALID')

      const retry1 = unwrapOk(
        await codexMcp.callTool<SendReceiptV1>('conductable_send', {
          requestId: 'tool-idemp-1',
          to: 'p_claude',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'idempotent' }],
          delivery: 'inbox',
        }),
      )
      const retry2 = unwrapOk(
        await codexMcp.callTool<SendReceiptV1>('conductable_send', {
          requestId: 'tool-idemp-1',
          to: 'p_claude',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'idempotent' }],
          delivery: 'inbox',
        }),
      )
      expect(retry2.replayed).toBe(true)
      expect(retry2.messageId).toBe(retry1.messageId)

      const drainAll = async () => {
        for (let step = await msgRuntime.worker.processOnce(); step.kind !== 'idle'; step = await msgRuntime.worker.processOnce()) {
          expect(step.kind).toBe('delivered')
        }
      }
      await drainAll()

      const receiveAndAck = async (
        readInbox: () => Promise<ResultV1<{ items: InboxEntryV1[] }>>,
        ackDelivery: (deliveryId: string) => Promise<ResultV1<unknown>>,
        expected: { messageId: string; from: string; text: string; replyTo?: string },
      ): Promise<void> => {
        const inbox = unwrapOk(await readInbox())
        const entry = inbox.items.find(i => i.message.id === expected.messageId)
        if (!entry) throw new Error(`expected inbox entry for message ${expected.messageId}`)
        expect(entry.message.from).toBe(expected.from)
        expect(entry.message.content).toEqual([{ kind: 'text', text: expected.text }])
        expect(entry.message.replyTo).toBe(expected.replyTo)
        expect(entry.delivery.state).toBe('delivered')
        unwrapOk(await ackDelivery(entry.delivery.id))
        expect(msgRepo.deliveryStatus(entry.delivery.id)?.state).toBe('processed')
      }

      // === FORWARD RING: DSH -> Codex -> Claude -> DSH (no conductor) ===
      const activeTools = agentTools
      const activeCodex = codexMcp
      const activeClaude = claudeMcp
      const dshCtx = { agent: 'agent-1' }
      const dshReadInbox = () => activeTools.invokeDshNativeTool(dshCtx, 'conductable_inbox', {}) as Promise<ResultV1<{ items: InboxEntryV1[] }>>
      const dshAck = (deliveryId: string) => activeTools.invokeDshNativeTool(dshCtx, 'conductable_ack', { deliveryId })
      const codexReadInbox = () => activeCodex.callTool<{ items: InboxEntryV1[] }>('conductable_inbox', {})
      const codexAck = (deliveryId: string) => activeCodex.callTool('conductable_ack', { deliveryId })
      const claudeReadInbox = () => activeClaude.callTool<{ items: InboxEntryV1[] }>('conductable_inbox', {})
      const claudeAck = (deliveryId: string) => activeClaude.callTool('conductable_ack', { deliveryId })

      const m1 = unwrapOk(
        (await agentTools.invokeDshNativeTool(dshCtx, 'conductable_send', {
          to: 'p_codex',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'ring-fwd-1' }],
          delivery: 'inbox',
        })) as ResultV1<SendReceiptV1>,
      )
      expect(m1.state).toBe('accepted')
      await drainAll()
      await receiveAndAck(codexReadInbox, codexAck, { messageId: m1.messageId, from: 'p_dsh', text: 'ring-fwd-1' })

      const m2 = unwrapOk(
        await codexMcp.callTool<SendReceiptV1>('conductable_send', {
          to: 'p_claude',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'ring-fwd-2' }],
          delivery: 'inbox',
        }),
      )
      await drainAll()
      await receiveAndAck(claudeReadInbox, claudeAck, { messageId: m2.messageId, from: 'p_codex', text: 'ring-fwd-2' })

      const m3 = unwrapOk(
        await claudeMcp.callTool<SendReceiptV1>('conductable_send', {
          to: 'p_dsh',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'ring-fwd-3' }],
          delivery: 'inbox',
        }),
      )
      await drainAll()
      await receiveAndAck(dshReadInbox, dshAck, { messageId: m3.messageId, from: 'p_claude', text: 'ring-fwd-3' })

      // === REVERSE RING via actual `reply` linked by `replyTo`: DSH -> Claude -> Codex -> DSH ===
      const rev1 = unwrapOk(
        (await agentTools.invokeDshNativeTool(dshCtx, 'conductable_reply', {
          replyTo: m3.messageId,
          content: [{ kind: 'text', text: 'ring-rev-1' }],
        })) as ResultV1<SendReceiptV1>,
      )
      await drainAll()
      await receiveAndAck(claudeReadInbox, claudeAck, {
        messageId: rev1.messageId,
        from: 'p_dsh',
        text: 'ring-rev-1',
        replyTo: m3.messageId,
      })

      const rev2 = unwrapOk(
        await claudeMcp.callTool<SendReceiptV1>('conductable_reply', {
          replyTo: m2.messageId,
          content: [{ kind: 'text', text: 'ring-rev-2' }],
        }),
      )
      await drainAll()
      await receiveAndAck(codexReadInbox, codexAck, {
        messageId: rev2.messageId,
        from: 'p_claude',
        text: 'ring-rev-2',
        replyTo: m2.messageId,
      })

      const rev3 = unwrapOk(
        await codexMcp.callTool<SendReceiptV1>('conductable_reply', {
          replyTo: m1.messageId,
          content: [{ kind: 'text', text: 'ring-rev-3' }],
        }),
      )
      await drainAll()
      await receiveAndAck(dshReadInbox, dshAck, {
        messageId: rev3.messageId,
        from: 'p_codex',
        text: 'ring-rev-3',
        replyTo: m1.messageId,
      })
    } finally {
      await codexMcp?.close()
      await claudeMcp?.close()
      await agentTools?.close()
      msgDb.close()
      orgDb.close()
    }
  })

  it('ADR-0006 lifecycle & D300d standalone: enforces requester binding, release, revocation, cold resume, and UNAVAILABLE without org', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    let agentTools: AgentToolsRuntime | undefined
    try {
      const orgRepo = new OrganizationRepository(orgDb, () => 20_000)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo, clock: () => 20_000 })
      const msgRepo = new MessagingRepository(msgDb, () => 20_000)
      const msgRuntime = createMessagingRuntime({ repository: msgRepo, clock: () => 20_000 })

      const access = createTestAccessService()
      const disposeAuthority = access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)

      const ownerClient = unwrapOk(await access.authenticate(OWNER_CRED))
      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: asRequestId('life-setup'),
          changes: [{ kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Agent' }],
        }),
      )

      let authorityPresent = true
      agentTools = await createAgentToolsRuntime({
        getAccess: () => access,
        getAuthority: () => (authorityPresent ? orgRuntime.authority : undefined),
        bindExecutionEndpoint: async ({ participantId, endpointRef }) =>
          ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId(`life_bind_${participantId}_${endpointRef}`),
            participantId,
            endpointRef,
          }),
      })
      access.register('ingress', agentTools.mcpIngress)
      access.register('ingress', agentTools.dshIngress)
      orgRuntime.authority.onBindingInvalidated(bindingId => agentTools?.store.invalidateBinding(bindingId))

      const ownerNs = 'ns:localOwner' as IdentityNamespace
      const otherNs = 'ns:intruder' as IdentityNamespace
      const ownerPrincipal = makeOwnerPrincipal(ownerNs)

      // Requester mismatch on resolve & confirm -> FORBIDDEN
      const ref1 = unwrapOk(await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_agent' }))
      await expect(
        agentTools.attachments.resolver.resolve({ kind: 'attachmentRef', attachmentRef: ref1, requester: otherNs }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })
      const sess: SessionRef = makeSessionRef('codex' as ProviderInstanceId, 'sess-life-1' as NativeSessionId)
      await expect(agentTools.attachments.resolver.confirm(ref1, sess, otherNs)).rejects.toMatchObject({ code: 'FORBIDDEN' })

      // Release invalidates pending ref
      await agentTools.attachments.resolver.release(ref1)
      await expect(
        agentTools.attachments.resolver.resolve({ kind: 'attachmentRef', attachmentRef: ref1, requester: ownerNs }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' })

      // Ordinary unattached session -> resolve({ kind: 'sessionRef' }) returns undefined
      const ordinarySess: SessionRef = makeSessionRef('codex' as ProviderInstanceId, 'ordinary-1' as NativeSessionId)
      expect(await agentTools.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: ordinarySess })).toBeUndefined()

      // Confirm new ref -> concurrent second confirm rejects with CONFLICT; repeated resolve reuses one token (no pile-up)
      const ref2 = unwrapOk(await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_agent' }))
      const [firstConfirm, secondConfirm] = await Promise.allSettled([
        agentTools.attachments.resolver.confirm(ref2, sess, ownerNs),
        agentTools.attachments.resolver.confirm(ref2, sess, ownerNs),
      ])
      expect(firstConfirm.status).toBe('fulfilled')
      expect(secondConfirm.status).toBe('rejected')
      if (secondConfirm.status === 'rejected') expect(secondConfirm.reason).toMatchObject({ code: 'CONFLICT' })
      if (firstConfirm.status !== 'fulfilled') throw new Error('expected first confirm to succeed')
      const bound = firstConfirm.value

      const resumed1 = await agentTools.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: sess })
      const resumed2 = await agentTools.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: sess })
      expect(resumed1?.binding.bindingId).toBe(bound.bindingId)
      expect(resumed1?.launch.env['CONDUCTABLE_BINDING_TOKEN']).toBe(resumed2?.launch.env['CONDUCTABLE_BINDING_TOKEN'])
      expect(agentTools.store.activeTokenCount()).toBe(1)

      // Oversized broker body (>256 KiB) rejected with 413 INVALID after authentication
      const hugeResp = await fetch(agentTools.broker.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${resumed1?.launch.env['CONDUCTABLE_BINDING_TOKEN'] ?? ''}`,
        },
        body: JSON.stringify({ tool: 'conductable_inbox', args: { pad: 'x'.repeat(300_000) } }),
      })
      expect(hugeResp.status).toBe(413)
      expect(await hugeResp.json()).toMatchObject({ ok: false, error: { code: 'INVALID' } })

      // Revoke binding -> cold-restarted agent-tools runtime (fresh empty memory) MUST resolve FORBIDDEN, NOT undefined
      unwrapOk(
        await ownerClient.organization.command('revoke', {
          requestId: asRequestId('rev-life'),
          target: { kind: 'binding', bindingId: bound.bindingId },
        }),
      )
      await expect(agentTools.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: sess })).rejects.toMatchObject({ code: 'FORBIDDEN' })

      const restartedRuntime = await createAgentToolsRuntime({
        getAccess: () => access,
        getAuthority: () => orgRuntime.authority,
        bindExecutionEndpoint: async ({ participantId, endpointRef }) =>
          ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId(`restart_bind_${participantId}_${endpointRef}`),
            participantId,
            endpointRef,
          }),
      })
      try {
        await expect(restartedRuntime.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: sess })).rejects.toMatchObject({ code: 'FORBIDDEN' })
        expect(await restartedRuntime.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: ordinarySess })).toBeUndefined()
      } finally {
        await restartedRuntime.close()
      }

      // Plugin apply() wires:
      // - authority.onBindingInvalidated -> store.invalidateBinding
      // - DSH host `tools` registration for all 4 tools + disposal on unload (Codex Major 2)
      // - Agent EndpointTransportV1 waking a fake SessionClientV1 with per-member receipts (Codex Major 3)
      const plugAccess = createTestAccessService()
      plugAccess.register('authority', orgRuntime.authority)
      plugAccess.register('view', orgRuntime.viewProvider)
      const plugMsgDb = openMessagingDb(':memory:')
      const plugMsgRepo = new MessagingRepository(plugMsgDb, () => 20_000)
      const plugMsgRuntime = createMessagingRuntime({
        repository: plugMsgRepo,
        clock: () => 20_000,
        lookupActiveBindings: participantId => orgRepo.listBindings({ participantId, status: 'active' }),
      })
      plugAccess.register('view', plugMsgRuntime.viewProvider)

      let registeredResolver: ToolAttachmentResolverV1 | undefined
      const registeredHostTools = new Map<string, DshToolRegistrationSpec>()
      const sessionSendCalls: Array<{ sessionId: string; requestId: string; content: string }> = []
      let sessionSendMode: 'accepted' | 'in-doubt' = 'accepted'
      const commandStates = new Map<string, 'dispatched' | 'completed' | 'in-doubt' | 'failed'>()
      const fakeSessionClient: SessionClientV1 = {
        async query(name, input) {
          if (name === 'commandStatus') {
            const q = input as { requestId: ReturnType<typeof asRequestId> }
            const state = commandStates.get(q.requestId)
            if (!state) return { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } }
            const ts = toIsoTimestamp(20_000)
            return ok({
              requestId: q.requestId,
              operation: 'send' as const,
              payloadDigest: `sha256:${'0'.repeat(64)}` as PayloadDigest,
              state,
              createdAt: ts,
              updatedAt: ts,
            })
          }
          return { ok: false, error: { code: 'UNSUPPORTED', message: 'unused' } }
        },
        async command(name, input) {
          if (name === 'send') {
            const sendIn = input as { sessionId: string; requestId: ReturnType<typeof asRequestId>; content: string }
            sessionSendCalls.push({ sessionId: sendIn.sessionId, requestId: sendIn.requestId, content: sendIn.content })
            const ts = toIsoTimestamp(20_000)
            const baseReceipt = {
              requestId: sendIn.requestId,
              operation: 'send' as const,
              payloadDigest: `sha256:${'0'.repeat(64)}` as PayloadDigest,
              sessionId: sendIn.sessionId as SessionRef['id'],
              createdAt: ts,
              updatedAt: ts,
              replayed: false,
            }
            if (sessionSendMode === 'in-doubt') {
              commandStates.set(sendIn.requestId, 'in-doubt')
              return ok({ ...baseReceipt, state: 'in-doubt' as const, error: { code: 'IN_DOUBT' as const, message: 'lost-session-ack' } })
            }
            commandStates.set(sendIn.requestId, 'dispatched')
            return ok({ ...baseReceipt, state: 'dispatched' as const })
          }
          return { ok: false, error: { code: 'UNSUPPORTED', message: 'unused' } }
        },
        subscribe: () => () => {},
      }

      const plugProvided = new Map<string, unknown>([
        [ACCESS_SERVICE_KEY, plugAccess],
        [MESSAGING_SERVICE_KEY, plugMsgRuntime.registry],
        [
          'tools',
          {
            register(spec: DshToolRegistrationSpec) {
              registeredHostTools.set(spec.name, spec)
              return () => { registeredHostTools.delete(spec.name) }
            },
          },
        ],
        [
          SESSION_SERVICE_KEY,
          {
            apiVersion: '1.0.0',
            register(kind: string, item: unknown) {
              if (kind === 'toolAttachmentResolver') registeredResolver = item as ToolAttachmentResolverV1
              return () => {}
            },
          },
        ],
      ])
      const plugDisposers: Array<() => Promise<void> | void> = []
      const plugCtx = {
        get: (k: string) => plugProvided.get(k),
        provide: (k: string, v: unknown) => { plugProvided.set(k, v) },
        effect: (fn: () => () => Promise<void> | void) => { plugDisposers.push(fn()) },
      } as unknown as Context
      applyAgentToolsPlugin(plugCtx, {
        getAuthority: () => orgRuntime.authority,
        getSessionClient: () => fakeSessionClient,
      })
      for (let i = 0; i < 30 && registeredHostTools.size < 10; i++) await new Promise(r => setTimeout(r, 10))
      if (!registeredResolver) throw new Error('expected plugin to register toolAttachmentResolver')
      expect(Array.from(registeredHostTools.keys()).toSorted()).toEqual([
        'conductable_ack',
        'conductable_decision_escalate',
        'conductable_decision_explain_route',
        'conductable_decision_get',
        'conductable_decision_respond',
        'conductable_inbox',
        'conductable_reply',
        'conductable_send',
        'conductable_session_get',
        'conductable_session_history',
      ])
      try {
        // Codex Major 2: invoke registered DSH host tool callback directly with ToolExecution.agent object & missing agent
        unwrapOk(
          await ownerClient.organization.command('commit', {
            requestId: asRequestId('plug-grant-agent'),
            changes: [{ kind: 'grantCapability', principalId: 'p_agent', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID }],
          }),
        )
        unwrapOk(
          await ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId('plug-dsh-bind'),
            participantId: 'p_agent',
            endpointRef: 'dsh:host-agent-1',
            replaceActiveExecution: false,
          }),
        )
        const hostInboxTool = registeredHostTools.get('conductable_inbox')
        if (!hostInboxTool) throw new Error('expected conductable_inbox tool')
        expect((await hostInboxTool.execute({}, { agent: { id: 'host-agent-1' } })).ok).toBe(true)
        const missingAgentRes = await hostInboxTool.execute({}, {})
        expect(missingAgentRes.ok).toBe(false)
        if (!missingAgentRes.ok) expect(missingAgentRes.error.code).toBe('FORBIDDEN')

        // Codex Major 1 & 3: colon-containing default provider IDs (codex:local, claude:local, dsh:local)
        // preserve full providerInstanceId + nativeId; agent transport wakes session and reconciles via commandStatus
        const plugSess: SessionRef = makeSessionRef('codex:local' as ProviderInstanceId, 'plug-inv-1' as NativeSessionId)
        const plugBind = unwrapOk(
          await ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId('plug-inv-bind'),
            participantId: 'p_agent',
            endpointRef: 'codex:local:plug-inv-1',
          }),
        )
        const plugOwner = unwrapOk(await plugAccess.authenticate(OWNER_CRED)).messaging
        const wakeSent = unwrapOk(
          await plugOwner.command('send', {
            requestId: asRequestId('plug-wake-agent'),
            to: 'p_agent',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake via agent transport' }],
            delivery: 'wake',
          }),
        )
        expect(await plugMsgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })
        expect(sessionSendCalls).toHaveLength(1)
        expect(sessionSendCalls[0]?.sessionId).toBe(plugSess.id)
        expect(sessionSendCalls[0]?.content).toContain('wake via agent transport')
        expect(plugMsgRepo.deliveryStatus(wakeSent.deliveryId)?.state).toBe('delivered')

        // Also cover claude:local and dsh:local default provider IDs
        unwrapOk(
          await ownerClient.organization.command('commit', {
            requestId: asRequestId('plug-other-harnesses'),
            changes: [
              { kind: 'createParticipant', id: 'p_cl_local', participantKind: 'agent', name: 'Claude Local' },
              { kind: 'createParticipant', id: 'p_dsh_local', participantKind: 'agent', name: 'DSH Local' },
            ],
          }),
        )
        unwrapOk(
          await ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId('bind-cl-local'),
            participantId: 'p_cl_local',
            endpointRef: 'claude:local:cl-sess-1',
          }),
        )
        unwrapOk(
          await ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId('bind-dsh-local'),
            participantId: 'p_dsh_local',
            endpointRef: 'dsh:local:dsh-sess-1',
          }),
        )
        unwrapOk(
          await plugOwner.command('send', {
            requestId: asRequestId('wake-cl-local'),
            to: 'p_cl_local',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake claude local' }],
            delivery: 'wake',
          }),
        )
        expect(await plugMsgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })
        expect(sessionSendCalls.at(-1)?.sessionId).toBe(
          makeSessionRef('claude:local' as ProviderInstanceId, 'cl-sess-1' as NativeSessionId).id,
        )

        unwrapOk(
          await plugOwner.command('send', {
            requestId: asRequestId('wake-dsh-local'),
            to: 'p_dsh_local',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake dsh local' }],
            delivery: 'wake',
          }),
        )
        expect(await plugMsgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })
        expect(sessionSendCalls.at(-1)?.sessionId).toBe(
          makeSessionRef('dsh:local' as ProviderInstanceId, 'dsh-sess-1' as NativeSessionId).id,
        )

        // Codex Major 2: 2-member batch combines into ONE session wake (no self-induced busy CONFLICT)
        const disposeNoCooldown = plugMsgRuntime.registry.register('wakeupPolicy', {
          id: 'no-cooldown-test',
          maxHops: 4,
          cooldownMs: 0,
          batchWindowMs: 0,
          perParticipantBudget: 10,
          budgetWindowMs: 60_000,
          queueWhenRunning: true,
        })
        const callsBeforeBatch = sessionSendCalls.length
        const batchA = unwrapOk(
          await plugOwner.command('send', {
            requestId: asRequestId('plug-batch-a'),
            to: 'p_agent',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'batch member A' }],
            delivery: 'batch',
            priority: 1,
          }),
        )
        const batchB = unwrapOk(
          await plugOwner.command('send', {
            requestId: asRequestId('plug-batch-b'),
            to: 'p_agent',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'batch member B' }],
            delivery: 'batch',
            priority: 0,
          }),
        )
        expect(await plugMsgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })
        expect(sessionSendCalls.length).toBe(callsBeforeBatch + 1)
        expect(sessionSendCalls.at(-1)?.content).toContain('batch member A')
        expect(sessionSendCalls.at(-1)?.content).toContain('batch member B')
        expect(plugMsgRepo.deliveryStatus(batchA.deliveryId)?.state).toBe('delivered')
        expect(plugMsgRepo.deliveryStatus(batchB.deliveryId)?.state).toBe('delivered')

        // Codex Major 3: uncertain wake stays IN_DOUBT until commandStatus completes, then reconciles without another send
        sessionSendMode = 'in-doubt'
        const callsBeforeUncertain = sessionSendCalls.length
        const uncertainWake = unwrapOk(
          await plugOwner.command('send', {
            requestId: asRequestId('plug-wake-indoubt'),
            to: 'p_agent',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'uncertain wake' }],
            delivery: 'wake',
          }),
        )
        expect(await plugMsgRuntime.worker.processOnce()).toMatchObject({ kind: 'in_doubt' })
        expect(plugMsgRepo.deliveryStatus(uncertainWake.deliveryId)?.state).toBe('IN_DOUBT')
        expect(sessionSendCalls.length).toBe(callsBeforeUncertain + 1)

        // Still in-doubt -> reconcile leaves it IN_DOUBT without another send
        expect(await plugMsgRuntime.worker.reconcileInDoubt()).toBe(0)
        expect(plugMsgRepo.deliveryStatus(uncertainWake.deliveryId)?.state).toBe('IN_DOUBT')
        expect(sessionSendCalls.length).toBe(callsBeforeUncertain + 1)

        // Session ledger settles to completed -> reconcile resolves delivery to delivered with zero extra sends
        const uncertainReqId = sessionSendCalls.at(-1)?.requestId
        if (!uncertainReqId) throw new Error('expected uncertain wake requestId')
        commandStates.set(uncertainReqId, 'completed')
        expect(await plugMsgRuntime.worker.reconcileInDoubt()).toBe(1)
        expect(plugMsgRepo.deliveryStatus(uncertainWake.deliveryId)?.state).toBe('delivered')
        expect(sessionSendCalls.length).toBe(callsBeforeUncertain + 1)

        disposeNoCooldown()
        sessionSendMode = 'accepted'

        const plugResolved = await registeredResolver.resolve({ kind: 'sessionRef', sessionRef: plugSess })
        const plugToken = plugResolved?.launch.env['CONDUCTABLE_BINDING_TOKEN']
        if (!plugToken) throw new Error('expected token from plugin resolver')
        expect((await plugAccess.authenticate({ kind: 'endpointBinding', ingressId: AGENT_TOOLS_MCP_INGRESS_ID, token: plugToken })).ok).toBe(true)

        unwrapOk(
          await ownerClient.organization.command('revoke', {
            requestId: asRequestId('plug-inv-revoke'),
            target: { kind: 'binding', bindingId: plugBind.bindingId },
          }),
        )
        const afterPlugRevoke = await plugAccess.authenticate({ kind: 'endpointBinding', ingressId: AGENT_TOOLS_MCP_INGRESS_ID, token: plugToken })
        expect(afterPlugRevoke.ok).toBe(false)
        if (!afterPlugRevoke.ok) expect(afterPlugRevoke.error.code).toBe('FORBIDDEN')
      } finally {
        for (const d of plugDisposers) await d()
        plugMsgDb.close()
      }
      // Verify unload disposed all 4 registered host tools
      expect(registeredHostTools.size).toBe(0)

      // L8 Cordis activation regression: loading agent-tools in a real Cordis Context WITHOUT `tools`
      // MUST activate immediately and register mcpIngress + dshIngress on conductableAccessV1.
      const cordisCtx = new Context()
      const cordisAccess = createTestAccessService()
      cordisAccess.register('authority', orgRuntime.authority)
      cordisAccess.register('view', orgRuntime.viewProvider)
      cordisAccess.register('view', msgRuntime.viewProvider)
      cordisCtx.provide(ACCESS_SERVICE_KEY, cordisAccess)
      const fork = cordisCtx.plugin({ name: agentToolsName, inject: agentToolsInject, apply: applyAgentToolsPlugin }, {
        getAuthority: () => orgRuntime.authority,
      })
      try {
        await new Promise(r => setTimeout(r, 40))
        // dshIngress MUST be registered (returns FORBIDDEN for unknown agent, NOT UNAVAILABLE 'ingress verifier not registered')
        const hostCallRes = await cordisAccess.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'unknown-agent' },
        })
        expect(hostCallRes.ok).toBe(false)
        if (!hostCallRes.ok) expect(hostCallRes.error.code).toBe('NOT_FOUND')
      } finally {
        await fork.dispose()
      }

      // D300d: without organization (standalone), every agent tool & ref issuance returns UNAVAILABLE,
      // while session send/resume lookup returns undefined (no tools) so standalone sessions still succeed.
      authorityPresent = false
      disposeAuthority()
      const standaloneSessionLookup = await agentTools.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: ordinarySess })
      expect(standaloneSessionLookup).toBeUndefined()
      const standaloneAttachedSessionLookup = await agentTools.attachments.resolver.resolve({ kind: 'sessionRef', sessionRef: sess })
      expect(standaloneAttachedSessionLookup).toBeUndefined()

      const noOrgDsh = await agentTools.invokeDshNativeTool({ agent: 'agent-1' }, 'conductable_inbox', {})
      expect(noOrgDsh.ok).toBe(false)
      if (!noOrgDsh.ok) expect(noOrgDsh.error.code).toBe('UNAVAILABLE')

      const noOrgIssue = await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_agent' })
      expect(noOrgIssue.ok).toBe(false)
      if (!noOrgIssue.ok) expect(noOrgIssue.error.code).toBe('UNAVAILABLE')
    } finally {
      await agentTools?.close()
      msgDb.close()
      orgDb.close()
    }
  })

  it('persists batch wake correlation across transport reload and allocates fresh attempt IDs after busy CONFLICT in Session CommandLedger', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'agent-tools-wake-corr-'))
    const corrDbPath = join(tmpDir, 'wake-correlations.sqlite')
    const nowIso = toIsoTimestamp(Date.now())
    const makeMsg = (id: string, text: string) => ({
      id,
      from: 'owner',
      fromBindingEpoch: 0,
      to: 'p_agent',
      scopeId: DEFAULT_PERSONAL_SCOPE_ID,
      correlationId: `corr_${id}`,
      kind: 'direct' as const,
      content: [{ kind: 'text' as const, text }],
      delivery: 'batch' as const,
      priority: 0,
      hopCount: 0,
      createdAt: nowIso,
    })

    try {
      // --- Major 1 + Minor: uncertain two-member batch reconciles both members after fresh transport reload, then clears store ---
      const commandStates = new Map<string, 'in-doubt' | 'completed'>()
      let sendCount = 0
      let capturedWakeReqId = ''
      const fakeSessionClient = {
        async command(_name: string, req: { requestId: string }) {
          sendCount += 1
          capturedWakeReqId = req.requestId
          const state = commandStates.get(req.requestId) ?? 'in-doubt'
          commandStates.set(req.requestId, state)
          return ok({
            command: 'send' as const,
            requestId: asRequestId(req.requestId),
            state,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
        },
        async query(_name: string, req: { requestId: string }) {
          const state = commandStates.get(req.requestId)
          if (!state) return { ok: false as const, error: conductableError('NOT_FOUND', 'unknown command') }
          return ok({
            command: 'send' as const,
            requestId: asRequestId(req.requestId),
            state,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
        },
      } as unknown as SessionClientV1

      const addr = { providerId: 'codex', accountId: 'local', conversationId: 'reload-sess-1' }
      const store1 = createSqliteWakeCorrelationStore(corrDbPath)
      try {
        const transport1 = createAgentEndpointTransport({
          id: 'codex',
          getSessionClient: () => fakeSessionClient,
          correlationStore: store1,
        })
        const receipts = await transport1.deliver(addr, {
          wake: true,
          members: [
            { deliveryId: 'del_batch_a', message: makeMsg('m_a', 'peer A') },
            { deliveryId: 'del_batch_b', message: makeMsg('m_b', 'peer B') },
          ],
        })
        expect(sendCount).toBe(1)
        expect(receipts.map(r => r.receipt.kind)).toEqual(['in_doubt', 'in_doubt'])
        expect(store1.size()).toBe(2)
      } finally {
        store1.close()
      }

      // Simulate plugin reload: brand-new SQLite store + brand-new transport against the same session client
      commandStates.set(capturedWakeReqId, 'completed')
      const store2 = createSqliteWakeCorrelationStore(corrDbPath)
      try {
        const transport2 = createAgentEndpointTransport({
          id: 'codex',
          getSessionClient: () => fakeSessionClient,
          correlationStore: store2,
        })
        const recA = await transport2.reconcile?.('del_batch_a', addr)
        const recB = await transport2.reconcile?.('del_batch_b', addr)
        expect(recA).toEqual({ kind: 'delivered', externalReceiptId: capturedWakeReqId })
        expect(recB).toEqual({ kind: 'delivered', externalReceiptId: capturedWakeReqId })
        expect(sendCount).toBe(1)
        // reconcile() does NOT delete before messaging commits settlement; confirmSettled() clears post-commit
        expect(store2.size()).toBe(2)
        transport2.confirmSettled(['del_batch_a', 'del_batch_b'])
        expect(store2.size()).toBe(0)

        // Normal successful wake retains correlation until messaging commits via confirmSettled()
        commandStates.set('wake_del_clean', 'completed')
        const cleanReceipts = await transport2.deliver(addr, {
          wake: true,
          members: [{ deliveryId: 'del_clean', message: makeMsg('m_clean', 'hello') }],
        })
        expect(cleanReceipts[0]?.receipt.kind).toBe('delivered')
        expect(store2.size()).toBe(1)
        transport2.confirmSettled(['del_clean'])
        expect(store2.size()).toBe(0)
      } finally {
        store2.close()
      }

      // --- Post-commit durability regression: successful batch with peer settlement rollback recovers on reopen without resend ---
      const crashMsgPath = join(tmpDir, 'crash-messaging.sqlite')
      const crashCorrPath = join(tmpDir, 'crash-correlations.sqlite')
      const crashAddr = { providerId: 'codex', accountId: 'local', conversationId: 'crash-sess-1' }
      const crashCmdStates = new Map<string, 'completed'>()
      let crashSendCount = 0
      const crashSessionClient = {
        async command(_name: string, req: { requestId: string }) {
          crashSendCount += 1
          crashCmdStates.set(req.requestId, 'completed')
          return ok({
            command: 'send' as const,
            requestId: asRequestId(req.requestId),
            state: 'completed' as const,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
        },
        async query(_name: string, req: { requestId: string }) {
          const state = crashCmdStates.get(req.requestId)
          if (!state) return { ok: false as const, error: conductableError('NOT_FOUND', 'unknown command') }
          return ok({
            command: 'send' as const,
            requestId: asRequestId(req.requestId),
            state,
            createdAt: nowIso,
            updatedAt: nowIso,
          })
        },
      } as unknown as SessionClientV1

      let crashDelA = ''
      let crashDelB = ''
      const noCooldownPolicy = {
        id: 'crash-test-policy',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: true,
      }
      const crashMsgDb1 = openMessagingDb(crashMsgPath)
      const crashCorr1 = createSqliteWakeCorrelationStore(crashCorrPath)
      try {
        const repo1 = new MessagingRepository(crashMsgDb1, () => 10_000)
        const ownerNs = 'owner:local' as IdentityNamespace
        const sA = repo1.send(ownerNs, 'owner', 0, undefined, {
          requestId: asRequestId('crash-batch-a'),
          to: 'p_agent',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'crash peer A' }],
          delivery: 'batch',
          priority: 1,
        })
        const sB = repo1.send(ownerNs, 'owner', 0, undefined, {
          requestId: asRequestId('crash-batch-b'),
          to: 'p_agent',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'crash peer B' }],
          delivery: 'batch',
          priority: 0,
        })
        crashDelA = sA.deliveryId
        crashDelB = sB.deliveryId

        const transport1 = createAgentEndpointTransport({
          id: 'codex',
          getSessionClient: () => crashSessionClient,
          correlationStore: crashCorr1,
        })
        const worker1 = new DeliveryWorker({
          repository: repo1,
          getTransport: () => transport1,
          getWakeupPolicy: () => noCooldownPolicy,
          resolveAddress: () => crashAddr,
          clock: () => 10_000,
          onBeforeBatchPeerSettle: () => {
            throw new Error('simulated-peer-settlement-rollback')
          },
        })
        await expect(worker1.processOnce()).rejects.toThrow('simulated-peer-settlement-rollback')
        expect(crashSendCount).toBe(1)
        expect(repo1.deliveryStatus(crashDelA)?.state).toBe('IN_DOUBT')
        expect(repo1.deliveryStatus(crashDelB)?.state).toBe('IN_DOUBT')
        expect(crashCorr1.size()).toBe(2)
      } finally {
        crashCorr1.close()
        crashMsgDb1.close()
      }

      // Reopen BOTH messaging DB and correlation store into fresh worker + fresh transport
      const crashMsgDb2 = openMessagingDb(crashMsgPath)
      const crashCorr2 = createSqliteWakeCorrelationStore(crashCorrPath)
      try {
        const repo2 = new MessagingRepository(crashMsgDb2, () => 20_000)
        const transport2 = createAgentEndpointTransport({
          id: 'codex',
          getSessionClient: () => crashSessionClient,
          correlationStore: crashCorr2,
        })
        const worker2 = new DeliveryWorker({
          repository: repo2,
          getTransport: () => transport2,
          getWakeupPolicy: () => noCooldownPolicy,
          resolveAddress: () => crashAddr,
          clock: () => 20_000,
        })
        expect(await worker2.reconcileInDoubt()).toBe(2)
        expect(repo2.deliveryStatus(crashDelA)?.state).toBe('delivered')
        expect(repo2.deliveryStatus(crashDelB)?.state).toBe('delivered')
        expect(crashSendCount).toBe(1)
        expect(crashCorr2.size()).toBe(0)

        // Minor: exhausting maxAttempts on retryable CONFLICT dead-letters and cleans up correlation row post-commit
        const alwaysBusyClient = {
          async command() {
            return { ok: false as const, error: conductableError('CONFLICT', 'always busy') }
          },
          async query() {
            return { ok: false as const, error: conductableError('NOT_FOUND', 'no entry') }
          },
        } as unknown as SessionClientV1
        const busyTransport = createAgentEndpointTransport({
          id: 'codex',
          getSessionClient: () => alwaysBusyClient,
          correlationStore: crashCorr2,
        })
        let nowMs = 30_000
        const busyWorker = new DeliveryWorker({
          repository: repo2,
          getTransport: () => busyTransport,
          getWakeupPolicy: () => noCooldownPolicy,
          resolveAddress: () => crashAddr,
          clock: () => nowMs,
          maxAttempts: 2,
          retryDelayMs: 100,
        })
        const dl = repo2.send('owner:local' as IdentityNamespace, 'owner', 0, undefined, {
          requestId: asRequestId('crash-dead-letter'),
          to: 'p_agent',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'will dead-letter' }],
          delivery: 'wake',
        })
        expect(await busyWorker.processOnce()).toMatchObject({ kind: 'retried', deliveryId: dl.deliveryId })
        expect(crashCorr2.size()).toBe(1)
        nowMs += 200
        expect(await busyWorker.processOnce()).toMatchObject({ kind: 'dead_letter', deliveryId: dl.deliveryId })
        expect(repo2.deliveryStatus(dl.deliveryId)?.state).toBe('dead_letter')
        expect(crashCorr2.size()).toBe(0)
      } finally {
        crashCorr2.close()
        crashMsgDb2.close()
      }

      // --- Major 2: busy CONFLICT through real SessionRegistry + CommandLedger retries with a new persisted attempt ID ---
      const sessionRegistry = createSessionRegistry()
      const claudeProviderId = 'claude:local' as ProviderInstanceId
      const claudeNativeId = 'claude-busy-1' as NativeSessionId
      const claudeRef = makeSessionRef(claudeProviderId, claudeNativeId)
      let providerBusy = true
      let providerSendCalls = 0
      const obs: SessionObservation = {
        ref: claudeRef,
        lifecycle: 'live',
        ownership: 'managed',
        activity: 'idle',
        connectivity: 'connected',
        nativeState: 'created',
        pendingRequests: [],
        source: 'native-event',
        confidence: 'authoritative',
        generation: 1,
        observedAt: nowIso,
      }
      const fakeClaudeProvider: RuntimeProviderV1 = {
        describe: () => ({
          id: claudeProviderId,
          harness: 'claude',
          displayName: 'Fake Claude',
          version: '0.0.0',
          supportedCapabilities: ['session.create', 'session.send'],
        }),
        discover: async () => ({ items: [obs] }),
        snapshot: async () => obs,
        capabilities: async () => ({
          providerInstanceId: claudeProviderId,
          capabilities: {
            'session.create': { supported: true, available: true, authorized: true },
            'session.send': { supported: true, available: true, authorized: true },
          },
          observedAt: nowIso,
        }),
        create: async () => ({
          requestId: asRequestId('prov-create'),
          status: 'accepted',
          data: { sessionRef: claudeRef, nativeState: 'created' },
        }),
        execute: async (_ref, cmd) => {
          providerSendCalls += 1
          if (providerBusy) {
            throw conductableError('CONFLICT', 'claude session busy with active turn')
          }
          return { requestId: cmd.requestId, status: 'accepted' }
        },
        history: async () => ({ items: [], cursor: '0' }),
        subscribe: () => () => {},
      }
      const disposeProvider = sessionRegistry.register('provider', {
        id: claudeProviderId,
        apiRange: '^1.0.0',
        capabilities: ['session.create', 'session.send'],
        implementation: fakeClaudeProvider,
      })
      const ledgerStore = createSqliteWakeCorrelationStore(join(tmpDir, 'ledger-retry.sqlite'))
      try {
        const ownerClient = sessionRegistry.openView(makeOwnerPrincipal('owner:local' as IdentityNamespace))
        const created = await ownerClient.command('create', {
          providerInstanceId: claudeProviderId,
          requestId: asRequestId('create-claude-busy'),
          initialPrompt: 'init',
        })
        expect(created.ok).toBe(true)

        const claudeTransport = createAgentEndpointTransport({
          id: 'claude',
          getSessionClient: () => ownerClient,
          correlationStore: ledgerStore,
        })
        const claudeAddr = { providerId: 'claude', accountId: 'local', conversationId: claudeNativeId }

        // Attempt 1: provider is busy -> CommandLedger records failed/CONFLICT -> transport returns retryable CONFLICT
        const firstAttempt = await claudeTransport.deliver(claudeAddr, {
          wake: true,
          members: [{ deliveryId: 'del_busy_1', message: makeMsg('m_busy', 'wake while busy') }],
        })
        expect(providerSendCalls).toBe(1)
        expect(firstAttempt[0]?.receipt).toEqual({ kind: 'failed', retryable: true, errorCode: 'CONFLICT' })

        // Provider becomes available -> Attempt 2 uses fresh persisted requestId (not replaying failed wake_del_busy_1)
        providerBusy = false
        const secondAttempt = await claudeTransport.deliver(claudeAddr, {
          wake: true,
          members: [{ deliveryId: 'del_busy_1', message: makeMsg('m_busy', 'wake while busy') }],
        })
        expect(providerSendCalls).toBe(2)
        expect(secondAttempt[0]?.receipt).toEqual({ kind: 'delivered', externalReceiptId: 'wake_del_busy_1_a2' })
        claudeTransport.confirmSettled(['del_busy_1'])
        expect(ledgerStore.size()).toBe(0)
      } finally {
        ledgerStore.close()
        disposeProvider()
        sessionRegistry.dispose()
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces broker auth-before-body + typed 413, tool requestId validation/retry, and late authority invalidation wiring', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    const access = createTestAccessService()
    const orgRepo = new OrganizationRepository(orgDb)
    orgRepo.ensureDefaultPersonalOrg()
    const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
    const msgRuntime = createMessagingRuntime({
      repository: new MessagingRepository(msgDb),
    })
    access.register('authority', orgRuntime.authority)
    access.register('view', orgRuntime.viewProvider)
    access.register('view', msgRuntime.viewProvider)

    let lateAuthority: typeof orgRuntime.authority | undefined
    let capturedMcpIngress: IngressVerifierV1 | undefined
    const spyingAccess = {
      authenticate: access.authenticate.bind(access),
      register(kind: string, impl: unknown) {
        if (kind === 'ingress' && (impl as IngressVerifierV1).id === AGENT_TOOLS_MCP_INGRESS_ID) {
          capturedMcpIngress = impl as IngressVerifierV1
        }
        return (access.register as (k: string, i: unknown) => () => void)(kind, impl)
      },
    }
    const lateCtx = new Context()
    lateCtx.provide(ACCESS_SERVICE_KEY, spyingAccess)
    let registeredResolver: ToolAttachmentResolverV1 | undefined
    lateCtx.provide(SESSION_SERVICE_KEY, {
      register(kind: string, impl: ToolAttachmentResolverV1) {
        if (kind === 'toolAttachmentResolver') registeredResolver = impl
        return () => {}
      },
    })
    const fork = lateCtx.plugin(
      { name: agentToolsName, inject: agentToolsInject, apply: applyAgentToolsPlugin },
      { getAuthority: () => lateAuthority },
    )
    const broker = await startLoopbackBroker(() => access, AGENT_TOOLS_MCP_INGRESS_ID, 128)
    try {
      await new Promise(r => setTimeout(r, 40))
      const ownerClient = unwrapOk(await access.authenticate(OWNER_CRED))
      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: asRequestId('cleanup-org-setup'),
          changes: [
            { kind: 'createParticipant', id: 'p_c', participantKind: 'agent', name: 'Cleanup Agent' },
            { kind: 'addMember', memberId: 'p_c', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_c', capability: 'messaging.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )

      // 1. Tool requestId validation + same-ID retry idempotency
      const emptyReqId = await executeAgentTool(ownerClient.messaging, 'conductable_send', {
        requestId: '   ',
        to: 'p_c',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        kind: 'direct',
        content: [{ kind: 'text', text: 'bad' }],
        delivery: 'inbox',
      })
      expect(emptyReqId.ok).toBe(false)
      if (!emptyReqId.ok) expect(emptyReqId.error.code).toBe('INVALID')

      const firstSend = unwrapOk(
        (await executeAgentTool(ownerClient.messaging, 'conductable_send', {
          requestId: 'cleanup-retry-1',
          to: 'p_c',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'retryable' }],
          delivery: 'inbox',
        })) as ResultV1<SendReceiptV1>,
      )
      const secondSend = unwrapOk(
        (await executeAgentTool(ownerClient.messaging, 'conductable_send', {
          requestId: 'cleanup-retry-1',
          to: 'p_c',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'retryable' }],
          delivery: 'inbox',
        })) as ResultV1<SendReceiptV1>,
      )
      expect(firstSend.replayed).toBe(false)
      expect(secondSend.replayed).toBe(true)
      expect(secondSend.deliveryId).toBe(firstSend.deliveryId)

      // 2. Late-appearing authority wires onBindingInvalidated when first observed
      const lateSess = makeSessionRef('codex:local' as ProviderInstanceId, 'late-sess-1' as NativeSessionId)
      const lateBind = unwrapOk(
        await ownerClient.organization.command('bindEndpoint', {
          requestId: asRequestId('cleanup-bind-late'),
          participantId: 'p_c',
          endpointRef: 'codex:local:late-sess-1',
        }),
      )
      lateAuthority = orgRuntime.authority
      const resolved = await registeredResolver?.resolve({ kind: 'sessionRef', sessionRef: lateSess })
      const validToken = resolved?.launch.env['CONDUCTABLE_BINDING_TOKEN']
      if (!validToken) throw new Error('expected token after late authority appears')

      // 3. Broker auth-before-body: unauthenticated oversized body -> 403; authenticated oversized body -> 413
      const hugePayload = JSON.stringify({ tool: 'conductable_inbox', args: { pad: 'x'.repeat(512) } })
      const unauthRes = await fetch(broker.url, {
        method: 'POST',
        headers: { authorization: 'Bearer bogus-token', 'content-type': 'application/json' },
        body: hugePayload,
      })
      expect(unauthRes.status).toBe(403)

      const tooLargeRes = await fetch(broker.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${validToken}`, 'content-type': 'application/json' },
        body: hugePayload,
      })
      expect(tooLargeRes.status).toBe(413)

      // Revoking binding purges the token from the MCP verifier store via the lazily wired subscription
      const beforeRevokeVerify = await capturedMcpIngress?.verify({
        kind: 'endpointBinding',
        ingressId: AGENT_TOOLS_MCP_INGRESS_ID,
        token: validToken,
      })
      expect(beforeRevokeVerify).toMatchObject({ endpointRef: 'codex:local:late-sess-1', epoch: lateBind.epoch })

      unwrapOk(
        await ownerClient.organization.command('revoke', {
          requestId: asRequestId('cleanup-revoke-late'),
          target: { kind: 'binding', bindingId: lateBind.bindingId },
        }),
      )
      const afterRevokeVerify = await capturedMcpIngress?.verify({
        kind: 'endpointBinding',
        ingressId: AGENT_TOOLS_MCP_INGRESS_ID,
        token: validToken,
      })
      expect(afterRevokeVerify).toBeUndefined()

      const afterRevoke = await access.authenticate({
        kind: 'endpointBinding',
        ingressId: AGENT_TOOLS_MCP_INGRESS_ID,
        token: validToken,
      })
      expect(afterRevoke.ok).toBe(false)
      if (!afterRevoke.ok) expect(afterRevoke.error.code).toBe('FORBIDDEN')
    } finally {
      await broker.close()
      await fork.dispose()
      msgDb.close()
      orgDb.close()
    }
  })

  it('W2 (ADR-0011 §2): exposes scoped conductor decision & session tools over DSH native and MCP stdio via real AccessServiceV1, enforces stateful CAS/stage errors, rejects spoofed identity keys, and fails closed when coordination is absent', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    const access = createAccessService({ ownerSecretStore: new InMemoryOwnerSecretStore(OWNER_CRED.secret) })
    let mcp: McpClient | undefined
    try {
      const orgRepo = new OrganizationRepository(orgDb)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
      const msgRepo = new MessagingRepository(msgDb)
      const msgRuntime = createMessagingRuntime({
        repository: msgRepo,
        lookupActiveBindings: participantId => orgRepo.listBindings({ participantId, status: 'active' }),
      })

      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)

      const targetSession = makeSessionRef('provider-dsh:local' as ProviderInstanceId, 'worker-sess-1' as NativeSessionId)
      const decEscalateId = asDecisionId('dec_w2_conductor_escalate')
      const decRespondId = asDecisionId('dec_w2_conductor_respond')
      const recordedCalls: Array<{ view: 'coordination' | 'session'; op: string; input: unknown; actor: string }> = []

      const makePendingDecision = (id: DecisionId, actionDigest: string): DecisionV1 => ({
        id,
        requester: 'p_worker',
        scopeId: DEFAULT_PERSONAL_SCOPE_ID,
        target: targetSession,
        nativeRequestId: `nr_${id}`,
        actionDigest,
        sessionGeneration: 1,
        route: [
          { stageIndex: 0, approverId: 'p_cond', kind: 'conductor' },
          { stageIndex: 1, approverId: 'owner', kind: 'human', domain: 'deploy' },
        ],
        currentStage: 0,
        revision: 1 as Revision,
        expiresAt: toIsoTimestamp(Date.now() + 60_000),
        status: 'pending',
        applyState: 'not-applied',
        createdAt: toIsoTimestamp(Date.now()),
        updatedAt: toIsoTimestamp(Date.now()),
      })

      const decisions = new Map<DecisionId, DecisionV1>([
        [decEscalateId, makePendingDecision(decEscalateId, 'sha256:esc123')],
        [decRespondId, makePendingDecision(decRespondId, 'sha256:resp456')],
      ])

      access.register('view', {
        kind: 'session',
        open(principal: AccessPrincipalV1): SessionClientV1 {
          const actor = principal.subject.participantId ?? 'owner'
          return {
            query: async (name, input) => {
              recordedCalls.push({ view: 'session', op: String(name), input, actor })
              if (name === 'get') {
                return ok({
                  ref: targetSession,
                  lifecycle: 'live',
                  activity: 'idle',
                  generation: 1,
                  updatedAt: toIsoTimestamp(Date.now()),
                } as never)
              }
              if (name === 'history') {
                return ok({
                  items: [{ id: 'h_1', role: 'assistant', content: 'ready for approval' }],
                  total: 1,
                } as never)
              }
              return { ok: false, error: conductableError('UNAVAILABLE', 'unused session query') }
            },
            command: async () => ({ ok: false, error: conductableError('UNAVAILABLE', 'unused session command') }),
            subscribe: () => () => {},
          }
        },
      })

      const disposeCoordView = access.register('view', {
        kind: 'coordination',
        open(principal: AccessPrincipalV1): CoordinationClientV1 {
          const actor = principal.subject.participantId ?? 'owner'
          return {
            query: async (name, input) => {
              recordedCalls.push({ view: 'coordination', op: String(name), input, actor })
              if (name === 'getDecision') {
                const q = input as { readonly decisionId: DecisionId }
                const found = decisions.get(q.decisionId)
                return found ? ok(found as never) : { ok: false, error: conductableError('NOT_FOUND', `decision not found: ${q.decisionId}`) }
              }
              if (name === 'explainDecisionRoute') {
                const q = input as { readonly decisionId: DecisionId }
                const found = decisions.get(q.decisionId)
                if (!found) return { ok: false, error: conductableError('NOT_FOUND', `decision not found: ${q.decisionId}`) }
                const explanation: DecisionRouteExplanationV1 = {
                  decisionId: found.id,
                  currentStage: found.currentStage,
                  route: found.route,
                  reason: `matched stage ${found.currentStage}`,
                }
                return ok(explanation as never)
              }
              return { ok: false, error: conductableError('NOT_FOUND', `unexpected query: ${String(name)}`) }
            },
            command: async (name, input) => {
              recordedCalls.push({ view: 'coordination', op: String(name), input, actor })
              if (name === 'escalateDecision') {
                const req = input as EscalateDecisionInputV1
                const current = decisions.get(req.decisionId)
                if (!current) return { ok: false, error: conductableError('NOT_FOUND', `decision not found: ${req.decisionId}`) }
                if (current.revision !== req.revision) return { ok: false, error: conductableError('CONFLICT', 'stale decision revision') }
                const activeStage = current.route[current.currentStage]
                if (!activeStage || activeStage.approverId !== actor) {
                  return { ok: false, error: conductableError('FORBIDDEN', 'caller is not active stage approver') }
                }
                const updated: DecisionV1 = {
                  ...current,
                  currentStage: current.currentStage + 1,
                  revision: (current.revision + 1) as Revision,
                }
                decisions.set(req.decisionId, updated)
                return ok({ decision: updated, replayed: false } as never)
              }
              if (name === 'respondDecision') {
                const req = input as RespondDecisionInputV1
                const current = decisions.get(req.decisionId)
                if (!current) return { ok: false, error: conductableError('NOT_FOUND', `decision not found: ${req.decisionId}`) }
                if (current.revision !== req.revision) return { ok: false, error: conductableError('CONFLICT', 'stale decision revision') }
                if (current.actionDigest !== req.expectedActionDigest) {
                  return { ok: false, error: conductableError('CONFLICT', 'actionDigest mismatch') }
                }
                const activeStage = current.route[current.currentStage]
                if (!activeStage || activeStage.approverId !== actor) {
                  return { ok: false, error: conductableError('FORBIDDEN', 'caller is not active stage approver') }
                }
                const updated: DecisionV1 = {
                  ...current,
                  status: req.decision.action === 'deny' ? 'denied' : 'approved',
                  revision: (current.revision + 1) as Revision,
                  decidedBy: actor,
                  decision: req.decision,
                }
                decisions.set(req.decisionId, updated)
                return ok({ decision: updated, replayed: false } as never)
              }
              return { ok: false, error: conductableError('NOT_FOUND', `unexpected command: ${String(name)}`) }
            },
            subscribe: () => () => {},
            subscribeDecisions: () => () => {},
          }
        },
      })

      const ownerClient = unwrapOk(await access.authenticate(OWNER_CRED))
      const ownerNs = 'ns:localOwner' as IdentityNamespace
      const ownerPrincipal = makeOwnerPrincipal(ownerNs)
      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: asRequestId('w2-cond-seed'),
          changes: [
            { kind: 'createParticipant', id: 'p_cond', participantKind: 'agent', name: 'Conductor' },
            { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker' },
            { kind: 'grantCapability', principalId: 'p_cond', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )
      unwrapOk(
        await ownerClient.organization.command('bindEndpoint', {
          requestId: asRequestId('w2-cond-bind-dsh'),
          participantId: 'p_cond',
          endpointRef: 'dsh:cond-agent-1',
        }),
      )

      const agentTools = await createAgentToolsRuntime({
        getAccess: () => access,
        getAuthority: () => orgRuntime.authority,
        bindExecutionEndpoint: async ({ participantId, endpointRef }) =>
          ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId(`w2-cond-bind-${endpointRef}`),
            participantId,
            endpointRef,
            replaceActiveExecution: false,
          }),
      })
      access.register('ingress', agentTools.mcpIngress)
      access.register('ingress', agentTools.dshIngress)

      try {
        // 1. DSH native path (through real AccessServiceV1): inspect decision + route + session get/history and escalate decEscalateId
        const dshCtx = { agent: 'cond-agent-1' }
        const got = unwrapOk(await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_get', { decisionId: decEscalateId }))
        expect(got).toMatchObject({ id: decEscalateId, status: 'pending', currentStage: 0, revision: 1 })

        const route = unwrapOk(await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_explain_route', { decisionId: decEscalateId }))
        expect(route).toMatchObject({ decisionId: decEscalateId, currentStage: 0 })

        const sess = unwrapOk(await agentTools.invokeDshNativeTool(dshCtx, 'conductable_session_get', { sessionId: targetSession.id }))
        expect(sess).toMatchObject({ ref: targetSession, lifecycle: 'live' })

        const hist = unwrapOk(await agentTools.invokeDshNativeTool(dshCtx, 'conductable_session_history', { sessionId: targetSession.id, limit: 10 }))
        expect(hist).toMatchObject({ total: 1 })

        const escalated = unwrapOk(
          await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_escalate', {
            requestId: 'req-cond-escalate-1',
            decisionId: decEscalateId,
            revision: 1,
            reason: 'requires deploy human approval',
          }),
        )
        expect(escalated).toMatchObject({ decision: { id: decEscalateId, currentStage: 1, revision: 2 } })
        expect(recordedCalls.at(-1)).toEqual({
          view: 'coordination',
          op: 'escalateDecision',
          actor: 'p_cond',
          input: {
            requestId: 'req-cond-escalate-1',
            decisionId: decEscalateId,
            revision: 1,
            reason: 'requires deploy human approval',
          },
        })

        // 1b. Propagate stateful CAS CONFLICT (stale revision 1) and FORBIDDEN (stage 1 belongs to owner, not p_cond)
        const staleResp = await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_respond', {
          requestId: 'req-cond-stale-1',
          decisionId: decEscalateId,
          revision: 1,
          expectedActionDigest: 'sha256:esc123',
          decision: { action: 'approve' },
        })
        expect(staleResp.ok).toBe(false)
        if (!staleResp.ok) expect(staleResp.error.code).toBe('CONFLICT')

        const wrongStageResp = await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_respond', {
          requestId: 'req-cond-wrong-stage-1',
          decisionId: decEscalateId,
          revision: 2,
          expectedActionDigest: 'sha256:esc123',
          decision: { action: 'approve' },
        })
        expect(wrongStageResp.ok).toBe(false)
        if (!wrongStageResp.ok) expect(wrongStageResp.error.code).toBe('FORBIDDEN')

        // 2. MCP stdio bridge path (through real AccessServiceV1): respond on separate pending decRespondId and assert exact forwarded payload
        const condRef = unwrapOk(
          await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_cond' }),
        )
        const resolved = await agentTools.attachments.resolver.resolve({
          kind: 'attachmentRef',
          attachmentRef: condRef,
          requester: ownerNs,
        })
        if (!resolved) throw new Error('expected resolved attachment')
        const condMcpSession = makeSessionRef('codex' as ProviderInstanceId, 'cond-mcp-1' as NativeSessionId)
        await agentTools.attachments.resolver.confirm(condRef, condMcpSession, ownerNs)

        mcp = spawnMcpBridge(resolved.launch.command, resolved.launch.args, resolved.launch.env)
        await mcp.request('initialize')
        const responded = await mcp.callTool('conductable_decision_respond', {
          requestId: 'req-cond-approve-1',
          decisionId: decRespondId,
          revision: 1,
          expectedActionDigest: 'sha256:resp456',
          decision: { action: 'approve', reason: 'verified diff' },
        })
        expect(responded.ok).toBe(true)
        if (responded.ok) expect(responded.value).toMatchObject({ decision: { id: decRespondId, status: 'approved', revision: 2, decidedBy: 'p_cond' } })
        expect(recordedCalls.at(-1)).toEqual({
          view: 'coordination',
          op: 'respondDecision',
          actor: 'p_cond',
          input: {
            requestId: 'req-cond-approve-1',
            decisionId: decRespondId,
            revision: 1,
            expectedActionDigest: 'sha256:resp456',
            decision: { action: 'approve', reason: 'verified diff' },
          },
        })

        // 3. Reject spoofed identity/secret keys (top-level ADR-0007 IdentityField + nested inside decision) with FORBIDDEN before reaching views
        const callsBeforeSpoof = recordedCalls.length
        const spoofTop = await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_escalate', {
          decisionId: decRespondId,
          revision: 1,
          reason: 'spoof',
          approverId: 'owner',
        })
        expect(spoofTop.ok).toBe(false)
        if (!spoofTop.ok) expect(spoofTop.error.code).toBe('FORBIDDEN')

        const spoofCaller = await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_get', {
          decisionId: decRespondId,
          caller: 'owner',
        })
        expect(spoofCaller.ok).toBe(false)
        if (!spoofCaller.ok) expect(spoofCaller.error.code).toBe('FORBIDDEN')

        const spoofNested = await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_respond', {
          decisionId: decRespondId,
          revision: 1,
          expectedActionDigest: 'sha256:resp456',
          decision: { action: 'approve', decidedBy: 'owner' },
        })
        expect(spoofNested.ok).toBe(false)
        if (!spoofNested.ok) expect(spoofNested.error.code).toBe('FORBIDDEN')

        // 4. Reject invalid payloads with INVALID before reaching views
        const badAnswer = await agentTools.invokeDshNativeTool(dshCtx, 'conductable_decision_respond', {
          decisionId: decRespondId,
          revision: 1,
          expectedActionDigest: 'sha256:resp456',
          decision: { action: 'answer' },
        })
        expect(badAnswer.ok).toBe(false)
        if (!badAnswer.ok) expect(badAnswer.error.code).toBe('INVALID')

        const badLimit = await agentTools.invokeDshNativeTool(dshCtx, 'conductable_session_history', {
          sessionId: targetSession.id,
          limit: 0,
        })
        expect(badLimit.ok).toBe(false)
        if (!badLimit.ok) expect(badLimit.error.code).toBe('INVALID')
        expect(recordedCalls.length).toBe(callsBeforeSpoof)

        // 5. Fail closed with UNAVAILABLE when @conductable/coordination view provider is disposed/absent
        disposeCoordView()
        for (const [tool, args] of [
          ['conductable_decision_get', { decisionId: decRespondId }],
          ['conductable_decision_explain_route', { decisionId: decRespondId }],
          ['conductable_decision_escalate', { decisionId: decRespondId, revision: 1, reason: 'no coord' }],
          ['conductable_decision_respond', { decisionId: decRespondId, revision: 1, expectedActionDigest: 'sha256:resp456', decision: { action: 'deny' } }],
        ] as const) {
          const res = await agentTools.invokeDshNativeTool(dshCtx, tool, args)
          expect(res.ok).toBe(false)
          if (!res.ok) expect(res.error.code).toBe('UNAVAILABLE')
        }
      } finally {
        mcp?.close()
        await agentTools.close()
      }
    } finally {
      access.dispose()
      msgDb.close()
      orgDb.close()
    }
  })
})
