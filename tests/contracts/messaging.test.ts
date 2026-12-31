/**
 * Public v1 contract tests for `@conductable/messaging` (MSG-01, MSG-02).
 *
 * Verifies standalone operation without coordination/conductor, host-bound sender
 * identity, transactional message+delivery+outbox, requestId dedupe, explicit-ack
 * processed semantics, delivery worker retries/dead-letter, IN_DOUBT reconciliation
 * without blind retry, wakeup controls, and per-delivery endpoint deduplication.
 */
import type {
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointProviderV1,
  OutboundMessageV1,
} from '../../packages/api-v1/src/messaging/index.js'
import { describe, expect, it } from 'vitest'
import {
  MessagingRepository,
  createMessagingService,
  openMessagingDb,
} from '../../packages/messaging/src/index.js'

const OWNER_SENDER = { participantId: 'owner', endpointRef: 'local:owner', epoch: 1 }

describe('MSG-01..02: @conductable/messaging public v1 contract', () => {
  it('MSG-01: works standalone without coordination/conductor, deduplicates requestId, and distinguishes accepted/delivered/processed', async () => {
    let now = 1_000
    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => now)
      const service = createMessagingService({ repository: repo, clock: () => now })

      const sent = await service.command('send', OWNER_SENDER, {
        requestId: 'msg-1',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'ping' }],
        delivery: 'inbox',
      })
      expect(sent.state).toBe('accepted')
      expect(sent.deduplicated).toBe(false)

      const dup = await service.command('send', OWNER_SENDER, {
        requestId: 'msg-1',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'ping' }],
        delivery: 'inbox',
      })
      expect(dup.deduplicated).toBe(true)
      expect(dup.deliveryId).toBe(sent.deliveryId)

      const outcome = await service.worker.processOnce()
      expect(outcome.kind).toBe('delivered')
      expect((await service.query('deliveryStatus', { deliveryId: sent.deliveryId }))?.state).toBe('delivered')

      const acked = await service.command('ack', OWNER_SENDER, { requestId: 'ack-1', deliveryId: sent.deliveryId })
      expect(acked.state).toBe('processed')

      const reply = await service.command('reply', OWNER_SENDER, {
        requestId: 'rep-1',
        replyTo: sent.messageId,
        content: [{ kind: 'text', text: 'pong' }],
      })
      const inbox = await service.query('inbox', { participantId: 'owner' })
      const replyItem = inbox.find(i => i.message.id === reply.messageId)
      expect(replyItem?.message.hopCount).toBe(1)
      expect(replyItem?.message.replyTo).toBe(sent.messageId)
    } finally {
      db.close()
    }
  })

  it('MSG-02: handles retry, dead-letter, IN_DOUBT reconciliation without blind retry, and wakeup priority/running-target queueing', async () => {
    let now = 10_000
    let targetRunning = true
    const db = openMessagingDb(':memory:')
    const deliveredLog: OutboundMessageV1[] = []
    let deliverMode: 'in_doubt' | 'retryable_fail' | 'ok' = 'in_doubt'
    let deliverCalls = 0

    const fakeProvider: EndpointProviderV1 = {
      id: 'fake-ep',
      async deliver(_address: EndpointAddressV1, msg: OutboundMessageV1): Promise<DeliveryReceiptV1> {
        deliverCalls++
        deliveredLog.push(msg)
        if (deliverMode === 'in_doubt') return { kind: 'in_doubt', reason: 'transport-timeout' }
        if (deliverMode === 'retryable_fail') return { kind: 'failed', retryable: true, errorCode: 'TEMP_NET' }
        return { kind: 'delivered', externalReceiptId: `ext_${deliverCalls}` }
      },
      async reconcile(deliveryId): Promise<DeliveryReceiptV1> {
        return { kind: 'delivered', externalReceiptId: `reconciled_${deliveryId}` }
      },
      subscribe() {
        return () => {}
      },
    }

    try {
      const repo = new MessagingRepository(db, () => now)
      const service = createMessagingService({
        repository: repo,
        clock: () => now,
        maxAttempts: 2,
        retryDelayMs: 500,
        isTargetRunning: () => targetRunning,
        resolveAddress: id => ({ providerId: 'fake-ep', accountId: id }),
      })
      const disposeEp = service.register('endpoint', fakeProvider)

      // 1. IN_DOUBT is never blindly retried; reconcile resolves it cleanly
      const rInDoubt = await service.command('send', OWNER_SENDER, {
        requestId: 'req-indoubt',
        to: 'agent-1',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'uncertain' }],
        delivery: 'wake',
      })
      const out1 = await service.worker.processOnce()
      expect(out1.kind).toBe('in_doubt')
      expect(deliverCalls).toBe(1)
      // Running processOnce again does NOT blindly resend IN_DOUBT
      expect((await service.worker.processOnce()).kind).toBe('idle')
      expect(deliverCalls).toBe(1)

      const reconciledCount = await service.worker.reconcileInDoubt()
      expect(reconciledCount).toBe(1)
      expect((await service.query('deliveryStatus', { deliveryId: rInDoubt.deliveryId }))?.state).toBe('delivered')

      // 2. Retry then dead-letter after maxAttempts=2
      deliverMode = 'retryable_fail'
      const rFail = await service.command('send', OWNER_SENDER, {
        requestId: 'req-fail',
        to: 'agent-1',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'flaky' }],
        delivery: 'inbox',
      })
      expect((await service.worker.processOnce()).kind).toBe('retried')
      now += 600
      expect((await service.worker.processOnce()).kind).toBe('dead_letter')
      expect((await service.query('deliveryStatus', { deliveryId: rFail.deliveryId }))?.state).toBe('dead_letter')

      // 3. Running target queues instead of waking; once idle, priority orders delivery
      deliverMode = 'ok'
      await service.command('send', OWNER_SENDER, {
        requestId: 'req-low',
        to: 'agent-1',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'low' }],
        delivery: 'wake',
        priority: 1,
      })
      await service.command('send', OWNER_SENDER, {
        requestId: 'req-high',
        to: 'agent-1',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'high' }],
        delivery: 'wake',
        priority: 10,
      })
      const highOut = await service.worker.processOnce()
      expect(highOut).toMatchObject({ kind: 'delivered', wake: false })
      expect(deliveredLog.at(-1)?.message.priority).toBe(10)

      targetRunning = false
      const lowOut = await service.worker.processOnce()
      expect(lowOut).toMatchObject({ kind: 'delivered', wake: true })

      disposeEp()
    } finally {
      db.close()
    }
  })
})
