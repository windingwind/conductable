/**
 * Real-DSH-host driver plugin for `@conductable/agent-tools` (ADR-0006, ADR-0007, D300c).
 *
 * Runs inside the pinned official DSH 0.4.1-alpha.1 CLI alongside the built
 * `@conductable/session`, `@conductable/organization`, `@conductable/messaging`,
 * `@conductable/agent-tools`, and `@conductable/provider-dsh` (with a clearly
 * labelled scripted model) in an isolated `DSH_HOME`:
 * - Boot 1: scripted DSH session turn; attachment `resolve` -> pending-rejected ->
 *   `confirm` -> real `mcp-stdio` bridge tool call -> `release` (unconfirmed) ->
 *   revoked binding rejected.
 * - Boot 2 (after host restart): Boot 1 ephemeral tokens expired, active binding
 *   restored on `resolve({ kind: 'sessionRef' })` and callable via `mcp-stdio`,
 *   released attachment absent (`undefined`), revoked binding throws `FORBIDDEN`
 *   and cannot call tools, zero orphaned grants, durable messages preserved.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

/** Cordis plugin name. */
export const name = 'conductable-agent-tools-host-driver'

/** Injects built session, messaging, and DSH host services. */
export const inject = [
  'conductableAccessV1',
  'conductableSessionV1',
  'conductableMessagingV1',
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
  'tools',
  'approval',
]

function emit(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 4, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

async function callMcpBridge(resolvedAttachment, toolName, args) {
  const { command, args: launchArgs, env } = resolvedAttachment.launch
  const child = spawn(command, [...launchArgs], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const rl = createInterface({ input: child.stdout })
  const pending = new Map()
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)
        pending.delete(msg.id)
        resolve(msg)
      }
    } catch {
      // Ignore non-JSON lines on stdout.
    }
  })

  const rpc = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP bridge timeout on ${method}`))
      }, 15_000)
      pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  try {
    await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'host-test', version: '0.0.0' } })
    const res = await rpc(2, 'tools/call', { name: toolName, arguments: args })
    const text = res?.result?.content?.[0]?.text
    if (typeof text !== 'string') {
      throw new Error(`unexpected MCP response: ${JSON.stringify(res)}`)
    }
    return JSON.parse(text)
  } finally {
    rl.close()
    child.kill('SIGTERM')
  }
}

async function runScenario(ctx, tracePath, statePath, phase) {
  const orgMod = await import(pathToFileURL(process.env.CONDUCTABLE_ORG_MODULE).href)
  const agentToolsMod = await import(pathToFileURL(process.env.CONDUCTABLE_AGENT_TOOLS_MODULE).href)
  const providerDshMod = await import(pathToFileURL(process.env.CONDUCTABLE_PROVIDER_DSH_MODULE).href)

  const access = ctx.get('conductableAccessV1')
  const sessionRegistry = ctx.get('conductableSessionV1')
  if (!access || !sessionRegistry) {
    throw new Error('missing conductableAccessV1 or conductableSessionV1')
  }

  // Register clearly labelled scripted LLM adapter for provider-dsh.
  const script = [textChunks('scripted-dsh-host-reply-1')]
  let scriptedTurnCount = 0
  const scriptedAdapter = {
    providerInfo(provider) { return { id: provider, name: `${provider} (scripted)` } },
    providerRetryPolicy() { return undefined },
    imageRequestPricing() { return undefined },
    imageRequestTarget(_p, _m, image) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
    },
    async listModels() { return [] },
    async resolveModel(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(provider, model, signal) {
      return { model: await this.resolveModel(provider, model, signal), stream: (opts) => this.stream(opts) }
    },
    async *stream(options) {
      const next = script.shift() ?? textChunks('scripted-default')
      scriptedTurnCount += 1
      for (const chunk of next) {
        if (options.signal?.aborted) throw new Error('aborted')
        yield chunk
      }
    },
  }
  const disposeAdapter = ctx.llm.registerAdapter(['scripted-agent-tools'], scriptedAdapter)

  // Open profile-scoped organization SQLite and register AuthorityAdapterV1 + view on access.
  const orgDbPath = orgMod.resolveOrganizationDbPath(ctx)
  const orgDb = orgMod.openOrganizationDb(orgDbPath, 'WAL')
  const orgRepo = new orgMod.OrganizationRepository(orgDb)
  orgRepo.ensureDefaultPersonalOrg()
  const orgRuntime = orgMod.createOrganizationRuntime({ repository: orgRepo })
  let ownerPrincipal
  const disposeOrgAuth = access.register('authority', orgRuntime.authority)
  const disposeOrgView = access.register('view', {
    kind: 'organization',
    open(principal) {
      if (principal.subject?.kind === 'localOwner') ownerPrincipal = principal
      return orgRuntime.viewProvider.open(principal)
    },
  })

  // Authenticate owner client via host-managed 0600 owner.secret.
  const ownerSecret = access.getOwnerSecret()
  const ownerClient = unwrapOk(
    await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
    'authenticate localOwner',
  )
  if (!ownerPrincipal) throw new Error('expected host-bound ownerPrincipal from AccessServiceV1')

  // Register real provider-dsh backed by scripted LLM adapter on conductableSessionV1.
  const dshProvider = providerDshMod.createDshRuntimeProvider(providerDshMod.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:host-scripted',
    runtimeVersion: '0.4.1-alpha.1',
    defaultLlmProvider: 'scripted-agent-tools',
    defaultLlmModel: 'scripted-1',
  })
  const disposeProvider = sessionRegistry.register('provider', {
    id: 'dsh:host-scripted',
    apiRange: '^1.0.0',
    capabilities: dshProvider.describe().supportedCapabilities,
    implementation: dshProvider,
  })

  // Create real agent-tools runtime wired to organization authority + host endpoint binder.
  const agentTools = await agentToolsMod.createAgentToolsRuntime({
    getAccess: () => access,
    getAuthority: () => orgRuntime.authority,
    bindExecutionEndpoint: async ({ participantId, endpointRef }) =>
      ownerClient.organization.command('bindEndpoint', {
        requestId: `host-bind-${participantId}-${endpointRef}-${Date.now()}`,
        participantId,
        endpointRef,
        replaceActiveExecution: true,
      }),
  })
  const disposeMcpIngress = access.register('ingress', agentTools.mcpIngress)
  const disposeDshIngress = access.register('ingress', agentTools.dshIngress)
  const disposeResolver = sessionRegistry.register('toolAttachmentResolver', agentTools.attachments.resolver)
  const disposeInvalidation = orgRuntime.authority.onBindingInvalidated((bindingId) =>
    agentTools.store.invalidateBinding(bindingId),
  )
  const toolDisposers = agentTools.toolDescriptors.map((descriptor) =>
    ctx.tools.register({
      name: descriptor.name,
      description: descriptor.description,
      parameters: descriptor.inputSchema,
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: (args, exec) => agentTools.invokeDshNativeTool(exec, descriptor.name, args),
    }),
  )

  try {
    const mcpSessionRef = {
      id: 'codex:local::host-mcp-1',
      providerInstanceId: 'codex:local',
      nativeId: 'host-mcp-1',
    }
    const releasedSessionRef = {
      id: 'codex:local::host-released-1',
      providerInstanceId: 'codex:local',
      nativeId: 'host-released-1',
    }
    const revokedSessionRef = {
      id: 'codex:local::host-revoked-1',
      providerInstanceId: 'codex:local',
      nativeId: 'host-revoked-1',
    }

    if (phase === 'boot1') {
      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: 'host-at-org-setup',
          changes: [
            { kind: 'createParticipant', id: 'p_mcp', participantKind: 'agent', name: 'MCP Host Agent' },
            { kind: 'createParticipant', id: 'p_released', participantKind: 'agent', name: 'Released Agent' },
            { kind: 'createParticipant', id: 'p_revoked', participantKind: 'agent', name: 'Revoked Agent' },
            { kind: 'createScope', id: 's_host', name: 'Host Scope', parentUnitId: 'personal' },
            { kind: 'addMember', memberId: 'p_mcp', scopeId: 's_host' },
            { kind: 'addMember', memberId: 'p_released', scopeId: 's_host' },
            { kind: 'addMember', memberId: 'p_revoked', scopeId: 's_host' },
            { kind: 'grantCapability', principalId: 'p_mcp', capability: 'messaging.send', scopeId: 's_host' },
            { kind: 'grantCapability', principalId: 'p_mcp', capability: 'messaging.read', scopeId: 's_host' },
            { kind: 'grantCapability', principalId: 'p_revoked', capability: 'messaging.send', scopeId: 's_host' },
            { kind: 'grantCapability', principalId: 'p_revoked', capability: 'messaging.read', scopeId: 's_host' },
          ],
        }),
        'commit org setup',
      )

      // 1. Exercise provider-dsh scripted model via SessionClientV1 and wait for completion
      const createdDsh = unwrapOk(
        await ownerClient.session.command('create', {
          providerInstanceId: 'dsh:host-scripted',
          requestId: 'host-dsh-create-1',
          title: 'Scripted Host Session',
        }),
        'create scripted dsh session',
      )
      const dshSessionRef = createdDsh.created?.sessionRef
      if (!dshSessionRef) {
        throw new Error(`create did not return sessionRef: ${JSON.stringify(createdDsh)}`)
      }
      unwrapOk(
        await ownerClient.session.command('send', {
          sessionId: dshSessionRef.id,
          requestId: 'host-dsh-send-1',
          content: 'ping scripted model',
        }),
        'send scripted dsh turn',
      )
      let dshSendState = 'dispatched'
      const turnDeadline = Date.now() + 15_000
      while (Date.now() < turnDeadline) {
        const statusRes = unwrapOk(
          await ownerClient.session.query('commandStatus', { requestId: 'host-dsh-send-1' }),
          'query host-dsh-send-1 status',
        )
        dshSendState = statusRes.state
        if (dshSendState === 'completed' && scriptedTurnCount >= 1) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const dshHistory = unwrapOk(
        await ownerClient.session.query('history', { sessionId: dshSessionRef.id }),
        'query scripted dsh history',
      )
      const dshScriptedReplyPresent = JSON.stringify(dshHistory.items).includes('scripted-dsh-host-reply-1')

      // 2. Attachment resolve -> pending rejected -> confirm -> real mcp-stdio bridge call
      const ref1 = unwrapOk(
        await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_mcp' }),
        'issue ref1',
      )
      const resolved1 = await agentTools.attachments.resolver.resolve({
        kind: 'attachmentRef',
        attachmentRef: ref1,
        requester: ownerPrincipal.namespace,
      })
      if (!resolved1) throw new Error('expected resolved1 attachment')
      const boot1McpToken = resolved1.launch.env['CONDUCTABLE_BINDING_TOKEN']
      const jsonLeaksSecret = JSON.stringify(resolved1).includes(boot1McpToken)

      // Before confirm, mcp-stdio call MUST fail closed with FORBIDDEN
      const preConfirmCall = await callMcpBridge(resolved1, 'conductable_inbox', { scopeId: 's_host' })
      await agentTools.attachments.resolver.confirm(ref1, mcpSessionRef, ownerPrincipal.namespace)

      // After confirm, real mcp-stdio bridge sends a message to owner
      const mcpSendRes = await callMcpBridge(resolved1, 'conductable_send', {
        requestId: 'host-mcp-send-1',
        to: 'owner',
        scopeId: 's_host',
        kind: 'direct',
        content: [{ kind: 'text', text: 'hello from mcp-stdio in real DSH host' }],
        delivery: 'inbox',
      })
      const sentReceipt = unwrapOk(mcpSendRes, 'mcp conductable_send')

      // 3. Unconfirmed attachment released cleanly -> immediate re-resolve MUST reject with FORBIDDEN
      const ref2 = unwrapOk(
        await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_released' }),
        'issue ref2',
      )
      const resolved2 = await agentTools.attachments.resolver.resolve({
        kind: 'attachmentRef',
        attachmentRef: ref2,
        requester: ownerPrincipal.namespace,
      })
      if (!resolved2) throw new Error('expected resolved2 attachment')
      await agentTools.attachments.resolver.release(ref2)
      let releasedResolveCode = 'NONE'
      try {
        await agentTools.attachments.resolver.resolve({
          kind: 'attachmentRef',
          attachmentRef: ref2,
          requester: ownerPrincipal.namespace,
        })
      } catch (err) {
        releasedResolveCode = err?.code ?? 'ERR'
      }

      // 4. Third attachment confirmed, called via mcp-stdio, then revoked
      const ref3 = unwrapOk(
        await agentTools.attachments.issueAttachmentRef(ownerPrincipal, { participantId: 'p_revoked' }),
        'issue ref3',
      )
      const resolved3 = await agentTools.attachments.resolver.resolve({
        kind: 'attachmentRef',
        attachmentRef: ref3,
        requester: ownerPrincipal.namespace,
      })
      if (!resolved3) throw new Error('expected resolved3 attachment')
      const boot1RevokedToken = resolved3.launch.env['CONDUCTABLE_BINDING_TOKEN']
      await agentTools.attachments.resolver.confirm(ref3, revokedSessionRef, ownerPrincipal.namespace)
      const revokedPreCall = await callMcpBridge(resolved3, 'conductable_inbox', { scopeId: 's_host' })

      const revokedBindings = unwrapOk(
        await ownerClient.organization.query('bindings', { participantId: 'p_revoked', status: 'active' }),
        'query p_revoked bindings',
      )
      const revokedBindingId = revokedBindings.items.find((b) => b.endpointRef === 'codex:local:host-revoked-1')?.id
      if (!revokedBindingId) throw new Error('expected active binding for p_revoked')
      unwrapOk(
        await ownerClient.organization.command('revoke', {
          requestId: 'host-revoke-p-revoked',
          target: { kind: 'binding', bindingId: revokedBindingId },
        }),
        'revoke p_revoked binding',
      )
      const revokedPostCall = await callMcpBridge(resolved3, 'conductable_inbox', { scopeId: 's_host' })

      const boot1Grants = unwrapOk(await ownerClient.organization.query('grants', {}), 'query boot1 grants')
      const expectedGrants = boot1Grants.items
        .map((g) => `${g.id}|${g.principalId}|${g.scopeId}|${g.capability}|${g.effect}`)
        .toSorted()

      // Hand off Boot 1 bearer tokens strictly in-memory to parent test process (never written to disk)
      const handoffUrl = process.env.CONDUCTABLE_AT_HANDOFF_URL
      if (!handoffUrl) throw new Error('missing CONDUCTABLE_AT_HANDOFF_URL')
      const handoffRes = await fetch(`${handoffUrl}/boot1-tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boot1McpToken, boot1RevokedToken }),
      })
      if (!handoffRes.ok) throw new Error(`boot1 token handoff failed: ${handoffRes.status}`)

      writeFileSync(
        statePath,
        JSON.stringify(
          {
            mcpSessionRef,
            releasedSessionRef,
            revokedSessionRef,
            sentMessageId: sentReceipt.messageId,
            sentDeliveryId: sentReceipt.deliveryId,
            expectedGrants,
          },
          null,
          2,
        ),
        'utf8',
      )

      emit(tracePath, 'agent-tools-host/boot1-summary', {
        dshScriptedSendState: dshSendState,
        dshScriptedTurnCount: scriptedTurnCount,
        dshScriptedReplyPresent,
        jsonLeaksSecret,
        preConfirmCode: preConfirmCall?.ok ? 'OK' : preConfirmCall?.error?.code,
        mcpSendOk: mcpSendRes.ok,
        releasedResolveCode,
        revokedPreCallOk: revokedPreCall.ok,
        revokedPostCallCode: revokedPostCall?.ok ? 'OK' : revokedPostCall?.error?.code,
        grantCount: expectedGrants.length,
      })
      emit(tracePath, 'agent-tools-host/boot1-done', { status: 'PASS' })
      return
    }

    // --- Boot 2: fresh DSH host process after restart ---
    const state = JSON.parse(readFileSync(statePath, 'utf8'))

    // 1. Active binding restored across restart via sessionRef lookup and callable via mcp-stdio
    const restoredAttachment = await agentTools.attachments.resolver.resolve({
      kind: 'sessionRef',
      sessionRef: state.mcpSessionRef,
    })
    if (!restoredAttachment) throw new Error('expected restored attachment for p_mcp after restart')
    const boot2McpToken = restoredAttachment.launch.env['CONDUCTABLE_BINDING_TOKEN']
    const boot2McpSend = await callMcpBridge(restoredAttachment, 'conductable_send', {
      requestId: 'host-mcp-send-boot2',
      to: 'owner',
      scopeId: 's_host',
      kind: 'direct',
      content: [{ kind: 'text', text: 'hello after host restart' }],
      delivery: 'inbox',
    })

    // 2. Ask parent test process (which holds Boot 1 tokens strictly in memory) to probe Boot 2's broker
    const handoffUrl = process.env.CONDUCTABLE_AT_HANDOFF_URL
    if (!handoffUrl) throw new Error('missing CONDUCTABLE_AT_HANDOFF_URL')
    const probeRes = await fetch(`${handoffUrl}/probe-boot2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ brokerUrl: agentTools.broker.url, boot2McpToken }),
    })
    if (!probeRes.ok) throw new Error(`boot2 probe handoff failed: ${probeRes.status}`)
    const { staleTokenStatus, revokedTokenStatus, tokenRotatedAcrossRestart } = await probeRes.json()

    // 3. Released (unconfirmed) attachment has no binding after restart -> undefined
    const releasedAfterRestart = await agentTools.attachments.resolver.resolve({
      kind: 'sessionRef',
      sessionRef: state.releasedSessionRef,
    })

    // 4. Revoked binding MUST reject with FORBIDDEN on cold sessionRef lookup
    let revokedResolveCode = 'NONE'
    try {
      await agentTools.attachments.resolver.resolve({
        kind: 'sessionRef',
        sessionRef: state.revokedSessionRef,
      })
    } catch (err) {
      revokedResolveCode = err?.code ?? 'ERR'
    }

    // 5. No orphaned or mutated grants across restart (compare id + principal + scope + capability + effect)
    const boot2Grants = unwrapOk(await ownerClient.organization.query('grants', {}), 'query boot2 grants')
    const boot2GrantTuples = boot2Grants.items
      .map((g) => `${g.id}|${g.principalId}|${g.scopeId}|${g.capability}|${g.effect}`)
      .toSorted()

    // 6. Boot 1 durable message survived restart in owner inbox
    const ownerInbox = unwrapOk(
      await ownerClient.messaging.query('inbox', { scopeId: 's_host' }),
      'query owner inbox boot2',
    )
    const boot1MsgPresent = ownerInbox.items.some(
      (entry) => entry.message.id === state.sentMessageId && entry.message.from === 'p_mcp',
    )
    const boot2MsgPresent = ownerInbox.items.some(
      (entry) => entry.message.from === 'p_mcp' && entry.message.content[0]?.text === 'hello after host restart',
    )

    emit(tracePath, 'agent-tools-host/boot2-summary', {
      staleTokenStatus,
      tokenRotatedAcrossRestart,
      boot2McpSendOk: boot2McpSend.ok,
      releasedAfterRestartIsUndefined: releasedAfterRestart === undefined,
      revokedResolveCode,
      revokedTokenStatus,
      grantsUnchanged: JSON.stringify(boot2GrantTuples) === JSON.stringify(state.expectedGrants),
      boot1MsgPresent,
      boot2MsgPresent,
    })
    emit(tracePath, 'probe/done', { status: 'PASS' })
  } finally {
    for (const d of toolDisposers) d()
    disposeInvalidation()
    disposeResolver()
    disposeDshIngress()
    disposeMcpIngress()
    await agentTools.close()
    disposeProvider()
    disposeOrgView()
    disposeOrgAuth()
    orgDb.close()
    disposeAdapter()
  }
}

/** Cordis plugin entry. */
export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_AT_HOST_TRACE
  const statePath = process.env.CONDUCTABLE_AT_HOST_STATE
  const phase = process.env.CONDUCTABLE_AT_HOST_PHASE ?? 'boot1'
  if (!tracePath || !statePath) return

  runScenario(ctx, tracePath, statePath, phase).catch((err) => {
    emit(tracePath, 'probe/error', {
      phase,
      name: err instanceof Error ? err.name : (err?.code ?? 'UnknownError'),
      message: err instanceof Error ? err.message : JSON.stringify(err),
    })
  })
}
