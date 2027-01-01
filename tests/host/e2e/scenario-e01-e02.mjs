/**
 * Wave-2 real-DSH-host scenario implementations for E01 (companion unload/reload isolation)
 * and E02 (three-participant active `agent-tools` ring, batch reconciliation, and loop suppression).
 */
import { emit, mountConductableStack, textChunks, unwrapOk, waitForCondition } from './driver-common.mjs'

function makeCompanionProvider(providerId, generation) {
  const listeners = new Set()
  return {
    provider: {
      describe: () => ({ id: providerId, harness: 'fake', runtimeVersion: '1.0.0', supportedCapabilities: ['session.discover'] }),
      capabilities: async () => ({
        providerInstanceId: providerId,
        generation,
        capabilities: { 'session.discover': { supported: true, available: true, authorized: true } },
      }),
      discover: async () => ({ items: [] }),
      snapshot: async () => { throw new Error('not found') },
      create: async () => { throw new Error('unsupported') },
      execute: async () => ({ requestId: 'noop', status: 'rejected' }),
      subscribe: cb => { listeners.add(cb); return () => listeners.delete(cb) },
      dispose: async () => { listeners.clear() },
    },
    emitRaw(ev) {
      for (const cb of Array.from(listeners)) cb(ev)
    },
  }
}

async function invokeRegisteredTool(ctx, toolName, args, agent) {
  const tool = ctx.tools.get(toolName)
  if (!tool || typeof tool.execute !== 'function') {
    throw new Error(`Required @conductable/agent-tools tool "${toolName}" is not registered on ctx.tools`)
  }
  return unwrapOk(await tool.execute(args, { agent }), `${toolName}(${agent})`)
}

/** E01 real-DSH-host scenario: companion provider unload/reload while real DSH session stays managed & executable. */
export async function runE01HostScenario(ctx, mods, tracePath, script) {
  const { sessionReg, owner } = await mountConductableStack(ctx, mods, new Map(), 50)

  const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:e01-real',
    runtimeVersion: '0.4.1-alpha.1',
    defaultLlmProvider: 'host-e2e',
    defaultLlmModel: 'host-e2e-scripted-1',
  })
  const disposeDsh = sessionReg.register('provider', {
    id: 'dsh:e01-real',
    apiRange: '^1.0.0',
    capabilities: realDsh.describe().supportedCapabilities,
    implementation: realDsh,
  })
  const comp1 = makeCompanionProvider('fake:e01-companion', 1)
  let disposeComp = sessionReg.register('provider', {
    id: 'fake:e01-companion',
    apiRange: '^1.0.0',
    capabilities: ['session.discover'],
    implementation: comp1.provider,
  })

  try {
    await sessionReg.reconcileProvider('dsh:e01-real')
    await sessionReg.reconcileProvider('fake:e01-companion')

    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: 'dsh:e01-real',
        requestId: 'e01-host-create-dsh',
        title: 'E01 Real DSH Session',
      }),
      'e01 create dsh',
    )
    const sessionId = created.sessionId
    const dshRef = created.created.sessionRef

    // Attempt spoofed event from companion before unload.
    comp1.emitRaw({
      kind: 'session.observed',
      providerInstanceId: 'fake:e01-companion',
      generation: 1,
      sequence: 1,
      occurredAt: new Date().toISOString(),
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: dshRef,
      observation: {
        ref: dshRef,
        ownership: 'observed',
        lifecycle: 'closed',
        nativeState: 'closed',
        activity: 'idle',
        connectivity: 'offline',
        title: 'SPOOFED',
        pendingRequests: [],
        observedAt: new Date().toISOString(),
        source: 'native-event',
        confidence: 'authoritative',
        generation: 1,
      },
    })

    // 1. Unload companion provider -> DSH session remains managed and executable.
    disposeComp()
    const compCapsAfterUnload = await owner.session.query('capabilities', { providerInstanceId: 'fake:e01-companion' })
    script.push(textChunks('dsh-after-companion-unload'))
    const sendAfterUnload = unwrapOk(
      await owner.session.command('send', {
        sessionId,
        requestId: 'e01-host-send-after-unload',
        content: 'ping while companion unloaded',
      }),
      'send after unload',
    )
    const settledAfterUnload = await waitForCondition(async () => {
      const st = unwrapOk(await owner.session.query('commandStatus', { requestId: 'e01-host-send-after-unload' }), 'st1')
      return st.state === 'completed' ? st : null
    })
    const obsAfterUnload = unwrapOk(await owner.session.query('get', { sessionId }), 'get after unload')

    // 2. Reload companion provider at generation 2 -> DSH session remains managed and executable.
    const comp2 = makeCompanionProvider('fake:e01-companion', 2)
    disposeComp = sessionReg.register('provider', {
      id: 'fake:e01-companion',
      apiRange: '^1.0.0',
      capabilities: ['session.discover'],
      implementation: comp2.provider,
    })
    await sessionReg.reconcileProvider('fake:e01-companion')
    const compCapsAfterReload = await owner.session.query('capabilities', { providerInstanceId: 'fake:e01-companion' })

    script.push(textChunks('dsh-after-companion-reload'))
    const sendAfterReload = unwrapOk(
      await owner.session.command('send', {
        sessionId,
        requestId: 'e01-host-send-after-reload',
        content: 'ping after companion reload',
      }),
      'send after reload',
    )
    const settledAfterReload = await waitForCondition(async () => {
      const st = unwrapOk(await owner.session.query('commandStatus', { requestId: 'e01-host-send-after-reload' }), 'st2')
      return st.state === 'completed' ? st : null
    })
    const obsAfterReload = unwrapOk(await owner.session.query('get', { sessionId }), 'get after reload')

    emit(tracePath, 'e01/summary', {
      title: obsAfterReload.title,
      ownershipAfterUnload: obsAfterUnload.ownership,
      ownershipAfterReload: obsAfterReload.ownership,
      lifecycleAfterReload: obsAfterReload.lifecycle,
      companionUnavailableAfterUnload: !compCapsAfterUnload.ok,
      companionAvailableAfterReload: compCapsAfterReload.ok,
      sendAfterUnloadAccepted: sendAfterUnload.state !== 'rejected',
      sendAfterUnloadSettled: settledAfterUnload.state,
      sendAfterReloadAccepted: sendAfterReload.state !== 'rejected',
      sendAfterReloadSettled: settledAfterReload.state,
    })
    emit(tracePath, 'probe/done')
  } finally {
    disposeComp()
    disposeDsh()
    await realDsh.dispose()
  }
}

/** E02 real-DSH-host scenario: 3-participant agent-tools forward/reverse ring, batch reconcile, and linked-reply hop limit. */
export async function runE02HostScenario(ctx, mods, tracePath) {
  const turnTriggers = new Map()
  const { access, msgReg, owner } = await mountConductableStack(ctx, mods, turnTriggers, 25)

  await waitForCondition(() => Boolean(ctx.tools.get('conductable_send') && ctx.tools.get('conductable_reply') && ctx.tools.get('conductable_ack')))

  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'e02-host-org',
      changes: [
        { kind: 'createParticipant', id: 'p_dsh', participantKind: 'agent', name: 'DSH' },
        { kind: 'createParticipant', id: 'p_codex', participantKind: 'agent', name: 'Codex' },
        { kind: 'createParticipant', id: 'p_claude', participantKind: 'agent', name: 'Claude' },
        { kind: 'grantCapability', principalId: 'p_dsh', capability: '*', scopeId: 'personal' },
        { kind: 'grantCapability', principalId: 'p_codex', capability: '*', scopeId: 'personal' },
        { kind: 'grantCapability', principalId: 'p_claude', capability: '*', scopeId: 'personal' },
      ],
    }),
    'e02 seed org',
  )
  for (const [participantId, endpointRef] of [
    ['p_dsh', 'dsh:e02-dsh'],
    ['p_codex', 'dsh:e02-codex'],
    ['p_claude', 'dsh:e02-claude'],
  ]) {
    unwrapOk(
      await owner.organization.command('bindEndpoint', {
        requestId: `e02-bind-${participantId}`,
        participantId,
        endpointRef,
        primary: true,
      }),
      `bind ${participantId}`,
    )
  }

  const authClient = async agent =>
    unwrapOk(
      await access.authenticate({
        kind: 'hostCall',
        ingressId: mods.agentTools.AGENT_TOOLS_DSH_INGRESS_ID,
        context: { agent },
      }),
      `auth ${agent}`,
    )
  const clients = {
    'e02-dsh': await authClient('e02-dsh'),
    'e02-codex': await authClient('e02-codex'),
    'e02-claude': await authClient('e02-claude'),
  }

  const disposePolicy = msgReg.register('wakeupPolicy', {
    id: 'e02-host-policy',
    maxHops: 3,
    cooldownMs: 0,
    batchWindowMs: 120,
    perParticipantBudget: 20,
    budgetWindowMs: 60_000,
    queueWhenRunning: false,
  })

  const ringEdges = []
  const batchDeliveries = []
  const reconciledIds = []
  const hopTrace = []
  let omittedDeliveryId
  let phase = 'ring'

  const disposeTransport = msgReg.register('endpoint', {
    id: 'dsh',
    async deliver(_addr, batch) {
      if (phase === 'batch') {
        batchDeliveries.push(batch.members.map(m => m.deliveryId))
        return batch.members
          .filter(m => m.deliveryId !== omittedDeliveryId)
          .map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` } }))
      }
      return batch.members.map(m => {
        if (phase === 'ring') ringEdges.push(`${m.message.from}->${m.message.to}`)
        if (phase === 'hops') {
          hopTrace.push({ to: m.message.to, hopCount: m.message.hopCount })
          turnTriggers.set(m.message.to, { deliveryId: m.deliveryId, hopCount: m.message.hopCount })
        }
        return { deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` } }
      })
    },
    async reconcile(deliveryId) {
      reconciledIds.push(deliveryId)
      return { kind: 'delivered', externalReceiptId: `ext-reconciled-${deliveryId}` }
    },
  })

  try {
    // 1. Forward + reverse ring via registered @conductable/agent-tools handlers.
    const ringSteps = [
      { agent: 'e02-dsh', receiver: 'e02-codex', req: 'e02h-fwd-1', to: 'p_codex' },
      { agent: 'e02-codex', receiver: 'e02-claude', req: 'e02h-fwd-2', to: 'p_claude' },
      { agent: 'e02-claude', receiver: 'e02-dsh', req: 'e02h-fwd-3', to: 'p_dsh' },
      { agent: 'e02-dsh', receiver: 'e02-claude', req: 'e02h-rev-1', to: 'p_claude' },
      { agent: 'e02-claude', receiver: 'e02-codex', req: 'e02h-rev-2', to: 'p_codex' },
      { agent: 'e02-codex', receiver: 'e02-dsh', req: 'e02h-rev-3', to: 'p_dsh' },
    ]
    for (const s of ringSteps) {
      const sent = await invokeRegisteredTool(
        ctx,
        'conductable_send',
        { requestId: s.req, to: s.to, scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: s.req }], delivery: 'wake' },
        s.agent,
      )
      await waitForCondition(async () => unwrapOk(await clients[s.agent].messaging.query('delivery', { deliveryId: sent.deliveryId }), 'q').state === 'delivered')
      await invokeRegisteredTool(ctx, 'conductable_ack', { requestId: `${s.req}-ack`, deliveryId: sent.deliveryId }, s.receiver)
      await waitForCondition(async () => unwrapOk(await clients[s.agent].messaging.query('delivery', { deliveryId: sent.deliveryId }), 'ack').state === 'processed')
    }
    const ringEdgesSnapshot = [...ringEdges]

    // 2. Batch delivery via conductable_send with omitted receipt -> reconcile without duplicate send.
    phase = 'batch'
    const b1 = await invokeRegisteredTool(
      ctx,
      'conductable_send',
      { requestId: 'e02h-batch-1', to: 'p_codex', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'b1' }], delivery: 'batch' },
      'e02-dsh',
    )
    const b2 = await invokeRegisteredTool(
      ctx,
      'conductable_send',
      { requestId: 'e02h-batch-2', to: 'p_codex', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'b2' }], delivery: 'batch' },
      'e02-dsh',
    )
    omittedDeliveryId = b2.deliveryId
    await waitForCondition(async () => {
      const d1 = unwrapOk(await clients['e02-dsh'].messaging.query('delivery', { deliveryId: b1.deliveryId }), 'b1')
      const d2 = unwrapOk(await clients['e02-dsh'].messaging.query('delivery', { deliveryId: b2.deliveryId }), 'b2')
      return d1.state === 'delivered' && d2.state === 'delivered'
    })
    const d2Final = unwrapOk(await clients['e02-dsh'].messaging.query('delivery', { deliveryId: b2.deliveryId }), 'b2 final')

    // 3. Linked conductable_reply hop-limit suppression at maxHops: 3.
    phase = 'hops'
    const h0 = await invokeRegisteredTool(
      ctx,
      'conductable_send',
      { requestId: 'e02h-hop-0', to: 'p_codex', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'h0' }], delivery: 'wake' },
      'e02-dsh',
    )
    await waitForCondition(() => hopTrace.length >= 1)
    const h1 = await invokeRegisteredTool(
      ctx,
      'conductable_reply',
      { requestId: 'e02h-hop-1', replyTo: h0.messageId, content: [{ kind: 'text', text: 'h1' }], delivery: 'wake' },
      'e02-codex',
    )
    await waitForCondition(() => hopTrace.length >= 2)
    const h2 = await invokeRegisteredTool(
      ctx,
      'conductable_reply',
      { requestId: 'e02h-hop-2', replyTo: h1.messageId, content: [{ kind: 'text', text: 'h2' }], delivery: 'wake' },
      'e02-dsh',
    )
    await waitForCondition(() => hopTrace.length >= 3)
    const h3 = await invokeRegisteredTool(
      ctx,
      'conductable_reply',
      { requestId: 'e02h-hop-3', replyTo: h2.messageId, content: [{ kind: 'text', text: 'h3' }], delivery: 'wake' },
      'e02-codex',
    )
    await waitForCondition(async () => unwrapOk(await clients['e02-codex'].messaging.query('delivery', { deliveryId: h3.deliveryId }), 'h3').state === 'dead_letter')
    const d3Final = unwrapOk(await clients['e02-codex'].messaging.query('delivery', { deliveryId: h3.deliveryId }), 'h3 final')

    emit(tracePath, 'e02/summary', {
      ringEdges: ringEdgesSnapshot,
      batchDeliverCallCount: batchDeliveries.length,
      reconciledIds,
      b2DeliveryId: b2.deliveryId,
      b2ExternalReceiptId: d2Final.externalReceiptId,
      hopCounts: hopTrace.map(h => h.hopCount),
      h3State: d3Final.state,
    })
    emit(tracePath, 'probe/done')
  } finally {
    disposeTransport()
    disposePolicy()
  }
}
