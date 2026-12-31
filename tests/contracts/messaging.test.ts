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
import {
  OrganizationRepository,
  createOrganizationService,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'

class SimulatedTransportDropError extends Error {
  readonly code = 'TRANSPORT_DROP' as const

  constructor(reason: string) {
    super(reason)
    this.name = 'SimulatedTransportDropError'
  }
}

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

      // m5: same requestId + different payload -> CONFLICT
      await expect(
        service.command('send', OWNER_SENDER, {
          requestId: 'msg-1',
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'different payload' }],
          delivery: 'inbox',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })

      // M7: payload-supplied hopCount rejected with INVALID
      await expect(
        service.command('send', OWNER_SENDER, {
          requestId: 'bad-hop',
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'forged hop' }],
          delivery: 'inbox',
          hopCount: 0,
        } as unknown as SendMessageRequestV1),
      ).rejects.toMatchObject({ code: 'INVALID' })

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

      // 3. Batch window anchored to first enqueue (t=20_000): defers at 20_000, releases together at 22_000;
      //    M2 & M7: peer derived at hopCount=4 via real causation chain is excluded from batchMessages and suppressed separately
      mode = 'ok'
      now = 19_000
      // Build a real 3-hop causation chain (h0 -> h1 -> h2 -> h3) first so next message with causationId=prevId has hopCount=4
      let prevId = (
        await service.command('send', OWNER_SENDER, {
          requestId: 'req-chain-0',
          to: 'agent-chain',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'hop-0' }],
          delivery: 'inbox',
        })
      ).messageId
      await service.worker.processOnce()
      for (let hop = 1; hop <= 3; hop++) {
        const step = await service.command('send', OWNER_SENDER, {
          requestId: `req-chain-${hop}`,
          to: 'agent-chain',
          scopeId: 'personal',
          causationId: prevId,
          kind: 'direct',
          content: [{ kind: 'text', text: `hop-${hop}` }],
          delivery: 'inbox',
        })
        prevId = step.messageId
        await service.worker.processOnce()
      }

      now = 20_000
      await service.command('send', OWNER_SENDER, {
        requestId: 'req-b1',
        to: 'agent-2',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'batch-1' }],
        delivery: 'batch',
      })
      const b2 = await service.command('send', OWNER_SENDER, {
        requestId: 'req-b2',
        to: 'agent-2',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'batch-2' }],
        delivery: 'batch',
      })
      expect((await service.worker.processOnce()).kind).toBe('deferred')

      now = 22_000
      await service.command('send', OWNER_SENDER, {
        requestId: 'req-b-loop',
        to: 'agent-2',
        scopeId: 'personal',
        causationId: prevId,
        kind: 'direct',
        content: [{ kind: 'text', text: 'batch-loop' }],
        delivery: 'batch',
      })
      const batchOut = await service.worker.processOnce()
      expect(batchOut).toMatchObject({ kind: 'delivered', wake: true })
      expect(deliveredLog.at(-1)?.batchMessages?.length).toBe(1)
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: b2.deliveryId }))?.state).toBe('delivered')
      expect((await service.worker.processOnce()).kind).toBe('dead_letter')

      // M5: when a batch of 2 goes IN_DOUBT, reconcileInDoubt settles BOTH primary and batch peer
      mode = 'throw_after_effect'
      now = 30_000
      const ib1 = await service.command('send', OWNER_SENDER, {
        requestId: 'req-ib1',
        to: 'agent-3',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'indoubt-batch-1' }],
        delivery: 'batch',
      })
      const ib2 = await service.command('send', OWNER_SENDER, {
        requestId: 'req-ib2',
        to: 'agent-3',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'indoubt-batch-2' }],
        delivery: 'batch',
      })
      expect((await service.worker.processOnce()).kind).toBe('deferred')
      now = 32_000
      expect((await service.worker.processOnce()).kind).toBe('in_doubt')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: ib1.deliveryId }))?.state).toBe('IN_DOUBT')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: ib2.deliveryId }))?.state).toBe('IN_DOUBT')
      expect(await service.worker.reconcileInDoubt()).toBe(1)
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: ib1.deliveryId }))?.state).toBe('delivered')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: ib2.deliveryId }))?.state).toBe('delivered')

      disposeEp()
    } finally {
      db.close()
    }
  })

  it('B2 & M1: stale worker claim skips I/O after lease expiry, and org-mode never falls back to unbound single provider', async () => {
    let now = 1_000
    const db = openMessagingDb(':memory:')
    const orgDb = openOrganizationDb(':memory:')
    let providerCalls = 0
    let releaseFirstResolver: (() => void) | undefined
    let firstResolverPaused = false

    try {
      // B2 regression: pause first processOnce in resolveAddress (resolves to undefined -> inbox fallback),
      // advance past lease, let second resolve endpoint -> deliver & throw -> IN_DOUBT, then release first:
      // first stale inbox-fallback MUST return idle and MUST NOT overwrite IN_DOUBT or recorded endpointRef.
      const repo = new MessagingRepository(db, () => now)
      const service = createMessagingService({
        repository: repo,
        clock: () => now,
        resolveAddress: async (id) => {
          if (!firstResolverPaused) {
            firstResolverPaused = true
            await new Promise<void>((r) => { releaseFirstResolver = r })
            return undefined
          }
          return { providerId: 'fake-b2', accountId: id }
        },
      })
      service.register('endpoint', {
        id: 'fake-b2',
        async deliver() {
          providerCalls++
          throw new SimulatedTransportDropError('lost-receipt')
        },
        subscribe: () => () => {},
      })

      const sent = await service.command('send', OWNER_SENDER, {
        requestId: 'b2-stale',
        to: 'agent-stale',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'once only' }],
        delivery: 'wake',
      })
      const firstRun = service.worker.processOnce()
      now += 11_000
      const secondOut = await service.worker.processOnce()
      expect(secondOut.kind).toBe('in_doubt')
      expect(providerCalls).toBe(1)

      releaseFirstResolver?.()
      const firstOut = await firstRun
      expect(firstOut.kind).toBe('idle')
      expect(providerCalls).toBe(1)
      const finalStatus = await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sent.deliveryId })
      expect(finalStatus?.state).toBe('IN_DOUBT')
      expect(finalStatus?.endpointRef).toBe(JSON.stringify({ providerId: 'fake-b2', accountId: 'agent-stale' }))

      // M1 regression: with organization installed and no matching binding, single registered provider is NOT called
      const orgRepo = new OrganizationRepository(orgDb, () => now)
      orgRepo.ensureDefaultPersonalOrg()
      const org = createOrganizationService({ repository: orgRepo, clock: () => now })
      await org.command('commit', {
        requestId: 'm1-unbound',
        caller: OWNER_SENDER,
        changes: [{ kind: 'createParticipant', id: 'p_unbound', participantKind: 'agent', name: 'Unbound' }],
      })

      const msgDb2 = openMessagingDb(':memory:')
      try {
        let otherCalls = 0
        const msg2 = createMessagingService({
          repository: new MessagingRepository(msgDb2, () => now),
          getOrganization: () => org,
          clock: () => now,
        })
        msg2.register('endpoint', {
          id: 'other',
          async deliver() {
            otherCalls++
            return { kind: 'delivered' }
          },
          subscribe: () => () => {},
        })
        await msg2.command('send', OWNER_SENDER, {
          requestId: 'm1-send',
          to: 'p_unbound',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'inbox only' }],
          delivery: 'wake',
        })
        const out = await msg2.worker.processOnce()
        expect(out).toMatchObject({ kind: 'delivered', wake: false })
        expect(otherCalls).toBe(0)
      } finally {
        msgDb2.close()
      }
    } finally {
      db.close()
      orgDb.close()
    }
  })

  it('M1, M5 & M6: plugin apply() drives delivery + IN_DOUBT reconciliation, and missing provider leaves delivery pending', async () => {
    // M6: resolved address with missing provider leaves delivery pending (accepted), never delivered
    const m6Db = openMessagingDb(':memory:')
    try {
      const m6Service = createMessagingService({
        repository: new MessagingRepository(m6Db, () => 1_000),
        clock: () => 1_000,
        resolveAddress: id => ({ providerId: 'missing-provider', accountId: id }),
      })
      const sentMissing = await m6Service.command('send', OWNER_SENDER, {
        requestId: 'm6-missing-ep',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'wait for provider' }],
        delivery: 'wake',
      })
      expect(await m6Service.worker.processOnce()).toMatchObject({ kind: 'deferred', reason: 'endpoint-provider-missing' })
      expect((await m6Service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sentMissing.deliveryId }))?.state).toBe('accepted')
    } finally {
      m6Db.close()
    }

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
    let throwOnce = true
    let reconciled = 0
    service.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, msg) {
        received.push(msg)
        if (throwOnce) {
          throwOnce = false
          throw new SimulatedTransportDropError('first-attempt-lost-receipt')
        }
        return { kind: 'delivered', externalReceiptId: 'live-1' }
      },
      async reconcile(deliveryId) {
        reconciled++
        return { kind: 'delivered', externalReceiptId: `live-rec-${deliveryId}` }
      },
      subscribe: () => () => {},
    })

    try {
      const sent = await service.command('send', OWNER_SENDER, {
        requestId: 'live-wake-1',
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'wake and reconcile through plugin' }],
        delivery: 'wake',
      })
      for (let i = 0; i < 30; i++) {
        const st = await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sent.deliveryId })
        if (st?.state === 'delivered') break
        await new Promise(r => setTimeout(r, 10))
      }
      expect(received).toHaveLength(1)
      expect(received[0]?.wake).toBe(true)
      expect(reconciled).toBe(1)
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sent.deliveryId }))?.state).toBe('delivered')
    } finally {
      for (const dispose of disposers) await dispose()
    }
  })
})
