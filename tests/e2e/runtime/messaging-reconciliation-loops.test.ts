/**
 * M2 Integration Candidate joint gate (directive §10, L8):
 * (3) Message batch reconciliation and loop suppression (lost receipts, hop limit, wake budget)
 * over the composed real packages (`session`, `organization`, `messaging`, `agent-tools`).
 */
import { describe, expect, it } from 'vitest'
import { asRequestId } from '../../../packages/api-v1/src/common/index.js'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointTransportV1,
  MemberReceiptV1,
  OutboundDeliveryV1,
  WakeupPolicyV1,
} from '../../../packages/api-v1/src/messaging/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import {
  composeM2Stack,
  unwrapOk,
  type ComposedM2Stack,
} from '../support/compose.js'

interface RecordedDelivery {
  readonly address: EndpointAddressV1
  readonly batch: OutboundDeliveryV1
}

async function setupTwoAgents(stack: ComposedM2Stack) {
  const owner = await stack.authenticateOwner()
  unwrapOk(
    await owner.organization.command('commit', {
      requestId: asRequestId('msg-e2e-setup-org'),
      changes: [
        { kind: 'createParticipant', id: 'p_alpha', participantKind: 'agent', name: 'Alpha' },
        { kind: 'createParticipant', id: 'p_beta', participantKind: 'agent', name: 'Beta' },
        { kind: 'grantCapability', principalId: 'p_alpha', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'grantCapability', principalId: 'p_beta', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
      ],
    }),
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('msg-e2e-bind-alpha'),
      participantId: 'p_alpha',
      endpointRef: 'dsh:alpha',
      primary: true,
    }),
  )
  unwrapOk(
    await owner.organization.command('bindEndpoint', {
      requestId: asRequestId('msg-e2e-bind-beta'),
      participantId: 'p_beta',
      endpointRef: 'dsh:beta',
      primary: true,
    }),
  )
  const alpha = unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: 'alpha' },
    }),
  )
  const beta = unwrapOk(
    await stack.access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: 'beta' },
    }),
  )
  return { owner, alpha, beta }
}

describe('M2 runtime joint gate: message batch reconciliation and loop suppression', () => {
  it('reconciles lost and in_doubt batch member receipts independently without duplicate delivery', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-msg-batch' })
    try {
      const { alpha, beta } = await setupTwoAgents(stack)

      const policy: WakeupPolicyV1 = {
        id: 'batch-reconcile-policy',
        maxHops: 10,
        cooldownMs: 0,
        batchWindowMs: 1_000,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      }
      const disposePolicy = stack.msgRuntime.registry.register('wakeupPolicy', policy)

      const deliveries: RecordedDelivery[] = []
      const statesAtDeliverEntry: Array<ReadonlyArray<{ readonly deliveryId: DeliveryId; readonly state: string | undefined }>> = []
      const reconcileOutcomes = new Map<DeliveryId, DeliveryReceiptV1>()
      let throwNextDeliver = false
      let deliveredTargetId: DeliveryId | undefined
      let inDoubtTargetId: DeliveryId | undefined

      const transport: EndpointTransportV1 = {
        id: 'dsh',
        async deliver(address, batch): Promise<readonly MemberReceiptV1[]> {
          // Capture each member's persisted durable state BEFORE any remote effect or throw,
          // then assert outside this callback so assertions never interfere with transport error handling.
          statesAtDeliverEntry.push(
            batch.members.map(m => ({
              deliveryId: m.deliveryId,
              state: stack.msgRepo.deliveryStatus(m.deliveryId)?.state,
            })),
          )
          deliveries.push({ address, batch })
          if (throwNextDeliver) {
            throwNextDeliver = false
            throw new Error('simulated transport crash after remote accept')
          }
          // Return delivered for s1, omit s2 (lost receipt), and return in_doubt for s3.
          const out: MemberReceiptV1[] = []
          for (const member of batch.members) {
            if (member.deliveryId === deliveredTargetId) {
              out.push({ deliveryId: member.deliveryId, receipt: { kind: 'delivered', externalReceiptId: 'ext-m1' } })
            } else if (member.deliveryId === inDoubtTargetId) {
              out.push({ deliveryId: member.deliveryId, receipt: { kind: 'in_doubt', reason: 'peer-ack-timeout' } })
            }
          }
          return out
        },
        async reconcile(deliveryId): Promise<DeliveryReceiptV1> {
          return reconcileOutcomes.get(deliveryId) ?? { kind: 'in_doubt', reason: 'still-unknown' }
        },
      }
      const disposeTransport = stack.msgRuntime.registry.register('endpoint', transport)

      try {
        const s1 = unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('batch-m1'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'batch item 1' }],
            delivery: 'batch',
          }),
        )
        const s2 = unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('batch-m2'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'batch item 2' }],
            delivery: 'batch',
          }),
        )
        const s3 = unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('batch-m3'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'batch item 3' }],
            delivery: 'batch',
          }),
        )

        deliveredTargetId = s1.deliveryId
        inDoubtTargetId = s3.deliveryId

        // Before batchWindowMs elapses, worker defers without calling transport.
        const early = await stack.msgRuntime.worker.processOnce()
        expect(early.kind).toBe('deferred')
        expect(deliveries).toHaveLength(0)

        // Advance past batchWindowMs so all three are delivered together in one batch.
        stack.clock.advance(1_001)
        const processed = await stack.msgRuntime.worker.processOnce()
        expect(processed.kind === 'delivered' || processed.kind === 'in_doubt').toBe(true)
        expect(deliveries).toHaveLength(1)
        const firstDelivery = deliveries[0]
        if (!firstDelivery) throw new Error('expected first batch delivery')
        expect(new Set(firstDelivery.batch.members.map(m => m.deliveryId))).toEqual(
          new Set([s1.deliveryId, s2.deliveryId, s3.deliveryId]),
        )
        expect(firstDelivery.batch.wake).toBe(true)

        // Prove every batch member was already persisted IN_DOUBT BEFORE external transport I/O.
        expect(statesAtDeliverEntry).toHaveLength(1)
        expect(statesAtDeliverEntry[0]?.map(s => s.state)).toEqual(['IN_DOUBT', 'IN_DOUBT', 'IN_DOUBT'])

        // Verify per-member states: m1 delivered, m2 (missing receipt) IN_DOUBT, m3 IN_DOUBT.
        expect(unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s1.deliveryId })).state).toBe('delivered')
        expect(unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s2.deliveryId })).state).toBe('IN_DOUBT')
        expect(unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s3.deliveryId })).state).toBe('IN_DOUBT')

        // Subsequent worker ticks MUST NOT blindly resend in_doubt members.
        expect((await stack.msgRuntime.worker.processOnce()).kind).toBe('idle')
        expect(deliveries).toHaveLength(1)

        // Reconcile independently: m2 confirmed delivered, m3 confirmed non-retryable failure -> dead_letter.
        reconcileOutcomes.set(s2.deliveryId, { kind: 'delivered', externalReceiptId: 'ext-m2-reconciled' })
        reconcileOutcomes.set(s3.deliveryId, { kind: 'failed', retryable: false, errorCode: 'peer-rejected' })

        const resolvedCount = await stack.msgRuntime.worker.reconcileInDoubt()
        expect(resolvedCount).toBe(2)
        expect(deliveries).toHaveLength(1)

        const d2 = unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s2.deliveryId }))
        const d3 = unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s3.deliveryId }))
        expect(d2.state).toBe('delivered')
        expect(d2.externalReceiptId).toBe('ext-m2-reconciled')
        expect(d3.state).toBe('dead_letter')

        // Recipient acks m2 -> transitions to processed.
        unwrapOk(
          await beta.messaging.command('ack', {
            requestId: asRequestId('ack-batch-m2'),
            deliveryId: s2.deliveryId,
          }),
        )
        expect(unwrapOk(await beta.messaging.query('delivery', { deliveryId: s2.deliveryId })).state).toBe('processed')

        // Total lost receipt (transport throws after remote effect): persists IN_DOUBT, never resends, reconciles cleanly.
        const s4 = unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('batch-throw-m4'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'throw batch 4' }],
            delivery: 'batch',
          }),
        )
        const s5 = unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('batch-throw-m5'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'throw batch 5' }],
            delivery: 'batch',
          }),
        )
        stack.clock.advance(1_001)
        throwNextDeliver = true
        const threwOutcome = await stack.msgRuntime.worker.processOnce()
        expect(threwOutcome.kind).toBe('in_doubt')
        expect(deliveries).toHaveLength(2)
        expect(statesAtDeliverEntry).toHaveLength(2)
        expect(statesAtDeliverEntry[1]?.map(s => s.state)).toEqual(['IN_DOUBT', 'IN_DOUBT'])
        expect(unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s4.deliveryId })).state).toBe('IN_DOUBT')
        expect(unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s5.deliveryId })).state).toBe('IN_DOUBT')

        // No blind resend on next worker tick.
        expect((await stack.msgRuntime.worker.processOnce()).kind).toBe('idle')
        expect(deliveries).toHaveLength(2)

        reconcileOutcomes.set(s4.deliveryId, { kind: 'delivered', externalReceiptId: 'ext-m4' })
        reconcileOutcomes.set(s5.deliveryId, { kind: 'delivered', externalReceiptId: 'ext-m5' })
        expect(await stack.msgRuntime.worker.reconcileInDoubt()).toBe(2)
        expect(unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s4.deliveryId })).state).toBe('delivered')
        expect(unwrapOk(await alpha.messaging.query('delivery', { deliveryId: s5.deliveryId })).state).toBe('delivered')
        expect(deliveries).toHaveLength(2)
      } finally {
        disposeTransport()
        disposePolicy()
      }
    } finally {
      await stack.dispose()
    }
  })

  it('suppresses two-agent ping-pong loops at maxHops via host-derived hopCount and resets on independent turns', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-msg-hops' })
    try {
      const { alpha, beta } = await setupTwoAgents(stack)

      const policy: WakeupPolicyV1 = {
        id: 'hop-limit-policy',
        maxHops: 3,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 20,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      }
      const disposePolicy = stack.msgRuntime.registry.register('wakeupPolicy', policy)

      const deliveredMessages: Array<{
        readonly to: string
        readonly deliveryId: DeliveryId
        readonly hopCount: number
        readonly causationId: string | undefined
      }> = []
      const transport: EndpointTransportV1 = {
        id: 'dsh',
        async deliver(_address, batch): Promise<readonly MemberReceiptV1[]> {
          return batch.members.map(member => {
            deliveredMessages.push({
              to: member.message.to,
              deliveryId: member.deliveryId,
              hopCount: member.message.hopCount,
              causationId: member.message.causationId,
            })
            // Host records active wake trigger for the woken recipient's turn (ADR-0007 §8).
            stack.msgRuntime.setTurnTrigger(member.message.to, {
              deliveryId: member.deliveryId,
              hopCount: member.message.hopCount,
            })
            return { deliveryId: member.deliveryId, receipt: { kind: 'delivered' } }
          })
        },
      }
      const disposeTransport = stack.msgRuntime.registry.register('endpoint', transport)

      try {
        // Hop 0: Alpha initiates independent message to Beta.
        const m0 = unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('hop-0'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'ping 0' }],
            delivery: 'wake',
          }),
        )
        expect((await stack.msgRuntime.worker.processOnce()).kind).toBe('delivered')

        // Hop 1: Beta replies while inside woken turn.
        const m1 = unwrapOk(
          await beta.messaging.command('reply', {
            requestId: asRequestId('hop-1'),
            replyTo: m0.messageId,
            content: [{ kind: 'text', text: 'pong 1' }],
            delivery: 'wake',
          }),
        )
        expect((await stack.msgRuntime.worker.processOnce()).kind).toBe('delivered')

        // Hop 2: Alpha tries a fresh `send` (not `reply`) while inside its woken turn — host still increments hopCount.
        const m2 = unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('hop-2'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'fresh send inside woken turn (hop 2)' }],
            delivery: 'wake',
          }),
        )
        expect((await stack.msgRuntime.worker.processOnce()).kind).toBe('delivered')

        // Hop 3: Beta replies again -> hopCount = 3 >= maxHops(3) -> loop suppressed to dead_letter!
        const m3 = unwrapOk(
          await beta.messaging.command('reply', {
            requestId: asRequestId('hop-3'),
            replyTo: m2.messageId,
            content: [{ kind: 'text', text: 'loop hop 3 should be suppressed' }],
            delivery: 'wake',
          }),
        )
        const suppressed = await stack.msgRuntime.worker.processOnce()
        expect(suppressed.kind).toBe('dead_letter')
        if (suppressed.kind === 'dead_letter') {
          expect(suppressed.errorCode).toContain('hop-limit-exceeded')
        }
        expect(unwrapOk(await beta.messaging.query('delivery', { deliveryId: m3.deliveryId })).state).toBe('dead_letter')

        // Only hops 0, 1, 2 were delivered, with host-derived causation chaining each triggering deliveryId.
        expect(deliveredMessages.map(d => d.hopCount)).toEqual([0, 1, 2])
        expect(deliveredMessages.map(d => d.causationId)).toEqual([undefined, m0.deliveryId, m1.deliveryId])

        // Clearing the host turn trigger starts a genuinely independent turn at hop 0 with no causationId.
        stack.msgRuntime.clearTurnTrigger('p_alpha')
        unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('independent-after-loop'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'new independent task' }],
            delivery: 'wake',
          }),
        )
        expect((await stack.msgRuntime.worker.processOnce()).kind).toBe('delivered')
        expect(deliveredMessages).toHaveLength(4)
        const fourth = deliveredMessages[3]
        if (!fourth) throw new Error('expected 4th delivered message')
        expect(fourth.hopCount).toBe(0)
        expect(fourth.causationId).toBeUndefined()
      } finally {
        disposeTransport()
        disposePolicy()
      }
    } finally {
      await stack.dispose()
    }
  })

  it('enforces per-participant wake budget by downgrading excess wakes to non-waking inbox delivery until window expires', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-msg-budget' })
    try {
      const { alpha, beta } = await setupTwoAgents(stack)

      const policy: WakeupPolicyV1 = {
        id: 'wake-budget-policy',
        maxHops: 10,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 2,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      }
      const disposePolicy = stack.msgRuntime.registry.register('wakeupPolicy', policy)

      const wakeFlags: boolean[] = []
      const transport: EndpointTransportV1 = {
        id: 'dsh',
        async deliver(_address, batch): Promise<readonly MemberReceiptV1[]> {
          wakeFlags.push(batch.wake)
          return batch.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' } }))
        },
      }
      const disposeTransport = stack.msgRuntime.registry.register('endpoint', transport)

      try {
        for (let i = 1; i <= 4; i += 1) {
          unwrapOk(
            await alpha.messaging.command('send', {
              requestId: asRequestId(`budget-msg-${i}`),
              to: 'p_beta',
              scopeId: DEFAULT_PERSONAL_SCOPE_ID,
              kind: 'direct',
              content: [{ kind: 'text', text: `wake attempt ${i}` }],
              delivery: 'wake',
            }),
          )
          const outcome = await stack.msgRuntime.worker.processOnce()
          expect(outcome.kind).toBe('delivered')
        }

        // First 2 woke the target; 3rd and 4th hit perParticipantBudget=2 and degraded to wake=false.
        expect(wakeFlags).toEqual([true, true, false, false])

        // All 4 messages are still durably delivered and readable in Beta's inbox.
        const inbox = unwrapOk(await beta.messaging.query('inbox', {}))
        expect(inbox.items).toHaveLength(4)

        // Advance past budgetWindowMs -> wake budget replenishes and 5th message wakes again.
        stack.clock.advance(60_001)
        unwrapOk(
          await alpha.messaging.command('send', {
            requestId: asRequestId('budget-msg-5-recovered'),
            to: 'p_beta',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'wake after budget window reset' }],
            delivery: 'wake',
          }),
        )
        const recovered = await stack.msgRuntime.worker.processOnce()
        expect(recovered.kind).toBe('delivered')
        expect(wakeFlags).toEqual([true, true, false, false, true])
      } finally {
        disposeTransport()
        disposePolicy()
      }
    } finally {
      await stack.dispose()
    }
  })
})
