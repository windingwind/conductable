/**
 * Public v1 contract tests for `@conductable/messaging` (MSG-01, MSG-02).
 *
 * Verifies standalone operation, strict request validation, 0600 DB permissions,
 * lost-receipt IN_DOUBT parking without blind resend, first-enqueue-anchored batch
 * release, and live endpoint delivery wired through plugin `apply()`.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointProviderV1,
  MessagingServiceV1,
  OutboundMessageV1,
  SendMessageRequestV1,
} from '../../packages/api-v1/src/messaging/index.js'
import { describe, expect, it } from 'vitest'
import {
  MessagingRepository,
  apply as applyMessagingPlugin,
  createMessagingService,
  openMessagingDb,
} from '../../packages/messaging/src/index.js'

const OWNER_SENDER = { participantId: 'owner', endpointRef: 'local:owner', epoch: 1 }

describe('MSG-01..02: @conductable/messaging public v1 contract', () => {
  it('MSG-01: validates strict inputs, creates 0600 DB files, deduplicates requestId, and enforces explicit ack', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-mode-'))
    const filePath = join(dir, 'msg.sqlite')
    const fileDb = openMessagingDb(filePath)
    try {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    } finally {
      fileDb.close()
      rmSync(dir, { recursive: true, force: true })
    }

    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => 1_000)
      const service = createMessagingService({ repository: repo, clock: () => 1_000 })

      // Unknown kind and non-JSON bigint content rejected with INVALID
      await expect(
        service.command('send', OWNER_SENDER, {
          requestId: 'bad-kind',
          to: 'owner',
          scopeId: 'personal',
          kind: 'bogus',
          content: [{ kind: 'text', text: 'x' }],
          delivery: 'inbox',
        } as unknown as SendMessageRequestV1),
      ).rejects.toMatchObject({ code: 'INVALID' })

      await expect(
        service.command('send', OWNER_SENDER, {
          requestId: 'bad-bigint',
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'json', value: { n: 1n } }],
          delivery: 'inbox',
        }),
      ).rejects.toMatchObject({ code: 'INVALID' })

      const sent = await service.command('send', OWNER_SENDER, {
        requestId: 'msg-1',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'ping' }],
        delivery: 'inbox',
      })
      expect(sent.state).toBe('accepted')

      const dup = await service.command('send', OWNER_SENDER, {
        requestId: 'msg-1',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'ping' }],
        delivery: 'inbox',
      })
      expect(dup.deduplicated).toBe(true)

      expect((await service.worker.processOnce()).kind).toBe('delivered')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sent.deliveryId }))?.state).toBe('delivered')

      const acked = await service.command('ack', OWNER_SENDER, { requestId: 'ack-1', deliveryId: sent.deliveryId })
      expect(acked.state).toBe('processed')

      const reply = await service.command('reply', OWNER_SENDER, {
        requestId: 'rep-1',
        replyTo: sent.messageId,
        content: [{ kind: 'text', text: 'pong' }],
      })
      const inbox = await service.query('inbox', { reader: OWNER_SENDER, participantId: 'owner' })
      expect(inbox.find(i => i.message.id === reply.messageId)?.message.hopCount).toBe(1)
    } finally {
      db.close()
    }
  })

  it('MSG-02: parks lost-receipt exceptions in IN_DOUBT without blind resend, releases anchored batches, and retries confirmed retryables', async () => {
    let now = 1_000
    const db = openMessagingDb(':memory:')
    const deliveredLog: OutboundMessageV1[] = []
    let mode: 'throw_after_effect' | 'retryable_fail' | 'ok' = 'throw_after_effect'
    let externalEffects = 0
    let reconciledAddress: EndpointAddressV1 | undefined

    const fakeProvider: EndpointProviderV1 = {
      id: 'fake-ep',
      async deliver(_address, msg): Promise<DeliveryReceiptV1> {
        externalEffects++
        deliveredLog.push(msg)
        if (mode === 'throw_after_effect') throw new Error('lost-receipt-network-drop')
        if (mode === 'retryable_fail') return { kind: 'failed', retryable: true, errorCode: 'TEMP_NET' }
        return { kind: 'delivered', externalReceiptId: `ext_${externalEffects}` }
      },
      async reconcile(deliveryId, address): Promise<DeliveryReceiptV1> {
        reconciledAddress = address
        return { kind: 'delivered', externalReceiptId: `rec_${deliveryId}` }
      },
      subscribe: () => () => {},
    }

    try {
      const repo = new MessagingRepository(db, () => now)
      const service = createMessagingService({
        repository: repo,
        clock: () => now,
        maxAttempts: 2,
        retryDelayMs: 500,
        resolveAddress: id => ({ providerId: 'fake-ep', accountId: id }),
      })
      const disposeEp = service.register('endpoint', fakeProvider)

      // 1. Lost-receipt exception parks in IN_DOUBT; advancing past 10s lease NEVER blind-resends
      const rLost = await service.command('send', OWNER_SENDER, {
        requestId: 'req-lost',
        to: 'agent-1',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'no duplicate' }],
        delivery: 'wake',
      })
      expect((await service.worker.processOnce()).kind).toBe('in_doubt')
      expect(externalEffects).toBe(1)

      now += 15_000
      expect((await service.worker.processOnce()).kind).toBe('idle')
      expect(externalEffects).toBe(1)

      expect(await service.worker.reconcileInDoubt()).toBe(1)
      expect(reconciledAddress).toEqual({ providerId: 'fake-ep', accountId: 'agent-1' })
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: rLost.deliveryId }))?.state).toBe('delivered')

      // 2. Confirmed retryable failure retries and dead-letters at maxAttempts
      mode = 'retryable_fail'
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
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: rFail.deliveryId }))?.state).toBe('dead_letter')

      // 3. Batch window anchored to first enqueue (t=20_000): defers at 20_000, releases together at 22_000
      mode = 'ok'
      now = 20_000
      await service.command('send', OWNER_SENDER, {
        requestId: 'req-b1',
        to: 'agent-2',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'batch-1' }],
        delivery: 'batch',
      })
      await service.command('send', OWNER_SENDER, {
        requestId: 'req-b2',
        to: 'agent-2',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'batch-2' }],
        delivery: 'batch',
      })
      expect((await service.worker.processOnce()).kind).toBe('deferred')
      now = 22_000
      const batchOut = await service.worker.processOnce()
      expect(batchOut).toMatchObject({ kind: 'delivered', wake: true })
      expect(deliveredLog.at(-1)?.batchMessages?.length).toBe(1)

      disposeEp()
    } finally {
      db.close()
    }
  })

  it('M1: plugin apply() drives worker lifecycle and delivers wake messages to registered endpoints cleanly on shutdown', async () => {
    const provided = new Map<string, unknown>()
    const disposers: Array<() => Promise<void> | void> = []
    const fakeCtx = {
      get: (k: string) => provided.get(k),
      provide: (k: string, v: unknown) => { provided.set(k, v) },
      effect: (fn: () => () => Promise<void> | void) => { disposers.push(fn()) },
      logger: { warn: () => {} },
    } as unknown as Context

    applyMessagingPlugin(fakeCtx, { dbPath: ':memory:', pollIntervalMs: 10 })
    const service = provided.get('conductableMessagingV1') as MessagingServiceV1
    const received: OutboundMessageV1[] = []
    service.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, msg) {
        received.push(msg)
        return { kind: 'delivered', externalReceiptId: 'live-1' }
      },
      subscribe: () => () => {},
    })

    try {
      const sent = await service.command('send', OWNER_SENDER, {
        requestId: 'live-wake-1',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'wake through plugin' }],
        delivery: 'wake',
      })
      // Wait briefly for plugin's wired worker loop to drain
      for (let i = 0; i < 20 && received.length === 0; i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      expect(received).toHaveLength(1)
      expect(received[0]?.wake).toBe(true)
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sent.deliveryId }))?.state).toBe('delivered')
    } finally {
      for (const dispose of disposers) await dispose()
    }
  })
})
