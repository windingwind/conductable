/**
 * L1 contract & gate tests for `@conductable/agent-tools` (D300c, D300d, ADR-0006, directive §5).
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
import { createInterface } from 'node:readline'
import type { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY, type AccessPrincipalV1 } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, ok, type IdentityNamespace, type ResultV1 } from '../../packages/api-v1/src/common/index.js'
import type { InboxEntryV1, SendReceiptV1 } from '../../packages/api-v1/src/messaging/index.js'
import {
  SESSION_SERVICE_KEY,
  makeSessionRef,
  type NativeSessionId,
  type ProviderInstanceId,
  type SessionRef,
  type ToolAttachmentResolverV1,
} from '../../packages/api-v1/src/session/index.js'
import { describe, expect, it } from 'vitest'
import {
  AGENT_TOOLS_MCP_INGRESS_ID,
  apply as applyAgentToolsPlugin,
  createAgentToolsRuntime,
  type AgentToolsRuntime,
} from '../../packages/agent-tools/src/index.js'
import {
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

      // Verify MCP tools/list exposes the 4 tools with zero sender/reader/secret fields
      const listResp = await codexMcp.request('tools/list')
      const tools = (listResp['result'] as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> }).tools
      expect(tools.map(t => t.name)).toEqual(['conductable_send', 'conductable_reply', 'conductable_ack', 'conductable_inbox'])
      const serializedSchemas = JSON.stringify(tools)
      expect(serializedSchemas).not.toContain('"from"')
      expect(serializedSchemas).not.toContain('"sender"')
      expect(serializedSchemas).not.toContain('"reader"')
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

      const drainAll = async () => {
        for (let step = await msgRuntime.worker.processOnce(); step.kind !== 'idle'; step = await msgRuntime.worker.processOnce()) {
          expect(step.kind).toBe('delivered')
        }
      }

      // === FORWARD RING: DSH -> Codex -> Claude -> DSH (no conductor) ===
      const dshCtx = { agent: 'agent-1' }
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

      const codexInbox = unwrapOk(await codexMcp.callTool<{ items: InboxEntryV1[] }>('conductable_inbox', {}))
      const codexEntry = codexInbox.items.find(i => i.message.id === m1.messageId)
      expect(codexEntry?.message.from).toBe('p_dsh')
      expect(codexEntry?.delivery.state).toBe('delivered')
      unwrapOk(await codexMcp.callTool('conductable_ack', { deliveryId: m1.deliveryId }))
      expect(msgRepo.deliveryStatus(m1.deliveryId)?.state).toBe('processed')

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

      const claudeInbox = unwrapOk(await claudeMcp.callTool<{ items: InboxEntryV1[] }>('conductable_inbox', {}))
      const claudeEntry = claudeInbox.items.find(i => i.message.id === m2.messageId)
      expect(claudeEntry?.message.from).toBe('p_codex')
      unwrapOk(await claudeMcp.callTool('conductable_ack', { deliveryId: m2.deliveryId }))
      expect(msgRepo.deliveryStatus(m2.deliveryId)?.state).toBe('processed')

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

      const dshInbox = unwrapOk(
        (await agentTools.invokeDshNativeTool(dshCtx, 'conductable_inbox', {})) as ResultV1<{ items: InboxEntryV1[] }>,
      )
      const dshEntry = dshInbox.items.find(i => i.message.id === m3.messageId)
      expect(dshEntry?.message.from).toBe('p_claude')
      unwrapOk((await agentTools.invokeDshNativeTool(dshCtx, 'conductable_ack', { deliveryId: m3.deliveryId })) as ResultV1<unknown>)
      expect(msgRepo.deliveryStatus(m3.deliveryId)?.state).toBe('processed')

      // === REVERSE RING via actual `reply` linked by `replyTo`: DSH -> Claude -> Codex -> DSH ===
      const rev1 = unwrapOk(
        (await agentTools.invokeDshNativeTool(dshCtx, 'conductable_reply', {
          replyTo: m3.messageId,
          content: [{ kind: 'text', text: 'ring-rev-1' }],
        })) as ResultV1<SendReceiptV1>,
      )
      expect(msgRepo.getMessage(rev1.messageId)?.replyTo).toBe(m3.messageId)
      expect(msgRepo.getMessage(rev1.messageId)?.to).toBe('p_claude')
      await drainAll()

      const rev2 = unwrapOk(
        await claudeMcp.callTool<SendReceiptV1>('conductable_reply', {
          replyTo: m2.messageId,
          content: [{ kind: 'text', text: 'ring-rev-2' }],
        }),
      )
      expect(msgRepo.getMessage(rev2.messageId)?.replyTo).toBe(m2.messageId)
      expect(msgRepo.getMessage(rev2.messageId)?.to).toBe('p_codex')
      await drainAll()

      const rev3 = unwrapOk(
        await codexMcp.callTool<SendReceiptV1>('conductable_reply', {
          replyTo: m1.messageId,
          content: [{ kind: 'text', text: 'ring-rev-3' }],
        }),
      )
      expect(msgRepo.getMessage(rev3.messageId)?.replyTo).toBe(m1.messageId)
      expect(msgRepo.getMessage(rev3.messageId)?.to).toBe('p_dsh')
      await drainAll()
      unwrapOk((await agentTools.invokeDshNativeTool(dshCtx, 'conductable_ack', { deliveryId: rev3.deliveryId })) as ResultV1<unknown>)
      expect(msgRepo.deliveryStatus(rev3.deliveryId)?.state).toBe('processed')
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

      // Oversized broker body (>256 KiB) rejected with 413 INVALID before authentication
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

      // Plugin apply() wires authority.onBindingInvalidated -> store.invalidateBinding so revoked tokens stop authenticating
      const plugAccess = createTestAccessService()
      plugAccess.register('authority', orgRuntime.authority)
      plugAccess.register('view', orgRuntime.viewProvider)
      plugAccess.register('view', msgRuntime.viewProvider)
      let registeredResolver: ToolAttachmentResolverV1 | undefined
      const plugProvided = new Map<string, unknown>([
        [ACCESS_SERVICE_KEY, plugAccess],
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
      applyAgentToolsPlugin(plugCtx, { getAuthority: () => orgRuntime.authority })
      for (let i = 0; i < 30 && !registeredResolver; i++) await new Promise(r => setTimeout(r, 10))
      if (!registeredResolver) throw new Error('expected plugin to register toolAttachmentResolver')
      try {
        const plugSess: SessionRef = makeSessionRef('codex' as ProviderInstanceId, 'plug-inv-1' as NativeSessionId)
        const plugBind = unwrapOk(
          await ownerClient.organization.command('bindEndpoint', {
            requestId: asRequestId('plug-inv-bind'),
            participantId: 'p_agent',
            endpointRef: 'codex:plug-inv-1',
          }),
        )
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
})
