/**
 * Real-DSH-host message batch reconciliation and loop suppression scenario (`tests/host/e2e/`).
 *
 * Exercises real `@conductable/messaging` outbox worker + `reconcileInDoubt` on the pinned DSH
 * host: batch delivery with an omitted member receipt reconciles without duplicate delivery, and
 * a two-agent ping-pong loop suppresses at `maxHops: 3` via host-derived `hopCount`.
 */
import { emit, mountConductableStack, unwrapOk, waitForCondition } from './driver-common.mjs'

/** Run the real-host batch reconciliation and hop-limit loop suppression scenario. */
export async function runMessagingLoopsScenario(ctx, mods, tracePath) {
  const turnTriggers = new Map()
  const { access, msgReg, owner } = await mountConductableStack(ctx, mods, turnTriggers, 25)

  unwrapOk(
    await owner.organization.command('commit', {
      requestId: 'host-loops-org',
      changes: [
        { kind: 'createParticipant', id: 'p_alpha', participantKind: 'agent', name: 'Alpha' },
        { kind: 'createParticipant', id: 'p_beta', participantKind: 'agent', name: 'Beta' },
        { kind: 'grantCapability', principalId: 'p_alpha', capability: '*', scopeId: 'personal' },
        { kind: 'grantCapability', principalId: 'p_beta', capability: '*', scopeId: 'personal' },
      ],
    }),
    'seed loops org',
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'host-loops-bind-a',
      participantId: 'p_alpha',
      endpointRef: 'dsh:alpha',
      primary: true,
    }),
    'bind alpha',
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: 'host-loops-bind-b',
      participantId: 'p_beta',
      endpointRef: 'dsh:beta',
      primary: true,
    }),
    'bind beta',
  )

  const alpha = unwrapOk(
    await access.authenticate({ kind: 'hostCall', ingressId: mods.agentTools.AGENT_TOOLS_DSH_INGRESS_ID, context: { agent: 'alpha' } }),
    'auth alpha',
  )
  const beta = unwrapOk(
    await access.authenticate({ kind: 'hostCall', ingressId: mods.agentTools.AGENT_TOOLS_DSH_INGRESS_ID, context: { agent: 'beta' } }),
    'auth beta',
  )

  const disposePolicy = msgReg.register('wakeupPolicy', {
    id: 'host-e2e-loops',
    maxHops: 3,
    cooldownMs: 0,
    batchWindowMs: 120,
    perParticipantBudget: 10,
    budgetWindowMs: 60_000,
    queueWhenRunning: false,
  })

  const batchDeliveries = []
  const reconciledIds = []
  const hopTrace = []
  let omittedDeliveryId
  let mode = 'batch'

  const disposeTransport = msgReg.register('endpoint', {
    id: 'dsh',
    async deliver(_addr, batch) {
      if (mode === 'batch') {
        batchDeliveries.push(batch.members.map(m => m.deliveryId))
        return batch.members
          .filter(m => m.deliveryId !== omittedDeliveryId)
          .map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` } }))
      }
      return batch.members.map(m => {
        hopTrace.push({ to: m.message.to, hopCount: m.message.hopCount, deliveryId: m.deliveryId })
        turnTriggers.set(m.message.to, { deliveryId: m.deliveryId, hopCount: m.message.hopCount })
        return { deliveryId: m.deliveryId, receipt: { kind: 'delivered' } }
      })
    },
    async reconcile(deliveryId) {
      reconciledIds.push(deliveryId)
      return { kind: 'delivered', externalReceiptId: `ext-reconciled-${deliveryId}` }
    },
  })

  try {
    const b1 = unwrapOk(
      await alpha.messaging.command('send', {
        requestId: 'host-batch-1',
        to: 'p_beta',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'batch 1' }],
        delivery: 'batch',
      }),
      'batch 1',
    )
    const b2 = unwrapOk(
      await alpha.messaging.command('send', {
        requestId: 'host-batch-2',
        to: 'p_beta',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'batch 2' }],
        delivery: 'batch',
      }),
      'batch 2',
    )
    omittedDeliveryId = b2.deliveryId

    await waitForCondition(async () => {
      const d1 = unwrapOk(await alpha.messaging.query('delivery', { deliveryId: b1.deliveryId }), 'd1')
      const d2 = unwrapOk(await alpha.messaging.query('delivery', { deliveryId: b2.deliveryId }), 'd2')
      return d1.state === 'delivered' && d2.state === 'delivered'
    })
    const d2Final = unwrapOk(await alpha.messaging.query('delivery', { deliveryId: b2.deliveryId }), 'd2 final')

    mode = 'hops'
    const h0 = unwrapOk(
      await alpha.messaging.command('send', {
        requestId: 'host-hop-0',
        to: 'p_beta',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'hop 0' }],
        delivery: 'wake',
      }),
      'hop 0',
    )
    await waitForCondition(() => hopTrace.length >= 1)

    unwrapOk(
      await beta.messaging.command('reply', {
        requestId: 'host-hop-1',
        replyTo: h0.messageId,
        content: [{ kind: 'text', text: 'hop 1' }],
        delivery: 'wake',
      }),
      'hop 1',
    )
    await waitForCondition(() => hopTrace.length >= 2)

    const h2 = unwrapOk(
      await alpha.messaging.command('send', {
        requestId: 'host-hop-2',
        to: 'p_beta',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'hop 2 fresh send inside woken turn' }],
        delivery: 'wake',
      }),
      'hop 2',
    )
    await waitForCondition(() => hopTrace.length >= 3)

    const h3 = unwrapOk(
      await beta.messaging.command('reply', {
        requestId: 'host-hop-3',
        replyTo: h2.messageId,
        content: [{ kind: 'text', text: 'hop 3 should dead-letter' }],
        delivery: 'wake',
      }),
      'hop 3',
    )
    await waitForCondition(async () => {
      const d3 = unwrapOk(await beta.messaging.query('delivery', { deliveryId: h3.deliveryId }), 'd3')
      return d3.state === 'dead_letter'
    })
    const d3Final = unwrapOk(await beta.messaging.query('delivery', { deliveryId: h3.deliveryId }), 'd3 final')

    emit(tracePath, 'loops/summary', {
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
