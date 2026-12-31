/**
 * Public v1 contract tests for `@conductable/messaging` (MSG-01, MSG-02).
 *
 * Verifies standalone operation, strict request validation, 0600 DB permissions,
 * lost-receipt IN_DOUBT parking without blind resend, first-enqueue-anchored batch
 * release, and live endpoint delivery wired through plugin `apply()`.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

      // m5: same requestId + different explicit correlationId -> CONFLICT (not deduplicated)
      await service.command('send', OWNER_SENDER, {
        requestId: 'msg-corr',
        to: 'owner',
        scopeId: 'personal',
        correlationId: 'c1',
        kind: 'direct',
        content: [{ kind: 'json', value: { a: 1, nested: { x: 1, y: [2, 1] } } }],
        delivery: 'inbox',
      })
      await expect(
        service.command('send', OWNER_SENDER, {
          requestId: 'msg-corr',
          to: 'owner',
          scopeId: 'personal',
          correlationId: 'c2',
          kind: 'direct',
          content: [{ kind: 'json', value: { a: 1, nested: { x: 1, y: [2, 1] } } }],
          delivery: 'inbox',
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })

      // m5: reordered nested JSON object keys deduplicate; reordered arrays conflict
      const canonDup = await service.command('send', OWNER_SENDER, {
        requestId: 'msg-corr',
        to: 'owner',
        scopeId: 'personal',
        correlationId: 'c1',
        kind: 'direct',
        content: [{ kind: 'json', value: { nested: { y: [2, 1], x: 1 }, a: 1 } }],
        delivery: 'inbox',
      })
      expect(canonDup.deduplicated).toBe(true)
      await expect(
        service.command('send', OWNER_SENDER, {
          requestId: 'msg-corr',
          to: 'owner',
          scopeId: 'personal',
          correlationId: 'c1',
          kind: 'direct',
          content: [{ kind: 'json', value: { nested: { y: [1, 2], x: 1 }, a: 1 } }],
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

      // Drain all due deliveries (msg-1 and msg-corr) so tie-breaking on random outbox IDs is deterministic
      const drainedIds: string[] = []
      for (let step = await service.worker.processOnce(); step.kind !== 'idle'; step = await service.worker.processOnce()) {
        expect(step.kind).toBe('delivered')
        if (step.kind === 'delivered') drainedIds.push(step.deliveryId)
      }
      expect(drainedIds).toContain(sent.deliveryId)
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
      supportsAtomicBatch: true,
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

  it('M6 (default resolver): preserves configured transport address before registration, then delivers once registered', async () => {
    let now = 1_000
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    try {
      const orgRepo = new OrganizationRepository(orgDb, () => now)
      orgRepo.ensureDefaultPersonalOrg()
      const org = createOrganizationService({ repository: orgRepo, clock: () => now })
      await org.command('commit', {
        requestId: 'm6-def-setup',
        caller: OWNER_SENDER,
        changes: [{ kind: 'createParticipant', id: 'p_wait', participantKind: 'agent', name: 'Waiter' }],
      })
      await org.command('bindEndpoint', {
        requestId: 'm6-def-bind',
        caller: OWNER_SENDER,
        participantId: 'p_wait',
        endpointRef: 'missing:abc',
      })

      // Use default resolver (no custom resolveAddress override)
      const msg = createMessagingService({
        repository: new MessagingRepository(msgDb, () => now),
        getOrganization: () => org,
        clock: () => now,
        retryDelayMs: 500,
      })
      const sent = await msg.command('send', OWNER_SENDER, {
        requestId: 'm6-def-send',
        to: 'p_wait',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'hold until provider mounts' }],
        delivery: 'wake',
      })
      expect(await msg.worker.processOnce()).toMatchObject({ kind: 'deferred', reason: 'endpoint-provider-missing' })
      expect((await msg.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sent.deliveryId }))?.state).toBe('accepted')

      const delivered: OutboundMessageV1[] = []
      msg.register('endpoint', {
        id: 'missing',
        async deliver(_addr, outbound) {
          delivered.push(outbound)
          return { kind: 'delivered', externalReceiptId: 'late-reg-1' }
        },
        subscribe: () => () => {},
      })
      now += 600
      expect(await msg.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })
      expect(delivered).toHaveLength(1)
      expect((await msg.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: sent.deliveryId }))?.state).toBe('delivered')
    } finally {
      msgDb.close()
      orgDb.close()
    }
  })

  it('M5 (batch atomicity, partial success, separate non-atomic sends, bounded/isolated reconcile)', async () => {
    let now = 1_000
    const db = openMessagingDb(':memory:')
    let crashMidBatch = false
    try {
      const repo = new MessagingRepository(db, () => now)
      const calls: OutboundMessageV1[] = []
      let partialMode = false
      const service = createMessagingService({
        repository: repo,
        clock: () => now,
        reconcileTimeoutMs: 25,
        resolveAddress: id => ({ providerId: id === 'agent-nonbatch' ? 'single-ep' : 'batch-ep', accountId: id }),
        onBeforeBatchPeerSettle: () => {
          if (crashMidBatch) throw new Error('simulated-crash-between-batch-members')
        },
      })

      service.register('endpoint', {
        id: 'batch-ep',
        supportsAtomicBatch: true,
        async deliver(_addr, outbound): Promise<DeliveryReceiptV1> {
          calls.push(outbound)
          if (partialMode && outbound.batchDeliveryIds?.[0]) {
            return {
              kind: 'delivered',
              externalReceiptId: 'p-ok',
              memberReceipts: {
                [outbound.deliveryId]: { kind: 'delivered', externalReceiptId: 'p-ok' },
                [outbound.batchDeliveryIds[0]]: { kind: 'failed', retryable: false, errorCode: 'PEER_REJECTED' },
              },
            }
          }
          return { kind: 'delivered', externalReceiptId: 'batch-ok' }
        },
        async reconcile(deliveryId): Promise<DeliveryReceiptV1> {
          return { kind: 'delivered', externalReceiptId: `rec-${deliveryId}` }
        },
        subscribe: () => () => {},
      })

      // 1. Interruption between member writes rolls back atomically; both stay IN_DOUBT and reconcile together
      const c1 = await service.command('send', OWNER_SENDER, {
        requestId: 'crash-b1', to: 'agent-crash', scopeId: 'personal', kind: 'direct',
        content: [{ kind: 'text', text: 'b1' }], delivery: 'batch',
      })
      const c2 = await service.command('send', OWNER_SENDER, {
        requestId: 'crash-b2', to: 'agent-crash', scopeId: 'personal', kind: 'direct',
        content: [{ kind: 'text', text: 'b2' }], delivery: 'batch',
      })
      now += 2_500
      crashMidBatch = true
      await expect(service.worker.processOnce()).rejects.toThrow('simulated-crash-between-batch-members')
      crashMidBatch = false
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: c1.deliveryId }))?.state).toBe('IN_DOUBT')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: c2.deliveryId }))?.state).toBe('IN_DOUBT')
      expect(await service.worker.reconcileInDoubt()).toBe(1)
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: c1.deliveryId }))?.state).toBe('delivered')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: c2.deliveryId }))?.state).toBe('delivered')

      // 2. Partial success via memberReceipts settles primary=delivered and peer=dead_letter atomically
      partialMode = true
      now += 10_000
      const p1 = await service.command('send', OWNER_SENDER, {
        requestId: 'part-b1', to: 'agent-part', scopeId: 'personal', kind: 'direct',
        content: [{ kind: 'text', text: 'p1' }], delivery: 'batch', priority: 1,
      })
      const p2 = await service.command('send', OWNER_SENDER, {
        requestId: 'part-b2', to: 'agent-part', scopeId: 'personal', kind: 'direct',
        content: [{ kind: 'text', text: 'p2' }], delivery: 'batch', priority: 0,
      })
      now += 2_500
      expect((await service.worker.processOnce()).kind).toBe('delivered')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: p1.deliveryId }))?.state).toBe('delivered')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: p2.deliveryId }))?.state).toBe('dead_letter')
      partialMode = false

      // 2b. Lost-receipt partial reconciliation: batch goes IN_DOUBT after transport drop;
      //     reconcile returns memberReceipts (primary=delivered, peerFail=dead_letter, peerUncertain=in_doubt);
      //     peerFail becomes dead_letter, peerUncertain is detached and independently reconciled on next pass.
      const recPartDb = openMessagingDb(':memory:')
      try {
        const recPartRepo = new MessagingRepository(recPartDb, () => now)
        const recPartService = createMessagingService({
          repository: recPartRepo,
          clock: () => now,
          resolveAddress: id => ({ providerId: 'rec-part-ep', accountId: id }),
        })
        let recPrimaryId = ''
        let recFailPeerId = ''
        let recUncertainPeerId = ''
        let secondPass = false
        recPartService.register('endpoint', {
          id: 'rec-part-ep',
          supportsAtomicBatch: true,
          async deliver() {
            throw new SimulatedTransportDropError('lost-batch-receipt')
          },
          async reconcile(deliveryId): Promise<DeliveryReceiptV1> {
            if (deliveryId === recPrimaryId) {
              return {
                kind: 'delivered',
                externalReceiptId: 'rec-p-ok',
                memberReceipts: {
                  [recPrimaryId]: { kind: 'delivered', externalReceiptId: 'rec-p-ok' },
                  [recFailPeerId]: { kind: 'failed', retryable: false, errorCode: 'REC_PEER_FAILED' },
                  [recUncertainPeerId]: { kind: 'in_doubt', reason: 'still-checking-peer' },
                },
              }
            }
            if (deliveryId === recUncertainPeerId && secondPass) {
              return { kind: 'delivered', externalReceiptId: 'rec-uncertain-ok' }
            }
            return { kind: 'in_doubt', reason: 'unexpected' }
          },
          subscribe: () => () => {},
        })
        const rp1 = await recPartService.command('send', OWNER_SENDER, {
          requestId: 'rec-p1', to: 'agent-rec-part', scopeId: 'personal', kind: 'direct',
          content: [{ kind: 'text', text: 'rp1' }], delivery: 'batch', priority: 2,
        })
        const rp2 = await recPartService.command('send', OWNER_SENDER, {
          requestId: 'rec-p2', to: 'agent-rec-part', scopeId: 'personal', kind: 'direct',
          content: [{ kind: 'text', text: 'rp2' }], delivery: 'batch', priority: 1,
        })
        const rp3 = await recPartService.command('send', OWNER_SENDER, {
          requestId: 'rec-p3', to: 'agent-rec-part', scopeId: 'personal', kind: 'direct',
          content: [{ kind: 'text', text: 'rp3' }], delivery: 'batch', priority: 0,
        })
        recPrimaryId = rp1.deliveryId
        recFailPeerId = rp2.deliveryId
        recUncertainPeerId = rp3.deliveryId
        now += 2_500
        expect((await recPartService.worker.processOnce()).kind).toBe('in_doubt')

        expect(await recPartService.worker.reconcileInDoubt()).toBe(1)
        expect((await recPartService.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: rp1.deliveryId }))?.state).toBe('delivered')
        expect((await recPartService.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: rp2.deliveryId }))?.state).toBe('dead_letter')
        expect((await recPartService.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: rp3.deliveryId }))?.state).toBe('IN_DOUBT')

        // Uncertain peer was detached from batch_parent_id and is now independently reconcilable
        secondPass = true
        expect(await recPartService.worker.reconcileInDoubt()).toBe(1)
        expect((await recPartService.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: rp3.deliveryId }))?.state).toBe('delivered')
      } finally {
        recPartDb.close()
      }

      // 3. Non-atomic transport (supportsAtomicBatch omitted) sends batch members separately
      const separateCalls: OutboundMessageV1[] = []
      service.register('endpoint', {
        id: 'single-ep',
        async deliver(_addr, outbound) {
          separateCalls.push(outbound)
          return { kind: 'delivered', externalReceiptId: `sep-${separateCalls.length}` }
        },
        subscribe: () => () => {},
      })
      now += 10_000
      const s1 = await service.command('send', OWNER_SENDER, {
        requestId: 'sep-b1', to: 'agent-nonbatch', scopeId: 'personal', kind: 'direct',
        content: [{ kind: 'text', text: 's1' }], delivery: 'batch',
      })
      const s2 = await service.command('send', OWNER_SENDER, {
        requestId: 'sep-b2', to: 'agent-nonbatch', scopeId: 'personal', kind: 'direct',
        content: [{ kind: 'text', text: 's2' }], delivery: 'batch',
      })
      now += 2_500
      expect((await service.worker.processOnce()).kind).toBe('delivered')
      expect(separateCalls).toHaveLength(2)
      expect(separateCalls[0]?.batchMessages).toBeUndefined()
      expect(separateCalls[1]?.batchMessages).toBeUndefined()
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: s1.deliveryId }))?.state).toBe('delivered')
      expect((await service.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: s2.deliveryId }))?.state).toBe('delivered')

      // 4. Bounded reconcile timeout + per-item failure isolation
      const isoDb = openMessagingDb(':memory:')
      try {
        const isoRepo = new MessagingRepository(isoDb, () => now)
        const isoService = createMessagingService({
          repository: isoRepo,
          clock: () => now,
          reconcileTimeoutMs: 20,
          resolveAddress: id => ({ providerId: 'flaky-rec', accountId: id }),
        })
        const ids: string[] = []
        isoService.register('endpoint', {
          id: 'flaky-rec',
          async deliver() {
            throw new SimulatedTransportDropError('drop')
          },
          async reconcile(deliveryId) {
            if (deliveryId === ids[0]) throw new Error('reconcile-boom')
            if (deliveryId === ids[1]) return new Promise<DeliveryReceiptV1>(() => {})
            return { kind: 'delivered', externalReceiptId: 'rec-third' }
          },
          subscribe: () => () => {},
        })
        for (let i = 0; i < 3; i++) {
          const r = await isoService.command('send', OWNER_SENDER, {
            requestId: `iso-${i}`, to: `agent-iso-${i}`, scopeId: 'personal', kind: 'direct',
            content: [{ kind: 'text', text: `iso-${i}` }], delivery: 'inbox',
          })
          ids.push(r.deliveryId)
          expect((await isoService.worker.processOnce()).kind).toBe('in_doubt')
        }
        expect(await isoService.worker.reconcileInDoubt()).toBe(1)
        const [id0, id1, id2] = ids
        if (!id0 || !id1 || !id2) throw new Error('expected 3 delivery ids')
        expect((await isoService.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: id0 }))?.state).toBe('IN_DOUBT')
        expect((await isoService.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: id1 }))?.state).toBe('IN_DOUBT')
        expect((await isoService.query('deliveryStatus', { reader: OWNER_SENDER, deliveryId: id2 }))?.state).toBe('delivered')
      } finally {
        isoDb.close()
      }
    } finally {
      db.close()
    }
  })

  it('M7 (host triggeringDeliveryId): alternating fresh sends hit maxHops and reply to older message cannot lower hopCount', async () => {
    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => 1_000)
      const service = createMessagingService({ repository: repo, clock: () => 1_000 })

      // Root send (independent initiation, no triggeringDeliveryId) -> hop 0
      const root = await service.command('send', OWNER_SENDER, {
        requestId: 'm7-0', to: 'owner', scopeId: 'personal', kind: 'direct',
        content: [{ kind: 'text', text: 'root' }], delivery: 'inbox',
      })
      await service.worker.processOnce()

      // Alternating fresh sends without causationId, carrying host triggeringDeliveryId -> hops 1, 2, 3, 4
      let prevDeliveryId = root.deliveryId
      for (let hop = 1; hop <= 3; hop++) {
        const next = await service.command(
          'send',
          { ...OWNER_SENDER, triggeringDeliveryId: prevDeliveryId },
          {
            requestId: `m7-fresh-${hop}`,
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: `fresh-${hop}` }],
            delivery: 'inbox',
          },
        )
        expect(repo.getMessage(next.messageId)?.hopCount).toBe(hop)
        prevDeliveryId = next.deliveryId
        await service.worker.processOnce()
      }

      // Hop 4 fresh send is suppressed as dead_letter
      const atLimit = await service.command(
        'send',
        { ...OWNER_SENDER, triggeringDeliveryId: prevDeliveryId },
        {
          requestId: 'm7-fresh-4',
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'fresh-4' }],
          delivery: 'wake',
        },
      )
      expect(repo.getMessage(atLimit.messageId)?.hopCount).toBe(4)
      expect((await service.worker.processOnce()).kind).toBe('dead_letter')

      // Replying to the hop-0 root during a hop-3 turn cannot lower hopCount below 4
      const replyOld = await service.command(
        'reply',
        { ...OWNER_SENDER, triggeringDeliveryId: prevDeliveryId },
        {
          requestId: 'm7-reply-old',
          replyTo: root.messageId,
          content: [{ kind: 'text', text: 'reply to old root' }],
        },
      )
      expect(repo.getMessage(replyOld.messageId)?.hopCount).toBe(4)
    } finally {
      db.close()
    }
  })

  it('m4 & migration: maps BEGIN IMMEDIATE lock + public read errors, and migrates pre-PR user_version=1 DB with verified backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-mig-'))
    const filePath = join(dir, 'legacy-msg.sqlite')
    try {
      // Seed a legacy user_version=1 DB missing payload_hash and batch_parent_id
      const legacy = new DatabaseSync(filePath)
      try {
        legacy.exec(`
          CREATE TABLE messages (
            id TEXT PRIMARY KEY, from_id TEXT NOT NULL, from_binding_epoch INTEGER NOT NULL,
            to_id TEXT NOT NULL, scope_id TEXT NOT NULL, task_id TEXT, reply_to TEXT,
            correlation_id TEXT NOT NULL, causation_id TEXT, kind TEXT NOT NULL,
            content_json TEXT NOT NULL, delivery_mode TEXT NOT NULL, priority INTEGER NOT NULL,
            hop_count INTEGER NOT NULL, created_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE deliveries (
            id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id),
            recipient_id TEXT NOT NULL, endpoint_ref TEXT, state TEXT NOT NULL,
            attempts INTEGER NOT NULL, next_attempt_at INTEGER, claimed_until INTEGER,
            external_receipt_id TEXT, last_error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE outbox (
            id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL REFERENCES deliveries(id),
            status TEXT NOT NULL, priority INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL,
            claimed_until INTEGER, created_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE delivery_endpoints_sent (
            delivery_id TEXT NOT NULL REFERENCES deliveries(id), endpoint_key TEXT NOT NULL,
            sent_at INTEGER NOT NULL, PRIMARY KEY (delivery_id, endpoint_key)
          ) STRICT;
          CREATE TABLE wakeup_events (
            id TEXT PRIMARY KEY, participant_id TEXT NOT NULL, woken_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE idempotency_keys (
            caller_id TEXT NOT NULL, operation TEXT NOT NULL, request_id TEXT NOT NULL,
            receipt_json TEXT NOT NULL, created_at INTEGER NOT NULL,
            PRIMARY KEY (caller_id, operation, request_id)
          ) STRICT;
          PRAGMA user_version = 1;
        `)
      } finally {
        legacy.close()
      }

      // Reopen via openMessagingDb -> backs up and migrates to user_version=2
      const migrated = openMessagingDb(filePath)
      try {
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
        const backups = readdirSync(dir).filter(f => f.startsWith('legacy-msg.sqlite.v1-') && f.endsWith('.bak'))
        expect(backups.length).toBe(1)

        const service = createMessagingService({ repository: new MessagingRepository(migrated, () => 1_000), clock: () => 1_000 })
        const sent = await service.command('send', OWNER_SENDER, {
          requestId: 'after-mig', to: 'owner', scopeId: 'personal', kind: 'direct',
          content: [{ kind: 'text', text: 'works after migration' }], delivery: 'inbox',
        })
        expect(sent.state).toBe('accepted')

        // m4: BEGIN IMMEDIATE write-lock failure maps to MessagingError UNAVAILABLE
        migrated.exec('PRAGMA busy_timeout = 10')
        const locker = new DatabaseSync(filePath)
        try {
          locker.exec('BEGIN IMMEDIATE')
          locker.exec("INSERT INTO wakeup_events (id, participant_id, woken_at) VALUES ('lock_1', 'owner', 1)")
          await expect(
            service.command('send', OWNER_SENDER, {
              requestId: 'locked-send', to: 'owner', scopeId: 'personal', kind: 'direct',
              content: [{ kind: 'text', text: 'blocked' }], delivery: 'inbox',
            }),
          ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
          locker.exec('ROLLBACK')
        } finally {
          locker.close()
        }

        // m4: public read SQLite error maps to MessagingError UNAVAILABLE (not raw ERR_SQLITE_ERROR)
        migrated.exec('PRAGMA foreign_keys = OFF; DROP TABLE deliveries;')
        await expect(service.query('inbox', { reader: OWNER_SENDER, participantId: 'owner' })).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
