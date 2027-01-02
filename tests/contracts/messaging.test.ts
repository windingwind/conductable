/**
 * Public v1 contract tests for `@conductable/messaging` (MSG-01, MSG-02, M5–M7, M18, m4, m5).
 *
 * Exercises the ADR-0007 bound client (`AccessServiceV1.authenticate`), `EndpointTransportV1`
 * per-member batch settlement, turn-scoped hop context (`nextHop`), cursor-resumable inbox
 * subscriptions, SQLite error mapping, and `user_version=1 -> 3` migration with verified backup.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, isIsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import {
  MESSAGING_SERVICE_KEY,
  type DeliveryReceiptV1,
  type EndpointAddressV1,
  type EndpointTransportV1,
  type InboxEventV1,
  type MemberReceiptV1,
  type MessagingRegistryV1,
  type OutboundDeliveryV1,
  type SendRequestV1,
} from '../../packages/api-v1/src/messaging/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  SESSION_SERVICE_KEY,
  asProviderInstanceId,
  type RecoveryGateObserverV1,
  type SessionRegistryV1,
} from '../../packages/api-v1/src/session/index.js'
import { describe, expect, it } from 'vitest'
import { writeProbeEvidence } from '../probes/support/index.js'
import {
  MessagingRepository,
  apply as applyMessagingPlugin,
  createMessagingRuntime,
  openMessagingDb,
  type RecordedInboxEvent,
} from '../../packages/messaging/src/index.js'
import {
  OrganizationRepository,
  apply as applyOrganizationPlugin,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { apply as applySessionPlugin, type AccessServiceHandle } from '../../packages/session/src/index.js'
import { createTestAccessService, unwrapOk } from './access-fixture.js'

class SimulatedTransportDropError extends Error {
  readonly code = 'TRANSPORT_DROP' as const

  constructor(reason: string) {
    super(reason)
    this.name = 'SimulatedTransportDropError'
  }
}

const OWNER_CRED = { kind: 'localOwner' as const, secret: 'test-local-owner-secret' }
const SQLITE_VERSION = process.versions['sqlite'] ?? 'unknown'

async function withMessagingEvidence(
  spec: { readonly testId: string; readonly expected: string; readonly notes: string },
  run: () => Promise<Record<string, unknown>>,
): Promise<void> {
  let actual: Record<string, unknown> = {}
  let passed = false
  try {
    actual = await run()
    passed = true
  } finally {
    writeProbeEvidence({
      requirement: 'R03',
      testId: spec.testId,
      status: passed ? 'PASS' : 'FAIL',
      mode: 'deterministic',
      command: 'corepack pnpm@11.28.5 test:contract',
      versions: { node: process.version, sqlite: SQLITE_VERSION },
      expected: spec.expected,
      actual: passed ? actual : { failed: true },
      notes: spec.notes,
    })
  }
}

function setupStandaloneMessaging(options?: {
  clock?: () => number
  maxAttempts?: number
  retryDelayMs?: number
  reconcileTimeoutMs?: number
  resolveAddress?: (id: string) => EndpointAddressV1 | undefined | Promise<EndpointAddressV1 | undefined>
  onBeforeBatchPeerSettle?: () => void
  onWakeupError?: (deliveryId: string, error: { readonly code: string; readonly message: string; readonly detail?: Record<string, unknown> }) => void
}) {
  const db = openMessagingDb(':memory:')
  let notifyEvents: ((events: readonly RecordedInboxEvent[]) => void) | undefined
  const repo = new MessagingRepository(db, options?.clock ?? (() => 1_000), events => notifyEvents?.(events))
  const runtime = createMessagingRuntime({
    repository: repo,
    ...(options?.clock ? { clock: options.clock } : {}),
    ...(options?.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options?.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options?.reconcileTimeoutMs !== undefined ? { reconcileTimeoutMs: options.reconcileTimeoutMs } : {}),
    ...(options?.resolveAddress ? { resolveAddress: options.resolveAddress } : {}),
    ...(options?.onBeforeBatchPeerSettle ? { onBeforeBatchPeerSettle: options.onBeforeBatchPeerSettle } : {}),
    ...(options?.onWakeupError ? { onWakeupError: options.onWakeupError } : {}),
  })
  notifyEvents = runtime.notifyInboxEvents
  const access = createTestAccessService()
  access.register('view', runtime.viewProvider)
  return { db, repo, runtime, access }
}

async function verifyMsg02WakeupControls(): Promise<{
  readonly cooldownVerified: true
  readonly hopLimitVerified: true
  readonly budgetVerified: true
}> {
  let now = 100_000
  const wakeupErrors: Array<{ deliveryId: string; error: { code: string; message: string; detail?: Record<string, unknown> } }> = []
  const deliveredLog: Array<{ deliveryIds: string[]; wake: boolean }> = []
  const { db, access, runtime } = setupStandaloneMessaging({
    clock: () => now,
    resolveAddress: async p => ({ providerId: 'fake-ep', accountId: p }),
    onWakeupError: (deliveryId, error) => {
      wakeupErrors.push({ deliveryId, error })
    },
  })
  const disposeEp = runtime.registry.register('endpoint', {
    id: 'fake-ep',
    async deliver(_addr, outbound) {
      deliveredLog.push({
        deliveryIds: outbound.members.map(m => m.deliveryId),
        wake: outbound.wake,
      })
      return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
    },
  })
  const disposePolicy = runtime.registry.register('wakeupPolicy', {
    id: 'msg02-strict',
    maxHops: 2,
    cooldownMs: 3_000,
    batchWindowMs: 1_000,
    perParticipantBudget: 2,
    budgetWindowMs: 60_000,
    queueWhenRunning: true,
  })

  try {
    const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

    // 1. Wake 1 succeeds at t = 100_000
    const w1 = unwrapOk(
      await owner.command('send', {
        requestId: asRequestId('msg02-w1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'wake-1' }],
        delivery: 'wake',
      }),
    )
    const o1 = await runtime.worker.processOnce()
    expect(o1).toEqual({ kind: 'delivered', deliveryId: w1.deliveryId, wake: true })
    expect(unwrapOk(await owner.query('delivery', { deliveryId: w1.deliveryId })).lastError).toBeUndefined()

    // 2. Wake 2 sent within cooldown (t = 101_000 < 103_000): defers without dropping, then wakes after cooldown
    now = 101_000
    const w2 = unwrapOk(
      await owner.command('send', {
        requestId: asRequestId('msg02-w2'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'wake-2-cooldown' }],
        delivery: 'wake',
      }),
    )
    const o2Deferred = await runtime.worker.processOnce()
    expect(o2Deferred).toEqual({ kind: 'deferred', deliveryId: w2.deliveryId, reason: 'cooldown-active' })
    expect(unwrapOk(await owner.query('delivery', { deliveryId: w2.deliveryId })).state).toBe('accepted')

    now = 103_000
    const o2Delivered = await runtime.worker.processOnce()
    expect(o2Delivered).toEqual({ kind: 'delivered', deliveryId: w2.deliveryId, wake: true })
    expect(deliveredLog.map(d => d.wake)).toEqual([true, true])

    // 3. Wake 3 after cooldown (t = 110_000) hits perParticipantBudget=2:
    //    wakes stop (wake=false), no silent drop, structured ConductableErrorV1 surfaces on
    //    ProcessOutcome.error, delivery.lastError, inbox query, and onWakeupError.
    now = 110_000
    const w3 = unwrapOk(
      await owner.command('send', {
        requestId: asRequestId('msg02-w3-over-budget'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'wake-3-over-budget' }],
        delivery: 'wake',
      }),
    )
    const o3 = await runtime.worker.processOnce()
    const expectedBudgetError = {
      code: 'UNAVAILABLE',
      message: 'wakeup budget exhausted',
      detail: {
        reason: 'wakeup-budget-exhausted',
        participantId: 'owner',
        scopeId: 'personal',
        budget: 2,
        recentWakeCount: 2,
        budgetWindowMs: 60_000,
        retryAfterMs: 50_000, // earliest wake in window (100_000) + 60_000 - 110_000
      },
    }
    expect(o3).toEqual({
      kind: 'delivered',
      deliveryId: w3.deliveryId,
      wake: false,
      error: expectedBudgetError,
    })
    expect(deliveredLog.at(-1)?.wake).toBe(false)

    const d3 = unwrapOk(await owner.query('delivery', { deliveryId: w3.deliveryId }))
    expect(d3.state).toBe('delivered')
    expect(d3.lastError).toEqual(expectedBudgetError)

    const inbox = unwrapOk(await owner.query('inbox', { limit: 10 }))
    const inboxItem = inbox.items.find(item => item.delivery.id === w3.deliveryId)
    expect(inboxItem?.delivery.lastError).toEqual(expectedBudgetError)
    expect(wakeupErrors).toContainEqual({ deliveryId: w3.deliveryId, error: expectedBudgetError })

    // 4. At exact now + retryAfterMs (110_000 + 50_000 = 160_000), wakes resume cleanly without error
    now = 160_000
    const w4 = unwrapOk(
      await owner.command('send', {
        requestId: asRequestId('msg02-w4-recovered'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'wake-4-recovered' }],
        delivery: 'wake',
      }),
    )
    const o4 = await runtime.worker.processOnce()
    expect(o4).toEqual({ kind: 'delivered', deliveryId: w4.deliveryId, wake: true })
    expect(unwrapOk(await owner.query('delivery', { deliveryId: w4.deliveryId })).lastError).toBeUndefined()

    // 5. Hop limit (maxHops = 2) dead-letters with structured ConductableErrorV1 reason
    now = 170_000
    const hop1 = unwrapOk(
      await owner.command('send', {
        requestId: asRequestId('msg02-hop-1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'hop-1' }],
        delivery: 'inbox',
      }),
    )
    expect((await runtime.worker.processOnce()).kind).toBe('delivered')
    runtime.setTurnTrigger('owner', { deliveryId: hop1.deliveryId, hopCount: 0 })
    const hop2 = unwrapOk(
      await owner.command('reply', {
        requestId: asRequestId('msg02-hop-2'),
        replyTo: hop1.messageId,
        content: [{ kind: 'text', text: 'hop-2' }],
      }),
    )
    expect((await runtime.worker.processOnce()).kind).toBe('delivered')
    runtime.setTurnTrigger('owner', { deliveryId: hop2.deliveryId, hopCount: 1 })
    const hop3 = unwrapOk(
      await owner.command('reply', {
        requestId: asRequestId('msg02-hop-3'),
        replyTo: hop2.messageId,
        content: [{ kind: 'text', text: 'hop-3-over-limit' }],
      }),
    )
    runtime.clearTurnTrigger('owner')
    const oHop3 = await runtime.worker.processOnce()
    const expectedHopError = {
      code: 'FORBIDDEN',
      message: 'hop-limit-exceeded:2>=2',
      detail: {
        reason: 'hop-limit-exceeded',
        participantId: 'owner',
        scopeId: 'personal',
        hopCount: 2,
        maxHops: 2,
      },
    }
    expect(oHop3).toEqual({
      kind: 'dead_letter',
      deliveryId: hop3.deliveryId,
      errorCode: 'hop-limit-exceeded:2>=2',
      error: expectedHopError,
    })
    const dHop3 = unwrapOk(await owner.query('delivery', { deliveryId: hop3.deliveryId }))
    expect(dHop3.state).toBe('dead_letter')
    expect(dHop3.lastError).toEqual(expectedHopError)
    expect(wakeupErrors).toContainEqual({ deliveryId: hop3.deliveryId, error: expectedHopError })

    return { cooldownVerified: true, hopLimitVerified: true, budgetVerified: true }
  } finally {
    disposePolicy()
    disposeEp()
    db.close()
  }
}

describe('MSG-01..02: @conductable/messaging public v1 contract', () => {
  it('MSG-01: validates strict inputs, creates 0600 DB files, canonicalizes JSON idempotency, enforces explicit ack, and streams inbox subscriptions', async () => {
    await withMessagingEvidence(
      {
        testId: 'MSG-01',
        expected: 'strict input validation, 0600 DBs, canonical JSON idempotency, explicit ack processed transition, cursor-paged inbox and replay subscriptions',
        notes: 'Deterministic contract suite for @conductable/messaging (MSG-01).',
      },
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-mode-'))
    const filePath = join(dir, 'msg.sqlite')
    const fileDb = openMessagingDb(filePath)
    try {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    } finally {
      fileDb.close()
      rmSync(dir, { recursive: true, force: true })
    }

    const { db, access, runtime } = setupStandaloneMessaging()
    try {
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
      const liveEvents: InboxEventV1[] = []
      const unsub = owner.subscribe({}, ev => liveEvents.push(ev))

      // Unknown kind and non-JSON bigint content rejected with INVALID ResultV1
      const badKind = await owner.command('send', {
        requestId: asRequestId('bad-kind'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'bogus',
        content: [{ kind: 'text', text: 'x' }],
        delivery: 'inbox',
      } as unknown as SendRequestV1)
      expect(badKind.ok).toBe(false)
      if (!badKind.ok) expect(badKind.error.code).toBe('INVALID')

      const badBigint = await owner.command('send', {
        requestId: asRequestId('bad-bigint'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'json', value: { n: 1n } }],
        delivery: 'inbox',
      })
      expect(badBigint.ok).toBe(false)
      if (!badBigint.ok) expect(badBigint.error.code).toBe('INVALID')

      const sent = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('msg-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'ping' }],
          delivery: 'inbox',
        }),
      )
      expect(sent.state).toBe('accepted')

      const dup = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('msg-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'ping' }],
          delivery: 'inbox',
        }),
      )
      expect(dup.replayed).toBe(true)

      // m5: same requestId + different payload -> CONFLICT
      const diffPayload = await owner.command('send', {
        requestId: asRequestId('msg-1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'different payload' }],
        delivery: 'inbox',
      })
      expect(diffPayload.ok).toBe(false)
      if (!diffPayload.ok) expect(diffPayload.error.code).toBe('CONFLICT')

      // m5: explicit correlationId + RFC 8785 canonical nested JSON
      unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('msg-corr'),
          to: 'owner',
          scopeId: 'personal',
          correlationId: 'c1',
          kind: 'direct',
          content: [{ kind: 'json', value: { a: 1, nested: { x: 1, y: [2, 1] } } }],
          delivery: 'inbox',
        }),
      )
      const diffCorr = await owner.command('send', {
        requestId: asRequestId('msg-corr'),
        to: 'owner',
        scopeId: 'personal',
        correlationId: 'c2',
        kind: 'direct',
        content: [{ kind: 'json', value: { a: 1, nested: { x: 1, y: [2, 1] } } }],
        delivery: 'inbox',
      })
      expect(diffCorr.ok).toBe(false)
      if (!diffCorr.ok) expect(diffCorr.error.code).toBe('CONFLICT')

      const canonDup = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('msg-corr'),
          to: 'owner',
          scopeId: 'personal',
          correlationId: 'c1',
          kind: 'direct',
          content: [{ kind: 'json', value: { nested: { y: [2, 1], x: 1 }, a: 1 } }],
          delivery: 'inbox',
        }),
      )
      expect(canonDup.replayed).toBe(true)

      const reorderedArr = await owner.command('send', {
        requestId: asRequestId('msg-corr'),
        to: 'owner',
        scopeId: 'personal',
        correlationId: 'c1',
        kind: 'direct',
        content: [{ kind: 'json', value: { nested: { y: [1, 2], x: 1 }, a: 1 } }],
        delivery: 'inbox',
      })
      expect(reorderedArr.ok).toBe(false)
      if (!reorderedArr.ok) expect(reorderedArr.error.code).toBe('CONFLICT')

      // M7: payload-supplied hopCount rejected with INVALID
      const badHop = await owner.command('send', {
        requestId: asRequestId('bad-hop'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'forged hop' }],
        delivery: 'inbox',
        hopCount: 0,
      } as unknown as SendRequestV1)
      expect(badHop.ok).toBe(false)
      if (!badHop.ok) expect(badHop.error.code).toBe('INVALID')

      // Drain all due deliveries deterministically
      for (let step = await runtime.worker.processOnce(); step.kind !== 'idle'; step = await runtime.worker.processOnce()) {
        expect(step.kind).toBe('delivered')
      }
      const status = unwrapOk(await owner.query('delivery', { deliveryId: sent.deliveryId }))
      expect(status.state).toBe('delivered')
      expect(isIsoTimestamp(status.createdAt)).toBe(true)

      const acked = unwrapOk(await owner.command('ack', { requestId: asRequestId('ack-1'), deliveryId: sent.deliveryId }))
      expect(acked.state).toBe('processed')

      // Live subscription received delivered + processed stateChanged events; cursor replay works
      await new Promise(r => setImmediate(r))
      expect(liveEvents.some(e => e.kind === 'delivered' && e.entry.delivery.id === sent.deliveryId)).toBe(true)
      expect(liveEvents.some(e => e.kind === 'stateChanged' && e.deliveryId === sent.deliveryId && e.state === 'processed')).toBe(true)
      const firstCursor = liveEvents[0]?.cursor
      if (!firstCursor) throw new Error('expected firstCursor from live inbox events')
      const replayedEvents: InboxEventV1[] = []
      const unsubReplay = owner.subscribe({ after: firstCursor }, ev => replayedEvents.push(ev))
      await new Promise(r => setImmediate(r))
      expect(replayedEvents.length).toBe(liveEvents.length - 1)
      unsubReplay()
      unsub()

      // Cursor-paged inbox query
      const page1 = unwrapOk(await owner.query('inbox', { limit: 1 }))
      expect(page1.items).toHaveLength(1)
      expect(page1.nextCursor).toBeDefined()

      return { liveEvents: liveEvents.length, replayedEvents: replayedEvents.length, cursorPaged: true }
    } finally {
      db.close()
    }
      },
    )
  })

  it('MSG-02 & M5: parks lost-receipt exceptions in IN_DOUBT, settles per-member batches atomically, reconciles independently with timeout/isolation', async () => {
    await withMessagingEvidence(
      {
        testId: 'MSG-02',
        expected: 'lost-receipt exceptions park IN_DOUBT, atomic per-member batch settlement, independent bounded reconciliation with failure isolation, wakeup cooldown deferral, hop-limit dead-letter, and wakeup budget suppression with structured error',
        notes: 'Deterministic contract suite for @conductable/messaging (MSG-02).',
      },
      async () => {
        let now = 1_000
    const deliveredLog: OutboundDeliveryV1[] = []
    let mode: 'throw_after_effect' | 'retryable_fail' | 'ok' | 'partial' | 'omit_peer' = 'throw_after_effect'
    let externalEffects = 0
    let reconciledAddress: EndpointAddressV1 | undefined
    let crashMidBatch = false

    const fakeTransport: EndpointTransportV1 = {
      id: 'fake-ep',
      async deliver(_address, outbound): Promise<readonly MemberReceiptV1[]> {
        externalEffects++
        deliveredLog.push(outbound)
        if (mode === 'throw_after_effect') throw new SimulatedTransportDropError('lost-receipt-network-drop')
        if (mode === 'retryable_fail') {
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'failed', retryable: true, errorCode: 'TEMP_NET' } }))
        }
        if (mode === 'partial') {
          return outbound.members.map((m, idx) => ({
            deliveryId: m.deliveryId,
            receipt: idx === 0
              ? { kind: 'delivered', externalReceiptId: 'p-ok' }
              : { kind: 'failed', retryable: false, errorCode: 'PEER_REJECTED' },
          }))
        }
        if (mode === 'omit_peer') {
          const first = outbound.members[0]
          return first ? [{ deliveryId: first.deliveryId, receipt: { kind: 'delivered', externalReceiptId: 'only-first' } }] : []
        }
        return outbound.members.map(m => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `ext_${externalEffects}_${m.deliveryId}` },
        }))
      },
      async reconcile(deliveryId, address): Promise<DeliveryReceiptV1> {
        reconciledAddress = address
        return { kind: 'delivered', externalReceiptId: `rec_${deliveryId}` }
      },
    }

    const { db, repo, access, runtime } = setupStandaloneMessaging({
      clock: () => now,
      maxAttempts: 2,
      retryDelayMs: 500,
      reconcileTimeoutMs: 25,
      resolveAddress: id => ({ providerId: 'fake-ep', accountId: id }),
      onBeforeBatchPeerSettle: () => {
        if (crashMidBatch) throw new Error('simulated-crash-between-batch-members')
      },
    })

    try {
      const disposeEp = runtime.registry.register('endpoint', fakeTransport)
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

      // 1. Lost-receipt exception parks in IN_DOUBT; advancing past lease NEVER blind-resends
      const rLost = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('req-lost'),
          to: 'agent-1',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'no duplicate' }],
          delivery: 'wake',
        }),
      )
      expect((await runtime.worker.processOnce()).kind).toBe('in_doubt')
      expect(externalEffects).toBe(1)

      now += 15_000
      expect((await runtime.worker.processOnce()).kind).toBe('idle')
      expect(externalEffects).toBe(1)

      expect(await runtime.worker.reconcileInDoubt()).toBe(1)
      expect(reconciledAddress).toEqual({ providerId: 'fake-ep', accountId: 'agent-1' })
      expect(unwrapOk(await owner.query('delivery', { deliveryId: rLost.deliveryId })).state).toBe('delivered')
      // Codex Major 3: reconciled lost-receipt wake MUST count toward wakeup budget (once per batch)
      expect(repo.countRecentWakes('agent-1', 0)).toBe(1)

      // With perParticipantBudget: 1, a second wake in the same window is downgraded to wake=false
      const disposeBudget = runtime.registry.register('wakeupPolicy', {
        id: 'budget-one',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 2_000,
        perParticipantBudget: 1,
        budgetWindowMs: 60_000,
        queueWhenRunning: true,
      })
      mode = 'ok'
      unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('req-over-budget'),
          to: 'agent-1',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'over budget' }],
          delivery: 'wake',
        }),
      )
      expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: false })
      expect(deliveredLog.at(-1)?.wake).toBe(false)
      disposeBudget()

      // 2. Confirmed retryable failure retries and dead-letters at maxAttempts
      mode = 'retryable_fail'
      const rFail = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('req-fail'),
          to: 'agent-1',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'flaky' }],
          delivery: 'inbox',
        }),
      )
      expect((await runtime.worker.processOnce()).kind).toBe('retried')
      now += 600
      expect((await runtime.worker.processOnce()).kind).toBe('dead_letter')
      expect(unwrapOk(await owner.query('delivery', { deliveryId: rFail.deliveryId })).state).toBe('dead_letter')

      // 3. Atomic batch settlement: crash between member writes rolls back BOTH to IN_DOUBT, then both reconcile
      mode = 'ok'
      now = 20_000
      const c1 = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('crash-b1'),
          to: 'agent-crash',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'b1' }],
          delivery: 'batch',
          priority: 1,
        }),
      )
      const c2 = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('crash-b2'),
          to: 'agent-crash',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'b2' }],
          delivery: 'batch',
          priority: 0,
        }),
      )
      expect((await runtime.worker.processOnce()).kind).toBe('deferred')
      now = 22_500
      crashMidBatch = true
      await expect(runtime.worker.processOnce()).rejects.toThrow('simulated-crash-between-batch-members')
      crashMidBatch = false
      expect(unwrapOk(await owner.query('delivery', { deliveryId: c1.deliveryId })).state).toBe('IN_DOUBT')
      expect(unwrapOk(await owner.query('delivery', { deliveryId: c2.deliveryId })).state).toBe('IN_DOUBT')
      expect(await runtime.worker.reconcileInDoubt()).toBe(2)
      expect(unwrapOk(await owner.query('delivery', { deliveryId: c1.deliveryId })).state).toBe('delivered')
      expect(unwrapOk(await owner.query('delivery', { deliveryId: c2.deliveryId })).state).toBe('delivered')
      // Codex Major 3: a 2-member batch reconciled independently still counts as ONE wake per batch
      expect(repo.countRecentWakes('agent-crash', 0)).toBe(1)

      // 4. Per-member partial success: primary=delivered, peer=dead_letter
      mode = 'partial'
      now = 30_000
      const p1 = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('part-b1'),
          to: 'agent-part',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'p1' }],
          delivery: 'batch',
          priority: 1,
        }),
      )
      const p2 = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('part-b2'),
          to: 'agent-part',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'p2' }],
          delivery: 'batch',
          priority: 0,
        }),
      )
      now = 32_500
      expect((await runtime.worker.processOnce()).kind).toBe('delivered')
      expect(unwrapOk(await owner.query('delivery', { deliveryId: p1.deliveryId })).state).toBe('delivered')
      expect(unwrapOk(await owner.query('delivery', { deliveryId: p2.deliveryId })).state).toBe('dead_letter')

      // 5. Missing member receipt counts as IN_DOUBT and reconciles independently
      mode = 'omit_peer'
      now = 40_000
      const o1 = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('omit-b1'),
          to: 'agent-omit',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'o1' }],
          delivery: 'batch',
          priority: 1,
        }),
      )
      const o2 = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('omit-b2'),
          to: 'agent-omit',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'o2' }],
          delivery: 'batch',
          priority: 0,
        }),
      )
      now = 42_500
      expect((await runtime.worker.processOnce()).kind).toBe('delivered')
      expect(unwrapOk(await owner.query('delivery', { deliveryId: o1.deliveryId })).state).toBe('delivered')
      expect(unwrapOk(await owner.query('delivery', { deliveryId: o2.deliveryId })).state).toBe('IN_DOUBT')
      expect(await runtime.worker.reconcileInDoubt()).toBe(1)
      expect(unwrapOk(await owner.query('delivery', { deliveryId: o2.deliveryId })).state).toBe('delivered')

      disposeEp()

      // 6. Bounded reconcile timeout + per-item failure isolation
      const iso = setupStandaloneMessaging({
        clock: () => now,
        reconcileTimeoutMs: 20,
        resolveAddress: id => ({ providerId: 'flaky-rec', accountId: id }),
      })
      try {
        const ids: string[] = []
        iso.runtime.registry.register('endpoint', {
          id: 'flaky-rec',
          async deliver() {
            throw new SimulatedTransportDropError('drop')
          },
          async reconcile(deliveryId) {
            if (deliveryId === ids[0]) throw new Error('reconcile-boom')
            if (deliveryId === ids[1]) return new Promise<DeliveryReceiptV1>(() => {})
            return { kind: 'delivered', externalReceiptId: 'rec-third' }
          },
        })
        const isoOwner = unwrapOk(await iso.access.authenticate(OWNER_CRED)).messaging
        for (let i = 0; i < 3; i++) {
          const r = unwrapOk(
            await isoOwner.command('send', {
              requestId: asRequestId(`iso-${i}`),
              to: `agent-iso-${i}`,
              scopeId: 'personal',
              kind: 'direct',
              content: [{ kind: 'text', text: `iso-${i}` }],
              delivery: 'inbox',
            }),
          )
          ids.push(r.deliveryId)
          expect((await iso.runtime.worker.processOnce()).kind).toBe('in_doubt')
        }
        expect(await iso.runtime.worker.reconcileInDoubt()).toBe(1)
        const [id0, id1, id2] = ids
        if (!id0 || !id1 || !id2) throw new Error('expected 3 delivery ids')
        expect(unwrapOk(await isoOwner.query('delivery', { deliveryId: id0 })).state).toBe('IN_DOUBT')
        expect(unwrapOk(await isoOwner.query('delivery', { deliveryId: id1 })).state).toBe('IN_DOUBT')
        expect(unwrapOk(await isoOwner.query('delivery', { deliveryId: id2 })).state).toBe('delivered')
      } finally {
        iso.db.close()
      }

      const wakeupControls = await verifyMsg02WakeupControls()

      return {
        reconciledIsolatedCount: 1,
        inDoubtPreserved: true,
        batchSettledPerMember: true,
        cooldownVerified: wakeupControls.cooldownVerified,
        hopLimitVerified: wakeupControls.hopLimitVerified,
        budgetVerified: wakeupControls.budgetVerified,
      }
    } finally {
      db.close()
    }
      },
    )
  })

  it('M6 (default resolver) & plugin apply(): defers missing transport until registration, and plugin drives live reconcile', async () => {
    let now = 1_000
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    try {
      const orgRepo = new OrganizationRepository(orgDb, () => now)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo, clock: () => now })
      const msgRepo = new MessagingRepository(msgDb, () => now)
      const msgRuntime = createMessagingRuntime({
        repository: msgRepo,
        clock: () => now,
        retryDelayMs: 500,
        lookupActiveBindings: participantId => orgRepo.listBindings({ participantId, status: 'active' }),
      })
      const access = createTestAccessService()
      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)
      const ownerClient = unwrapOk(await access.authenticate(OWNER_CRED))

      unwrapOk(
        await ownerClient.organization.command('commit', {
          requestId: asRequestId('m6-def-setup'),
          changes: [{ kind: 'createParticipant', id: 'p_wait', participantKind: 'agent', name: 'Waiter' }],
        }),
      )
      unwrapOk(
        await ownerClient.organization.command('bindEndpoint', {
          requestId: asRequestId('m6-def-bind'),
          participantId: 'p_wait',
          endpointRef: 'missing:abc',
        }),
      )

      const sent = unwrapOk(
        await ownerClient.messaging.command('send', {
          requestId: asRequestId('m6-def-send'),
          to: 'p_wait',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'hold until provider mounts' }],
          delivery: 'wake',
        }),
      )
      expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'deferred', reason: 'endpoint-provider-missing' })
      expect(unwrapOk(await ownerClient.messaging.query('delivery', { deliveryId: sent.deliveryId })).state).toBe('accepted')

      const delivered: OutboundDeliveryV1[] = []
      msgRuntime.registry.register('endpoint', {
        id: 'missing',
        async deliver(_addr, outbound) {
          delivered.push(outbound)
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: 'late-reg-1' } }))
        },
      })
      now += 600
      expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })
      expect(delivered).toHaveLength(1)
      expect(unwrapOk(await ownerClient.messaging.query('delivery', { deliveryId: sent.deliveryId })).state).toBe('delivered')
    } finally {
      msgDb.close()
      orgDb.close()
    }

    // Plugin apply() wires view provider on access, drives delivery + IN_DOUBT reconcile, and disposes cleanly
    const access = createTestAccessService()
    const provided = new Map<string, unknown>([[ACCESS_SERVICE_KEY, access]])
    const disposers: Array<() => Promise<void> | void> = []
    const fakeCtx = {
      get: (k: string) => provided.get(k),
      provide: (k: string, v: unknown) => { provided.set(k, v) },
      effect: (fn: () => () => Promise<void> | void) => { disposers.push(fn()) },
      logger: { warn: () => {} },
    } as unknown as Context

    applyMessagingPlugin(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      allowStandaloneWithoutGate: true,
    })
    const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
    const received: OutboundDeliveryV1[] = []
    let throwOnce = true
    let reconciled = 0
    registry.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, outbound) {
        received.push(outbound)
        if (throwOnce) {
          throwOnce = false
          throw new SimulatedTransportDropError('first-attempt-lost-receipt')
        }
        return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: 'live-1' } }))
      },
      async reconcile(deliveryId) {
        reconciled++
        return { kind: 'delivered', externalReceiptId: `live-rec-${deliveryId}` }
      },
    })

    try {
      const sent = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('live-wake-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'wake and reconcile through plugin' }],
          delivery: 'wake',
        }),
      )
      for (let i = 0; i < 30; i++) {
        const st = unwrapOk(await owner.query('delivery', { deliveryId: sent.deliveryId }))
        if (st.state === 'delivered') break
        await new Promise(r => setTimeout(r, 10))
      }
      expect(received).toHaveLength(1)
      expect(received[0]?.wake).toBe(true)
      expect(reconciled).toBe(1)
      expect(unwrapOk(await owner.query('delivery', { deliveryId: sent.deliveryId })).state).toBe('delivered')
    } finally {
      for (const dispose of disposers) await dispose()
    }

    // Codex Majors 1, 2, 4 via real plugin apply() entry point (no lookupActiveBindings):
    // - M6: unresolved wake sent BEFORE transport registers stays accepted (deferred), then delivers with wake=true once registered
    // - Running target: isTargetRunning forwarded through apply() downgrades wake -> wake=false when target is running
    // - M7: getTurnTrigger forwarded through apply() stamps hopCount & causationId on bound-client sends, and resets to hop 0 after turn ends
    const pluginAccess = createTestAccessService()
    const pluginProvided = new Map<string, unknown>([[ACCESS_SERVICE_KEY, pluginAccess]])
    const pluginDisposers: Array<() => Promise<void> | void> = []
    let targetRunning = false
    let activeTrigger: { deliveryId: string; hopCount: number } | undefined
    const pluginCtx = {
      get: (k: string) => pluginProvided.get(k),
      provide: (k: string, v: unknown) => { pluginProvided.set(k, v) },
      effect: (fn: () => () => Promise<void> | void) => { pluginDisposers.push(fn()) },
      logger: { warn: () => {} },
    } as unknown as Context

    applyMessagingPlugin(pluginCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      retryDelayMs: 25,
      allowStandaloneWithoutGate: true,
      isTargetRunning: () => targetRunning,
      getTurnTrigger: () => activeTrigger,
    })
    const pluginRegistry = pluginProvided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    const pluginOwner = unwrapOk(await pluginAccess.authenticate(OWNER_CRED)).messaging
    try {
      // M6 (no lookupActiveBindings, running target): non-inbox wake sent while target is running
      // BEFORE transport registers MUST defer (state remains accepted), then deliver ONCE with wake=false
      targetRunning = true
      const earlyRunningWake = unwrapOk(
        await pluginOwner.command('send', {
          requestId: asRequestId('plug-m6-early-running-wake'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'early wake while target running' }],
          delivery: 'wake',
        }),
      )
      await new Promise(r => setTimeout(r, 40))
      expect(unwrapOk(await pluginOwner.query('delivery', { deliveryId: earlyRunningWake.deliveryId })).state).toBe('accepted')

      // Register transport -> earlyRunningWake is delivered ONCE with wake=false once retryDelayMs elapses
      const pluginDeliveries: OutboundDeliveryV1[] = []
      pluginRegistry.register('endpoint', {
        id: 'plug-ep',
        async deliver(_addr, outbound) {
          pluginDeliveries.push(outbound)
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered', externalReceiptId: `ok-${m.deliveryId}` } }))
        },
      })
      for (let i = 0; i < 30; i++) {
        if (unwrapOk(await pluginOwner.query('delivery', { deliveryId: earlyRunningWake.deliveryId })).state === 'delivered') break
        await new Promise(r => setTimeout(r, 10))
      }
      expect(unwrapOk(await pluginOwner.query('delivery', { deliveryId: earlyRunningWake.deliveryId })).state).toBe('delivered')
      const earlyRunningOutbounds = pluginDeliveries.filter(d => d.members.some(m => m.deliveryId === earlyRunningWake.deliveryId))
      expect(earlyRunningOutbounds).toHaveLength(1)
      expect(earlyRunningOutbounds[0]?.wake).toBe(false)

      // Codex Major 2: isTargetRunning=true -> queueWhenRunning downgrades wake to wake=false
      const runningWake = unwrapOk(
        await pluginOwner.command('send', {
          requestId: asRequestId('plug-running-wake'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'while running' }],
          delivery: 'wake',
        }),
      )
      for (let i = 0; i < 30; i++) {
        if (unwrapOk(await pluginOwner.query('delivery', { deliveryId: runningWake.deliveryId })).state === 'delivered') break
        await new Promise(r => setTimeout(r, 10))
      }
      const runningOutbound = pluginDeliveries.find(d => d.members.some(m => m.deliveryId === runningWake.deliveryId))
      expect(runningOutbound?.wake).toBe(false)
      targetRunning = false

      // Codex Major 1: getTurnTrigger wired through apply() stamps hop=4 & causationId on fresh send -> dead_letter;
      // clearing trigger lets subsequent independent turn start at hop=0
      activeTrigger = { deliveryId: runningWake.deliveryId, hopCount: 3 }
      const triggeredSend = unwrapOk(
        await pluginOwner.command('send', {
          requestId: asRequestId('plug-m7-hop4'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'hop 4 in plugin' }],
          delivery: 'wake',
        }),
      )
      for (let i = 0; i < 30; i++) {
        if (unwrapOk(await pluginOwner.query('delivery', { deliveryId: triggeredSend.deliveryId })).state === 'dead_letter') break
        await new Promise(r => setTimeout(r, 10))
      }
      expect(unwrapOk(await pluginOwner.query('delivery', { deliveryId: triggeredSend.deliveryId })).state).toBe('dead_letter')

      activeTrigger = undefined
      const independentSend = unwrapOk(
        await pluginOwner.command('send', {
          requestId: asRequestId('plug-m7-independent'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'fresh independent turn' }],
          delivery: 'inbox',
        }),
      )
      for (let i = 0; i < 30; i++) {
        if (unwrapOk(await pluginOwner.query('delivery', { deliveryId: independentSend.deliveryId })).state === 'delivered') break
        await new Promise(r => setTimeout(r, 10))
      }
      const indEntry = unwrapOk(await pluginOwner.query('inbox', {})).items.find(i => i.message.id === independentSend.messageId)
      expect(indEntry?.message.hopCount).toBe(0)
      expect(indEntry?.message.causationId).toBeUndefined()
    } finally {
      for (const dispose of pluginDisposers) await dispose()
    }
  })

  it('M7 (turn-scoped hop context): alternating fresh sends hit maxHops, reply to older message cannot lower hopCount, clearing turn resets to 0', async () => {
    const { db, repo, runtime, access } = setupStandaloneMessaging()
    try {
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

      // Independent root turn -> hop 0
      const root = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('m7-0'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'root' }],
          delivery: 'inbox',
        }),
      )
      expect(repo.getMessage(root.messageId)?.hopCount).toBe(0)
      await runtime.worker.processOnce()

      // Delivery-triggered alternating fresh sends -> hops 1, 2, 3, 4
      let prevDeliveryId = root.deliveryId
      for (let hop = 1; hop <= 3; hop++) {
        runtime.setTurnTrigger('owner', { deliveryId: prevDeliveryId, hopCount: hop - 1 })
        const next = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId(`m7-fresh-${hop}`),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: `fresh-${hop}` }],
            delivery: 'inbox',
          }),
        )
        const msg = repo.getMessage(next.messageId)
        expect(msg?.hopCount).toBe(hop)
        expect(msg?.causationId).toBe(prevDeliveryId)
        prevDeliveryId = next.deliveryId
        await runtime.worker.processOnce()
      }

      // Hop 4 fresh send is dead-lettered by suppress_loop
      runtime.setTurnTrigger('owner', { deliveryId: prevDeliveryId, hopCount: 3 })
      const atLimit = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('m7-fresh-4'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'fresh-4' }],
          delivery: 'wake',
        }),
      )
      expect(repo.getMessage(atLimit.messageId)?.hopCount).toBe(4)
      expect((await runtime.worker.processOnce()).kind).toBe('dead_letter')

      // Replying to hop-0 root during hop-3 turn still yields hop 4 (cannot lower hopCount)
      const replyOld = unwrapOk(
        await owner.command('reply', {
          requestId: asRequestId('m7-reply-old'),
          replyTo: root.messageId,
          content: [{ kind: 'text', text: 'reply to old root' }],
        }),
      )
      expect(repo.getMessage(replyOld.messageId)?.hopCount).toBe(4)

      // Clearing turn trigger when turn ends restores hop 0 for an independent human send
      runtime.clearTurnTrigger('owner')
      const freshIndependent = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('m7-new-human'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'independent human turn' }],
          delivery: 'inbox',
        }),
      )
      expect(repo.getMessage(freshIndependent.messageId)?.hopCount).toBe(0)
      expect(repo.getMessage(freshIndependent.messageId)?.causationId).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('m4 & migration: maps BEGIN IMMEDIATE lock + public read errors, and migrates pre-PR user_version=1 DB with verified backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-mig-'))
    const filePath = join(dir, 'legacy-msg.sqlite')
    try {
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

      const migrated = openMessagingDb(filePath)
      try {
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4)
        const backups = readdirSync(dir).filter(f => f.startsWith('legacy-msg.sqlite.v1-') && f.endsWith('.bak'))
        expect(backups.length).toBe(1)

        const runtime = createMessagingRuntime({ repository: new MessagingRepository(migrated, () => 1_000), clock: () => 1_000 })
        const access = createTestAccessService()
        access.register('view', runtime.viewProvider)
        const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

        const sent = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('after-mig'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'works after migration' }],
            delivery: 'inbox',
          }),
        )
        expect(sent.state).toBe('accepted')

        // m4: BEGIN IMMEDIATE write-lock failure maps to UNAVAILABLE ResultV1
        migrated.exec('PRAGMA busy_timeout = 10')
        const locker = new DatabaseSync(filePath)
        try {
          locker.exec('BEGIN IMMEDIATE')
          locker.exec("INSERT INTO wakeup_events (id, participant_id, woken_at) VALUES ('lock_1', 'owner', 1)")
          const locked = await owner.command('send', {
            requestId: asRequestId('locked-send'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'blocked' }],
            delivery: 'inbox',
          })
          expect(locked.ok).toBe(false)
          if (!locked.ok) expect(locked.error.code).toBe('UNAVAILABLE')
          locker.exec('ROLLBACK')
        } finally {
          locker.close()
        }

        // m4: public read SQLite error maps to UNAVAILABLE ResultV1
        migrated.exec('PRAGMA foreign_keys = OFF; DROP TABLE deliveries;')
        const readRes = await owner.query('inbox', {})
        expect(readRes.ok).toBe(false)
        if (!readRes.ok) expect(readRes.error.code).toBe('UNAVAILABLE')
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('coalesces batch peers deferred inside the primary batch window into one delivery while respecting retry backoff', async () => {
    let now = 10_000
    const batches: string[][] = []
    let failB3Once = true
    const { db, runtime, access } = setupStandaloneMessaging({
      clock: () => now,
      retryDelayMs: 500,
      resolveAddress: () => ({ providerId: 'batch-ep', accountId: 'acc-1' }),
    })
    try {
      const disposePolicy = runtime.registry.register('wakeupPolicy', {
        id: 'batch-coalesce',
        maxHops: 3,
        cooldownMs: 0,
        batchWindowMs: 120,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const disposeTransport = runtime.registry.register('endpoint', {
        id: 'batch-ep',
        async deliver(_addr, outbound) {
          batches.push(outbound.members.map(m => m.deliveryId))
          return outbound.members.map(m => {
            if (failB3Once && m.message.content[0]?.kind === 'text' && m.message.content[0].text === 'b3-retry') {
              failB3Once = false
              return { deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: true, errorCode: 'TEMP_FAIL' } }
            }
            return { deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }
          })
        },
      })
      try {
        const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

        // Seed b3 first, let it fail with retryable backoff until t=10_625 (last_error_code = TEMP_FAIL).
        const b3 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('batch-b3'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'b3-retry' }],
            delivery: 'batch',
          }),
        )
        now = 10_125
        expect((await runtime.worker.processOnce()).kind).toBe('retried')
        expect(batches).toHaveLength(1)

        // Enqueue b1 at t=10_200, defer it on a tick at t=10_210 (next_attempt_at = 10_320).
        now = 10_200
        const b1 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('batch-b1'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'b1' }],
            delivery: 'batch',
          }),
        )
        now = 10_210
        expect((await runtime.worker.processOnce()).kind).toBe('deferred')

        // Enqueue b2 at t=10_215 inside b1's batch window; a tick at t=10_235 defers b2 to 10_335.
        now = 10_215
        const b2 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('batch-b2'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'b2' }],
            delivery: 'batch',
          }),
        )
        now = 10_235
        expect((await runtime.worker.processOnce()).kind).toBe('deferred')

        // At t=10_325, b1's window has expired while b2's window expires at 10_335 and b3 is in retry backoff until 10_625.
        // b1 and b2 MUST coalesce into one batch delivery; b3 MUST stay in retry backoff.
        now = 10_325
        expect((await runtime.worker.processOnce()).kind).toBe('delivered')
        expect(batches).toHaveLength(2)
        expect(batches[1]).toEqual([b1.deliveryId, b2.deliveryId])
        expect(unwrapOk(await owner.query('delivery', { deliveryId: b3.deliveryId })).state).toBe('accepted')

        // At t=10_630, b3's retry backoff has elapsed and it flushes cleanly.
        now = 10_630
        expect((await runtime.worker.processOnce()).kind).toBe('delivered')
        expect(batches).toHaveLength(3)
        expect(batches[2]).toEqual([b3.deliveryId])
      } finally {
        disposeTransport()
        disposePolicy()
      }
    } finally {
      db.close()
    }
  })

  it('honors nextAttemptAt for endpoint-provider-missing deferrals when a later batch flushes', async () => {
    let now = 10_000
    let addressReady = false
    const batches: string[][] = []
    const { db, runtime, access } = setupStandaloneMessaging({
      clock: () => now,
      retryDelayMs: 500,
      resolveAddress: () => (addressReady ? { providerId: 'batch-ep', accountId: 'acc-1' } : undefined),
    })
    try {
      const disposePolicy = runtime.registry.register('wakeupPolicy', {
        id: 'batch-missing-addr',
        maxHops: 3,
        cooldownMs: 0,
        batchWindowMs: 120,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const disposeTransport = runtime.registry.register('endpoint', {
        id: 'batch-ep',
        async deliver(_addr, outbound) {
          batches.push(outbound.members.map(m => m.deliveryId))
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      try {
        const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

        // b3 is deferred for endpoint-provider-missing at t=10_125 with nextAttemptAt = 10_625.
        const b3 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('missing-addr-b3'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'b3-missing' }],
            delivery: 'batch',
          }),
        )
        now = 10_125
        expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'deferred', reason: 'endpoint-provider-missing' })
        expect(batches).toHaveLength(0)

        // Address becomes available; b1 is enqueued at t=10_200 and flushes at t=10_325.
        // b3 MUST NOT be piggybacked 300ms before its published nextAttemptAt (10_625).
        addressReady = true
        now = 10_200
        const b1 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('missing-addr-b1'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'b1' }],
            delivery: 'batch',
          }),
        )
        now = 10_325
        expect((await runtime.worker.processOnce()).kind).toBe('delivered')
        expect(batches).toEqual([[b1.deliveryId]])
        expect(unwrapOk(await owner.query('delivery', { deliveryId: b3.deliveryId })).state).toBe('accepted')

        // At t=10_630, b3's deferral has elapsed and it delivers cleanly.
        now = 10_630
        expect((await runtime.worker.processOnce()).kind).toBe('delivered')
        expect(batches).toEqual([[b1.deliveryId], [b3.deliveryId]])
      } finally {
        disposeTransport()
        disposePolicy()
      }
    } finally {
      db.close()
    }
  })

  it('W2 (ADR-0013): supports endpointPolicy registration, duplicate CONFLICT, disposal, and primary-to-backup failover without blind IN_DOUBT failover', async () => {
    const deliveredTo: string[] = []
    let primaryBehavior: 'non-retryable' | 'in-doubt' = 'non-retryable'
    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => 20_000)
      const runtime = createMessagingRuntime({
        repository: repo,
        clock: () => 20_000,
      })
      const access = createTestAccessService()
      access.register('view', runtime.viewProvider)
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

      const disposeWakeup = runtime.registry.register('wakeupPolicy', {
        id: 'failover-no-cooldown',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const disposeEpPolicy = runtime.registry.register('endpointPolicy', {
        id: 'channel-failover',
        select() {
          return [
            { endpointRef: 'telegram:bot1:1001', address: { providerId: 'telegram', accountId: '1001' } },
            { endpointRef: 'discord:app1:2002', address: { providerId: 'discord', accountId: '2002' } },
          ]
        },
      })
      // Duplicate endpointPolicy id throws CONFLICT
      expect(() =>
        runtime.registry.register('endpointPolicy', { id: 'channel-failover', select: () => [] }),
      ).toThrow(/already registered/)

      const disposeDiscord = runtime.registry.register('endpoint', {
        id: 'discord',
        async deliver(addr, outbound) {
          deliveredTo.push(`${addr.providerId}:${addr.accountId}`)
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const, externalReceiptId: `dc-${m.deliveryId}` } }))
        },
      })

      try {
        // 1. Primary transport ('telegram') unregistered -> fails over automatically to backup ('discord')
        const m1 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('w2-fo-1'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'failover unregistered' }],
            delivery: 'wake',
          }),
        )
        expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: m1.deliveryId })
        expect(deliveredTo).toEqual(['discord:2002'])

        // 2. Primary transport registered and returns confirmed non-retryable failure -> fails over to backup ('discord')
        const disposeTelegram = runtime.registry.register('endpoint', {
          id: 'telegram',
          async deliver(addr, outbound) {
            deliveredTo.push(`${addr.providerId}:${addr.accountId}`)
            if (primaryBehavior === 'non-retryable') {
              return outbound.members.map(m => ({
                deliveryId: m.deliveryId,
                receipt: { kind: 'failed' as const, retryable: false, errorCode: 'USER_BLOCKED_BOT' },
              }))
            }
            return outbound.members.map(m => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'in_doubt' as const, reason: 'network-timeout' },
            }))
          },
        })
        try {
          const m2 = unwrapOk(
            await owner.command('send', {
              requestId: asRequestId('w2-fo-2'),
              to: 'owner',
              scopeId: 'personal',
              kind: 'direct',
              content: [{ kind: 'text', text: 'failover non-retryable' }],
              delivery: 'wake',
            }),
          )
          expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: m2.deliveryId })
          expect(deliveredTo).toEqual(['discord:2002', 'telegram:1001', 'discord:2002'])

          // 3. Primary transport returns IN_DOUBT -> MUST NOT blindly fail over to backup!
          primaryBehavior = 'in-doubt'
          const m3 = unwrapOk(
            await owner.command('send', {
              requestId: asRequestId('w2-fo-3'),
              to: 'owner',
              scopeId: 'personal',
              kind: 'direct',
              content: [{ kind: 'text', text: 'no blind failover on in-doubt' }],
              delivery: 'wake',
            }),
          )
          expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'in_doubt', deliveryId: m3.deliveryId })
          expect(deliveredTo).toEqual(['discord:2002', 'telegram:1001', 'discord:2002', 'telegram:1001'])
          expect(unwrapOk(await owner.query('delivery', { deliveryId: m3.deliveryId })).state).toBe('IN_DOUBT')
        } finally {
          disposeTelegram()
        }
      } finally {
        disposeDiscord()
        disposeEpPolicy()
        disposeWakeup()
      }
    } finally {
      db.close()
    }
  })

  it('W2 (ADR-0012): revalidates sender authority immediately before external dispatch and dead-letters revoked senders with zero side effects', async () => {
    let senderStillAuthorized = true
    let transportCalls = 0
    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => 30_000)
      const runtime = createMessagingRuntime({
        repository: repo,
        clock: () => 30_000,
        resolveAddress: () => ({ providerId: 'reval-ep', accountId: 'acc-1' }),
        revalidateSender: msgs => new Set(senderStillAuthorized ? msgs.map(m => m.id) : []),
      })
      const access = createTestAccessService()
      access.register('view', runtime.viewProvider)
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
      const disposeTransport = runtime.registry.register('endpoint', {
        id: 'reval-ep',
        async deliver(_addr, outbound) {
          transportCalls++
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      try {
        const m1 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('w2-reval-1'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'enqueued while authorized' }],
            delivery: 'wake',
          }),
        )
        // Sender's grant expires or is revoked before DeliveryWorker dispatches
        senderStillAuthorized = false
        expect(await runtime.worker.processOnce()).toMatchObject({
          kind: 'dead_letter',
          deliveryId: m1.deliveryId,
          errorCode: 'sender-authority-revoked',
        })
        expect(transportCalls).toBe(0)
        expect(unwrapOk(await owner.query('delivery', { deliveryId: m1.deliveryId })).state).toBe('dead_letter')
      } finally {
        disposeTransport()
      }
    } finally {
      db.close()
    }
  })

  it('W2 regressions: empty policy defers, incompatible batch routes split, conflicting receipts stay IN_DOUBT, out-of-order policy dispose, and plugin revalidateSender', async () => {
    // 1. Active policy returning [] MUST defer even when resolveAddress + transport exist
    let defaultCalls = 0
    const db1 = openMessagingDb(':memory:')
    try {
      const repo1 = new MessagingRepository(db1, () => 40_000)
      const rt1 = createMessagingRuntime({
        repository: repo1,
        clock: () => 40_000,
        resolveAddress: () => ({ providerId: 'def-ep', accountId: 'acc-default' }),
      })
      const acc1 = createTestAccessService()
      acc1.register('view', rt1.viewProvider)
      const owner1 = unwrapOk(await acc1.authenticate(OWNER_CRED)).messaging
      const dT = rt1.registry.register('endpoint', {
        id: 'def-ep',
        async deliver(_a, out) {
          defaultCalls++
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const dP = rt1.registry.register('endpointPolicy', { id: 'empty-pol', select: () => [] })
      try {
        await owner1.command('send', {
          requestId: asRequestId('w2-empty-pol-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'must defer' }],
          delivery: 'wake',
        })
        expect(await rt1.worker.processOnce()).toMatchObject({ kind: 'deferred', reason: 'endpoint-provider-missing' })
        expect(defaultCalls).toBe(0)
      } finally {
        dP()
        dT()
      }
    } finally {
      db1.close()
    }

    // 2. Batch peers with incompatible routes split cleanly; out-of-order policy disposal never restores disposed A
    const routedPayloads: Array<{ accountId: string; scopes: string[] }> = []
    let disposedACalled = false
    const db2 = openMessagingDb(':memory:')
    try {
      const repo2 = new MessagingRepository(db2, () => 50_000)
      const rt2 = createMessagingRuntime({ repository: repo2, clock: () => 50_000, resolveAddress: () => undefined })
      const acc2 = createTestAccessService()
      acc2.register('view', rt2.viewProvider)
      const owner2 = unwrapOk(await acc2.authenticate(OWNER_CRED)).messaging
      const dW = rt2.registry.register('wakeupPolicy', {
        id: 'no-wait-batch',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dT = rt2.registry.register('endpoint', {
        id: 'scope-ep',
        async deliver(addr, out) {
          routedPayloads.push({ accountId: addr.accountId, scopes: out.members.map(m => m.message.scopeId) })
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const disposeA = rt2.registry.register('endpointPolicy', {
        id: 'pol-A',
        select() {
          disposedACalled = true
          return [{ endpointRef: 'scope-ep:a:1', address: { providerId: 'scope-ep', accountId: 'from-A' } }]
        },
      })
      const disposeB = rt2.registry.register('endpointPolicy', {
        id: 'pol-B',
        select(ctx) {
          return [{ endpointRef: `scope-ep:${ctx.scopeId}:1`, address: { providerId: 'scope-ep', accountId: ctx.scopeId } }]
        },
      })
      try {
        await owner2.command('send', {
          requestId: asRequestId('w2-split-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'scope personal' }],
          delivery: 'batch',
        })
        await owner2.command('send', {
          requestId: asRequestId('w2-split-2'),
          to: 'owner',
          scopeId: 'other',
          kind: 'direct',
          content: [{ kind: 'text', text: 'scope other' }],
          delivery: 'batch',
        })
        expect((await rt2.worker.processOnce()).kind).toBe('delivered')
        expect((await rt2.worker.processOnce()).kind).toBe('delivered')
        expect(routedPayloads).toHaveLength(2)
        for (const p of routedPayloads) expect(p.scopes).toEqual([p.accountId])

        // Out-of-order dispose: dispose A then dispose B -> must NOT fall back to disposed A
        disposeA()
        disposeB()
        await owner2.command('send', {
          requestId: asRequestId('w2-ooo-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'after both disposed' }],
          delivery: 'wake',
        })
        expect(await rt2.worker.processOnce()).toMatchObject({ kind: 'deferred', reason: 'endpoint-provider-missing' })
        expect(disposedACalled).toBe(false)
      } finally {
        disposeA()
        disposeB()
        dT()
        dW()
      }
    } finally {
      db2.close()
    }

    // 3. Conflicting receipts (in_doubt + non-retryable failed) stay IN_DOUBT without backup failover;
    //    revocation during async routing or during primary rejection prevents dispatch/backup.
    let backupCalls = 0
    let senderOk = true
    const db3 = openMessagingDb(':memory:')
    try {
      const repo3 = new MessagingRepository(db3, () => 60_000)
      let failPrimaryCleanly = false
      let revokeDuringRoute = false
      const rt3 = createMessagingRuntime({
        repository: repo3,
        clock: () => 60_000,
        resolveAddress: async () => {
          if (revokeDuringRoute) senderOk = false
          return { providerId: 'primary-ep', accountId: 'p-1' }
        },
        revalidateSender: msgs => new Set(senderOk ? msgs.map(m => m.id) : []),
      })
      const acc3 = createTestAccessService()
      acc3.register('view', rt3.viewProvider)
      const owner3 = unwrapOk(await acc3.authenticate(OWNER_CRED)).messaging
      const dW3 = rt3.registry.register('wakeupPolicy', {
        id: 'w2-reval-pol',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dPrim = rt3.registry.register('endpoint', {
        id: 'primary-ep',
        async deliver(_a, out) {
          if (failPrimaryCleanly) {
            senderOk = false
            return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: false, errorCode: 'BLOCKED' } }))
          }
          // Duplicate conflicting receipts for the same deliveryId
          return out.members.flatMap(m => [
            { deliveryId: m.deliveryId, receipt: { kind: 'in_doubt' as const, reason: 'ambiguous' } },
            { deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: false, errorCode: 'BLOCKED' } },
          ])
        },
      })
      const dBack = rt3.registry.register('endpoint', {
        id: 'backup-ep',
        async deliver(_a, out) {
          backupCalls++
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const dEp3 = rt3.registry.register('endpointPolicy', {
        id: 'two-step',
        select: () => [
          { endpointRef: 'primary-ep:1:1', address: { providerId: 'primary-ep', accountId: '1' } },
          { endpointRef: 'backup-ep:1:1', address: { providerId: 'backup-ep', accountId: '1' } },
        ],
      })
      try {
        // Conflicting receipts -> IN_DOUBT, zero backup calls
        const c1 = unwrapOk(await owner3.command('send', { requestId: asRequestId('w2-conf-1'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'conflict' }], delivery: 'wake' }))
        expect(await rt3.worker.processOnce()).toMatchObject({ kind: 'in_doubt', deliveryId: c1.deliveryId })
        expect(backupCalls).toBe(0)
        expect(unwrapOk(await owner3.query('delivery', { deliveryId: c1.deliveryId })).state).toBe('IN_DOUBT')

        // Revoked while awaiting primary confirmed rejection -> backup NOT called, dead_letter
        failPrimaryCleanly = true
        const c2 = unwrapOk(await owner3.command('send', { requestId: asRequestId('w2-rev-mid-1'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'revoke mid' }], delivery: 'wake' }))
        expect(await rt3.worker.processOnce()).toMatchObject({ kind: 'dead_letter', deliveryId: c2.deliveryId, errorCode: 'sender-authority-revoked' })
        expect(backupCalls).toBe(0)

        // Revoked during async resolveAddress -> zero deliver calls
        dEp3()
        senderOk = true
        revokeDuringRoute = true
        const c3 = unwrapOk(await owner3.command('send', { requestId: asRequestId('w2-rev-route-1'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'revoke route' }], delivery: 'wake' }))
        expect(await rt3.worker.processOnce()).toMatchObject({ kind: 'dead_letter', deliveryId: c3.deliveryId, errorCode: 'sender-authority-revoked' })
      } finally {
        dEp3()
        dBack()
        dPrim()
        dW3()
      }
    } finally {
      db3.close()
    }

    // 4. Cordis plugin apply() forwards revalidateSender and prevents external delivery when rejecting
    let pluginDeliverCalls = 0
    const pluginAccess = createTestAccessService()
    const cleanups: Array<() => Promise<void> | void> = []
    let pluginRegistry: MessagingRegistryV1 | undefined
    const fakeCtx = {
      get: (key: string) => (key === ACCESS_SERVICE_KEY ? pluginAccess : undefined),
      provide: (key: string, value: unknown) => {
        if (key === MESSAGING_SERVICE_KEY) pluginRegistry = value as MessagingRegistryV1
      },
      effect: (fn: () => () => Promise<void> | void) => {
        cleanups.push(fn())
      },
    } as unknown as Parameters<typeof applyMessagingPlugin>[0]
    applyMessagingPlugin(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      allowStandaloneWithoutGate: true,
      revalidateSender: () => new Set(),
      lookupActiveBindings: () => [{ id: 'b_p', participantId: 'owner', endpointRef: 'plug-ep:acc1', primary: true, epoch: 1, status: 'active', createdAt: '2026-01-01T00:00:00.000Z' as never }],
    })
    try {
      const disposeT = pluginRegistry?.register('endpoint', {
        id: 'plug-ep',
        async deliver(_a, out) {
          pluginDeliverCalls++
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      try {
        const plugOwner = unwrapOk(await pluginAccess.authenticate(OWNER_CRED)).messaging
        const sent = unwrapOk(await plugOwner.command('send', { requestId: asRequestId('w2-plug-reval'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'blocked' }], delivery: 'wake' }))
        await new Promise(resolve => setTimeout(resolve, 60))
        expect(pluginDeliverCalls).toBe(0)
        expect(unwrapOk(await plugOwner.query('delivery', { deliveryId: sent.deliveryId })).state).toBe('dead_letter')
      } finally {
        disposeT?.()
      }
    } finally {
      for (const fn of cleanups) await fn()
    }
  })

  it('W2 round-2 regressions: empty policy defers inbox mode until routed, cross-member async revocation excludes revoked member, and backup disposed during primary is skipped', async () => {
    // 1. Active policy returning [] MUST defer even for delivery='inbox', and later deliver once routed
    let now = 70_000
    let routeReady = false
    let inboxDeliverCalls = 0
    const db1 = openMessagingDb(':memory:')
    try {
      const repo1 = new MessagingRepository(db1, () => now)
      const rt1 = createMessagingRuntime({
        repository: repo1,
        clock: () => now,
        retryDelayMs: 100,
        resolveAddress: () => ({ providerId: 'def-ep', accountId: 'acc-1' }),
      })
      const acc1 = createTestAccessService()
      acc1.register('view', rt1.viewProvider)
      const owner1 = unwrapOk(await acc1.authenticate(OWNER_CRED)).messaging
      const dT = rt1.registry.register('endpoint', {
        id: 'def-ep',
        async deliver(_a, out) {
          inboxDeliverCalls++
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const dP = rt1.registry.register('endpointPolicy', {
        id: 'inbox-defer-pol',
        select: () => (routeReady ? [{ endpointRef: 'def-ep:1:1', address: { providerId: 'def-ep', accountId: '1' } }] : []),
      })
      try {
        const m = unwrapOk(await owner1.command('send', { requestId: asRequestId('w2-inbox-defer'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'inbox deferred' }], delivery: 'inbox' }))
        expect(await rt1.worker.processOnce()).toMatchObject({ kind: 'deferred', deliveryId: m.deliveryId })
        expect(inboxDeliverCalls).toBe(0)
        routeReady = true
        now += 150
        expect(await rt1.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: m.deliveryId })
        expect(inboxDeliverCalls).toBe(1)
      } finally {
        dP()
        dT()
      }
    } finally {
      db1.close()
    }

    // 2. Single synchronous batch snapshot: denies 'personal' while allowing 'other' in one atomic call
    const deliveredScopes: string[] = []
    const db2 = openMessagingDb(':memory:')
    try {
      const repo2 = new MessagingRepository(db2, () => 80_000)
      const rt2 = createMessagingRuntime({
        repository: repo2,
        clock: () => 80_000,
        resolveAddress: () => ({ providerId: 'shared-ep', accountId: 'acc-1' }),
        revalidateSender: msgs => new Set(msgs.filter(m => m.scopeId === 'other').map(m => m.id)),
      })
      const acc2 = createTestAccessService()
      acc2.register('view', rt2.viewProvider)
      const owner2 = unwrapOk(await acc2.authenticate(OWNER_CRED)).messaging
      const dW = rt2.registry.register('wakeupPolicy', {
        id: 'batch-reval',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dT = rt2.registry.register('endpoint', {
        id: 'shared-ep',
        async deliver(_a, out) {
          for (const m of out.members) deliveredScopes.push(m.message.scopeId)
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      try {
        const m1 = unwrapOk(await owner2.command('send', { requestId: asRequestId('w2-xrev-1'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'p' }], delivery: 'batch' }))
        const m2 = unwrapOk(await owner2.command('send', { requestId: asRequestId('w2-xrev-2'), to: 'owner', scopeId: 'other', kind: 'direct', content: [{ kind: 'text', text: 'o' }], delivery: 'batch' }))
        expect(await rt2.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: m2.deliveryId })
        expect(deliveredScopes).toEqual(['other'])
        expect(unwrapOk(await owner2.query('delivery', { deliveryId: m1.deliveryId })).state).toBe('dead_letter')
        expect(unwrapOk(await owner2.query('delivery', { deliveryId: m2.deliveryId })).state).toBe('delivered')
      } finally {
        dT()
        dW()
      }
    } finally {
      db2.close()
    }

    // 3. Backup transport disposed while awaiting primary rejection is NOT called; primary dead-letter preserved
    let disposedBackupCalls = 0
    const db3 = openMessagingDb(':memory:')
    try {
      const repo3 = new MessagingRepository(db3, () => 90_000)
      const rt3 = createMessagingRuntime({ repository: repo3, clock: () => 90_000 })
      const acc3 = createTestAccessService()
      acc3.register('view', rt3.viewProvider)
      const owner3 = unwrapOk(await acc3.authenticate(OWNER_CRED)).messaging
      let disposeBackup: (() => void) | undefined
      const dPrim = rt3.registry.register('endpoint', {
        id: 'prim-ep',
        async deliver(_a, out) {
          disposeBackup?.()
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: false, errorCode: 'USER_BLOCKED' } }))
        },
      })
      disposeBackup = rt3.registry.register('endpoint', {
        id: 'back-ep',
        async deliver(_a, out) {
          disposedBackupCalls++
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const dEp = rt3.registry.register('endpointPolicy', {
        id: 'dispose-during-prim',
        select: () => [
          { endpointRef: 'prim-ep:1:1', address: { providerId: 'prim-ep', accountId: '1' } },
          { endpointRef: 'back-ep:1:1', address: { providerId: 'back-ep', accountId: '1' } },
        ],
      })
      try {
        const m = unwrapOk(await owner3.command('send', { requestId: asRequestId('w2-disp-back'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'disp' }], delivery: 'wake' }))
        expect(await rt3.worker.processOnce()).toMatchObject({ kind: 'dead_letter', deliveryId: m.deliveryId, errorCode: 'USER_BLOCKED' })
        expect(disposedBackupCalls).toBe(0)
        expect(unwrapOk(await owner3.query('delivery', { deliveryId: m.deliveryId })).state).toBe('dead_letter')
      } finally {
        dEp()
        disposeBackup?.()
        dPrim()
      }
    } finally {
      db3.close()
    }

    // 4. Primary disposed during initial revalidation persists backup endpoint for IN_DOUBT reconciliation,
    //    and backup disposed during backup revalidation is skipped without calling it.
    let reconciledBy: string[] = []
    let backupCalledAfterRevalDispose = 0
    const db4 = openMessagingDb(':memory:')
    try {
      const repo4 = new MessagingRepository(db4, () => 95_000)
      let disposePrim4: (() => void) | undefined
      let disposeBack4: (() => void) | undefined
      let mode4: 'dispose-prim' | 'dispose-back-on-second' = 'dispose-prim'
      let revalCount = 0
      const rt4 = createMessagingRuntime({
        repository: repo4,
        clock: () => 95_000,
        revalidateSender: msgs => {
          revalCount += 1
          if (mode4 === 'dispose-prim') disposePrim4?.()
          if (mode4 === 'dispose-back-on-second' && revalCount === 2) disposeBack4?.()
          return new Set(msgs.map(m => m.id))
        },
      })
      const acc4 = createTestAccessService()
      acc4.register('view', rt4.viewProvider)
      const owner4 = unwrapOk(await acc4.authenticate(OWNER_CRED)).messaging
      const dW4 = rt4.registry.register('wakeupPolicy', {
        id: 'w2-r3-pol',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      disposePrim4 = rt4.registry.register('endpoint', {
        id: 'p4-ep',
        async deliver(_a, out) {
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: false, errorCode: 'PRIM_FAIL' } }))
        },
        async reconcile() {
          reconciledBy.push('p4-ep')
          return { kind: 'in_doubt', reason: 'wrong-endpoint' }
        },
      })
      disposeBack4 = rt4.registry.register('endpoint', {
        id: 'b4-ep',
        async deliver(_a, out) {
          if (mode4 === 'dispose-back-on-second') backupCalledAfterRevalDispose += 1
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'in_doubt' as const, reason: 'backup-uncertain' } }))
        },
        async reconcile() {
          reconciledBy.push('b4-ep')
          return { kind: 'delivered', externalReceiptId: 'b4-reconciled' }
        },
      })
      const dEp4 = rt4.registry.register('endpointPolicy', {
        id: 'r3-ep-pol',
        select: () => [
          { endpointRef: 'p4-ep:1:1', address: { providerId: 'p4-ep', accountId: '1' } },
          { endpointRef: 'b4-ep:1:1', address: { providerId: 'b4-ep', accountId: '1' } },
        ],
      })
      try {
        // Case A: primary disposed during initial revalidation -> backup selected AND persisted for IN_DOUBT reconciliation
        const mA = unwrapOk(await owner4.command('send', { requestId: asRequestId('w2-r3-a'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'a' }], delivery: 'wake' }))
        expect(await rt4.worker.processOnce()).toMatchObject({ kind: 'in_doubt', deliveryId: mA.deliveryId })
        expect(await rt4.worker.reconcileInDoubt()).toBe(1)
        expect(reconciledBy).toEqual(['b4-ep'])
        expect(unwrapOk(await owner4.query('delivery', { deliveryId: mA.deliveryId })).externalReceiptId).toBe('b4-reconciled')

        // Case B: re-register primary; dispose backup during second revalidation (before backup dispatch) -> backup never called
        disposePrim4 = rt4.registry.register('endpoint', {
          id: 'p4-ep',
          async deliver(_a, out) {
            return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: false, errorCode: 'PRIM_FAIL' } }))
          },
        })
        mode4 = 'dispose-back-on-second'
        revalCount = 0
        const mB = unwrapOk(await owner4.command('send', { requestId: asRequestId('w2-r3-b'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'b' }], delivery: 'wake' }))
        expect(await rt4.worker.processOnce()).toMatchObject({ kind: 'dead_letter', deliveryId: mB.deliveryId, errorCode: 'PRIM_FAIL' })
        expect(backupCalledAfterRevalDispose).toBe(0)
      } finally {
        dEp4()
        disposeBack4?.()
        disposePrim4?.()
        dW4()
      }
    } finally {
      db4.close()
    }

    // 5. Untyped JS async callbacks (both fulfilled and rejecting Promises) fail closed with zero transport calls and no unhandled rejection
    let asyncCallbackCalls = 0
    for (const [reqSuffix, badCallback] of [
      ['fulfilled', async () => false],
      ['rejected', async () => { throw new Error('test-authority-unavailable') }],
    ] as const) {
      const db5 = openMessagingDb(':memory:')
      try {
        const repo5 = new MessagingRepository(db5, () => 99_000)
        const rt5 = createMessagingRuntime({
          repository: repo5,
          clock: () => 99_000,
          resolveAddress: () => ({ providerId: 'js-ep', accountId: '1' }),
          revalidateSender: badCallback as unknown as (msgs: readonly unknown[]) => ReadonlySet<string>,
        })
        const acc5 = createTestAccessService()
        acc5.register('view', rt5.viewProvider)
        const owner5 = unwrapOk(await acc5.authenticate(OWNER_CRED)).messaging
        const dT5 = rt5.registry.register('endpoint', {
          id: 'js-ep',
          async deliver(_a, out) {
            asyncCallbackCalls += 1
            return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
          },
        })
        try {
          const m = unwrapOk(await owner5.command('send', { requestId: asRequestId(`w2-js-async-${reqSuffix}`), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'async' }], delivery: 'wake' }))
          expect(await rt5.worker.processOnce()).toMatchObject({ kind: 'dead_letter', deliveryId: m.deliveryId, errorCode: 'sender-authority-revoked' })
          expect(asyncCallbackCalls).toBe(0)
        } finally {
          dT5()
        }
      } finally {
        db5.close()
      }
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  })

  it('W2 (ADR-0013): maps canonical channel bindings to { providerId, accountId: platformUserId }, fails over primary->backup from active bindings, and ignores malformed channel refs', async () => {
    const delivered: Array<{ providerId: string; accountId: string; conversationId?: string }> = []
    let failPrimary = false
    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => 110_000)
      const runtime = createMessagingRuntime({
        repository: repo,
        clock: () => 110_000,
        lookupActiveBindings: () => [
          { id: 'b_bad', participantId: 'owner', endpointRef: 'telegram:bot42:-100123456', primary: true, epoch: 3, status: 'active', createdAt: '2026-01-01T00:00:00.000Z' as never },
          { id: 'b_tg', participantId: 'owner', endpointRef: 'telegram:bot42:100123456', primary: true, epoch: 2, status: 'active', createdAt: '2026-01-01T00:00:00.000Z' as never },
          { id: 'b_dc', participantId: 'owner', endpointRef: 'discord:app99:8877665544', primary: false, epoch: 1, status: 'active', createdAt: '2026-01-01T00:00:00.000Z' as never },
        ],
      })
      const access = createTestAccessService()
      access.register('view', runtime.viewProvider)
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
      const dW = runtime.registry.register('wakeupPolicy', {
        id: 'ch-default-failover',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dTg = runtime.registry.register('endpoint', {
        id: 'telegram',
        async deliver(addr, out) {
          delivered.push({ providerId: addr.providerId, accountId: addr.accountId, ...(addr.conversationId !== undefined ? { conversationId: addr.conversationId } : {}) })
          if (failPrimary) {
            return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: false, errorCode: 'BOT_BLOCKED' } }))
          }
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const, externalReceiptId: `tg-${m.deliveryId}` } }))
        },
      })
      const dDc = runtime.registry.register('endpoint', {
        id: 'discord',
        async deliver(addr, out) {
          delivered.push({ providerId: addr.providerId, accountId: addr.accountId, ...(addr.conversationId !== undefined ? { conversationId: addr.conversationId } : {}) })
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const, externalReceiptId: `dc-${m.deliveryId}` } }))
        },
      })
      try {
        // 1. Malformed negative-chat binding b_bad is skipped; primary b_tg receives accountId === platformUserId ('100123456'), not 'bot42'
        const m1 = unwrapOk(await owner.command('send', { requestId: asRequestId('w2-ch-map-1'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'hi tg' }], delivery: 'wake' }))
        expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: m1.deliveryId })
        expect(delivered).toEqual([{ providerId: 'telegram', accountId: '100123456' }])

        // 2. Confirmed non-retryable failure on primary b_tg fails over to backup b_dc using default active-binding ordering
        failPrimary = true
        const m2 = unwrapOk(await owner.command('send', { requestId: asRequestId('w2-ch-map-2'), to: 'owner', scopeId: 'personal', kind: 'direct', content: [{ kind: 'text', text: 'failover dc' }], delivery: 'wake' }))
        expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: m2.deliveryId })
        expect(delivered).toEqual([
          { providerId: 'telegram', accountId: '100123456' },
          { providerId: 'telegram', accountId: '100123456' },
          { providerId: 'discord', accountId: '8877665544' },
        ])
      } finally {
        dDc()
        dTg()
        dW()
      }
    } finally {
      db.close()
    }
  })

  it('default session + organization + messaging profile advances Stages 1–5 without standalone flags, delivers wakes, and supports messaging hot-reload', async () => {
    const provided = new Map<string, unknown>()
    const sessionOrgDisposers: Array<() => Promise<void> | void> = []
    let msgDisposers: Array<() => Promise<void> | void> = []
    let activeTarget: 'sessionOrg' | 'msg' = 'sessionOrg'

    const fakeCtx = {
      get: (k: string) => provided.get(k),
      provide: (k: string, v: unknown) => {
        provided.set(k, v)
      },
      effect: (fn: () => () => Promise<void> | void) => {
        const d = fn()
        if (activeTarget === 'msg') msgDisposers.push(d)
        else sessionOrgDisposers.push(d)
      },
      logger: { warn: () => {} },
    } as unknown as Context

    // Mount session + organization + messaging with ALL DEFAULTS (zero standalone flags).
    applySessionPlugin(fakeCtx, { dbPath: ':memory:' })
    applyOrganizationPlugin(fakeCtx, { dbPath: ':memory:' })
    activeTarget = 'msg'
    applyMessagingPlugin(fakeCtx, { dbPath: ':memory:', pollIntervalMs: 10 })

    try {
      const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      const access = provided.get(ACCESS_SERVICE_KEY) as AccessServiceHandle
      const registry1 = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1

      const delivered: string[] = []
      registry1.register('endpoint', {
        id: 'default-ep',
        async deliver(_addr, outbound) {
          for (const m of outbound.members) delivered.push(m.deliveryId)
          return outbound.members.map(m => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered' as const, externalReceiptId: `ok-${m.deliveryId}` },
          }))
        },
      })

      const stage5 = await gate.waitFor('outbox')
      expect(stage5.status).toBe('ready')
      expect(gate.snapshot().stages.map(s => s.status)).toEqual([
        'ready',
        'ready',
        'ready',
        'ready',
        'ready',
        'pending',
      ])

      const owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      ).messaging
      const first = unwrapOk(
        await owner.command('send', {
          requestId: asRequestId('default-profile-wake-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          delivery: 'wake',
          content: [{ kind: 'text', text: 'default profile delivery' }],
        }),
      )
      for (let i = 0; i < 30; i += 1) {
        if (delivered.includes(first.deliveryId)) break
        await new Promise(r => setTimeout(r, 10))
      }
      expect(delivered).toContain(first.deliveryId)

      // Hot-reload messaging against the SAME live session gate (outbox is already ready).
      for (const d of msgDisposers) await d()
      msgDisposers = []
      applyMessagingPlugin(fakeCtx, { dbPath: ':memory:', pollIntervalMs: 10 })

      const registry2 = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
      registry2.register('endpoint', {
        id: 'default-ep-reloaded',
        async deliver(_addr, outbound) {
          for (const m of outbound.members) delivered.push(m.deliveryId)
          return outbound.members.map(m => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered' as const, externalReceiptId: `ok2-${m.deliveryId}` },
          }))
        },
      })

      const owner2 = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
      ).messaging
      const second = unwrapOk(
        await owner2.command('send', {
          requestId: asRequestId('default-profile-wake-2'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          delivery: 'wake',
          content: [{ kind: 'text', text: 'hot reloaded delivery' }],
        }),
      )
      for (let i = 0; i < 30; i += 1) {
        if (delivered.includes(second.deliveryId)) break
        await new Promise(r => setTimeout(r, 10))
      }
      expect(delivered).toContain(second.deliveryId)
    } finally {
      for (const d of msgDisposers) await d()
      for (const d of sessionOrgDisposers) await d()
    }
  })

  it('awaits aggregate Stage 3 provider owners before entering Stage 4 and resolves real active bindings for restored senders without lookupActiveBindings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-default-restart-'))
    const orgDbPath = join(dir, 'org.sqlite')
    const msgDbPath = join(dir, 'msg.sqlite')
    try {
      // Boot 1: register a second Stage 3 owner (held open), verify Stages 4-5 stay pending until
      // it releases, then seed two participant wakes (one active, one whose grant will be revoked).
      let activeDeliveryId = ''
      let revokedDeliveryId = ''
      {
        const provided = new Map<string, unknown>()
        const disposers: Array<() => Promise<void> | void> = []
        const fakeCtx = {
          get: (k: string) => provided.get(k),
          provide: (k: string, v: unknown) => {
            provided.set(k, v)
          },
          effect: (fn: () => () => Promise<void> | void) => {
            disposers.push(fn())
          },
          logger: { warn: () => {} },
        } as unknown as Context

        applySessionPlugin(fakeCtx, { dbPath: ':memory:' })
        const reporterReg = provided.get('__conductableRecoveryGateReporterRegistry') as {
          registerOwner: (
            id: string,
            stages: readonly string[],
          ) => { start(s: string): void; complete(s: string, o: 'ready' | 'degraded' | 'failed'): void }
        }
        const extraProviderOwner = reporterReg.registerOwner('extra-provider', ['provider-register-fence'])
        applyOrganizationPlugin(fakeCtx, { dbPath: orgDbPath })
        applyMessagingPlugin(fakeCtx, { dbPath: msgDbPath, pollIntervalMs: 10, retryDelayMs: 60_000 })

        try {
          const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
          const access = provided.get(ACCESS_SERVICE_KEY) as AccessServiceHandle

          await gate.waitFor('identity-grants')
          await new Promise(r => setTimeout(r, 30))
          // Stage 3 is still held by extra-provider -> Stages 4 and 5 MUST remain pending.
          expect(gate.snapshot().stages.map(s => s.status)).toEqual([
            'ready',
            'ready',
            'running',
            'pending',
            'pending',
            'pending',
          ])

          // Release extra-provider -> aggregate Stage 3 completes -> Stages 4 and 5 complete.
          extraProviderOwner.start('provider-register-fence')
          extraProviderOwner.complete('provider-register-fence', 'ready')
          const stage5 = await gate.waitFor('outbox')
          expect(stage5.status).toBe('ready')
          expect(gate.snapshot().stages.map(s => s.status)).toEqual([
            'ready',
            'ready',
            'ready',
            'ready',
            'ready',
            'pending',
          ])

          const owner = unwrapOk(
            await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
          )
          unwrapOk(
            await owner.organization.command('commit', {
              requestId: asRequestId('w2-restore-org-setup'),
              changes: [
                { kind: 'createParticipant', id: 'p_keep', participantKind: 'agent', name: 'Keep' },
                { kind: 'createParticipant', id: 'p_drop', participantKind: 'agent', name: 'Drop' },
                {
                  kind: 'grantCapability',
                  id: 'g_keep',
                  principalId: 'p_keep',
                  capability: 'messaging.send',
                  scopeId: 'personal',
                },
                {
                  kind: 'grantCapability',
                  id: 'g_drop',
                  principalId: 'p_drop',
                  capability: 'messaging.send',
                  scopeId: 'personal',
                },
              ],
            }),
          )
          const bKeep = unwrapOk(
            await owner.organization.command('bindEndpoint', {
              requestId: asRequestId('w2-restore-bind-keep'),
              participantId: 'p_keep',
              endpointRef: 'demo:keep-1',
            }),
          )
          const bDrop = unwrapOk(
            await owner.organization.command('bindEndpoint', {
              requestId: asRequestId('w2-restore-bind-drop'),
              participantId: 'p_drop',
              endpointRef: 'demo:drop-1',
            }),
          )

          access.register('ingress', {
            id: 'test-ingress' as never,
            accepts: ['endpointBinding'],
            async verify(cred) {
              if (cred.kind !== 'endpointBinding') return undefined
              if (cred.token === 'tok-keep') return { endpointRef: 'demo:keep-1', epoch: bKeep.epoch }
              if (cred.token === 'tok-drop') return { endpointRef: 'demo:drop-1', epoch: bDrop.epoch }
              return undefined
            },
          })

          const keepClient = unwrapOk(
            await access.authenticate({ kind: 'endpointBinding', ingressId: 'test-ingress' as never, token: 'tok-keep' }),
          ).messaging
          const dropClient = unwrapOk(
            await access.authenticate({ kind: 'endpointBinding', ingressId: 'test-ingress' as never, token: 'tok-drop' }),
          ).messaging

          // No transport is registered in Boot 1, so both wakes persist in SQLite.
          activeDeliveryId = unwrapOk(
            await keepClient.command('send', {
              requestId: asRequestId('w2-restore-wake-keep'),
              to: 'owner',
              scopeId: 'personal',
              kind: 'direct',
              delivery: 'wake',
              content: [{ kind: 'text', text: 'unchanged active sender across restart' }],
            }),
          ).deliveryId
          revokedDeliveryId = unwrapOk(
            await dropClient.command('send', {
              requestId: asRequestId('w2-restore-wake-drop'),
              to: 'owner',
              scopeId: 'personal',
              kind: 'direct',
              delivery: 'wake',
              content: [{ kind: 'text', text: 'revoked sender across restart' }],
            }),
          ).deliveryId

          // Revoke p_drop's grant WITHOUT rotating its binding epoch before restart.
          unwrapOk(
            await owner.organization.command('commit', {
              requestId: asRequestId('w2-restore-revoke-drop'),
              changes: [{ kind: 'revokeGrant', grantId: 'g_drop' }],
            }),
          )
        } finally {
          for (const d of disposers) await d()
        }
      }

      // Reset next_attempt_at so both persisted wakes are immediately due on Boot 2.
      const patchDb = openMessagingDb(msgDbPath, 'WAL')
      patchDb.prepare(`UPDATE outbox SET next_attempt_at = 0`).run()
      patchDb.close()

      // Boot 2: reopen same SQLite files with ALL DEFAULTS (no lookupActiveBindings!) and a single transport.
      {
        const provided = new Map<string, unknown>()
        const disposers: Array<() => Promise<void> | void> = []
        const fakeCtx = {
          get: (k: string) => provided.get(k),
          provide: (k: string, v: unknown) => {
            provided.set(k, v)
          },
          effect: (fn: () => () => Promise<void> | void) => {
            disposers.push(fn())
          },
          logger: { warn: () => {} },
        } as unknown as Context

        applySessionPlugin(fakeCtx, { dbPath: ':memory:' })
        applyOrganizationPlugin(fakeCtx, { dbPath: orgDbPath })
        applyMessagingPlugin(fakeCtx, { dbPath: msgDbPath, pollIntervalMs: 10 })

        const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
        registry.register('wakeupPolicy', {
          id: 'test-no-cooldown',
          cooldownMs: 0,
          maxHops: 4,
          batchWindowMs: 2_000,
          perParticipantBudget: 100,
          budgetWindowMs: 60_000,
          queueWhenRunning: false,
        })
        const deliveredIds: string[] = []
        registry.register('endpoint', {
          id: 'demo',
          async deliver(_addr, outbound) {
            for (const m of outbound.members) deliveredIds.push(m.deliveryId)
            return outbound.members.map(m => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'delivered' as const, externalReceiptId: `boot2-${m.deliveryId}` },
            }))
          },
        })

        try {
          const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
          const access = provided.get(ACCESS_SERVICE_KEY) as AccessServiceHandle
          await gate.waitFor('outbox')
          const owner = unwrapOk(
            await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
          ).messaging
          let dropped = unwrapOk(await owner.query('delivery', { deliveryId: revokedDeliveryId }))
          for (let i = 0; i < 30; i += 1) {
            if (dropped.state === 'dead_letter' && deliveredIds.includes(activeDeliveryId)) break
            await new Promise(r => setTimeout(r, 20))
            dropped = unwrapOk(await owner.query('delivery', { deliveryId: revokedDeliveryId }))
          }
          // Unchanged active sender (p_keep) is delivered via real bind_<UUID> resolution!
          expect(deliveredIds).toEqual([activeDeliveryId])
          expect(unwrapOk(await owner.query('delivery', { deliveryId: activeDeliveryId })).state).toBe('delivered')
          // Revoked sender (p_drop, unchanged epoch) is dead_lettered with 0 transport calls!
          expect(dropped.state).toBe('dead_letter')
          expect(dropped.lastError?.message).toContain('sender-authority-revoked')
        } finally {
          for (const d of disposers) await d()
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('holds Stage 4 and outbox until provider discover() resolves (or records degraded on failure) and fails Stage 1 closed on messaging migration error', async () => {
    // Part A: held provider discover() keeps Stage 4 running and Stage 5 (outbox) pending until resolved.
    {
      const provided = new Map<string, unknown>()
      const disposers: Array<() => Promise<void> | void> = []
      const fakeCtx = {
        get: (k: string) => provided.get(k),
        provide: (k: string, v: unknown) => {
          provided.set(k, v)
        },
        effect: (fn: () => () => Promise<void> | void) => {
          disposers.push(fn())
        },
        logger: { warn: () => {} },
      } as unknown as Context

      applySessionPlugin(fakeCtx, { dbPath: ':memory:' })
      const sessionReg = provided.get(SESSION_SERVICE_KEY) as SessionRegistryV1
      let releaseDiscoverA!: () => void
      const discoverGateA = new Promise<void>(resolve => {
        releaseDiscoverA = resolve
      })
      let discoverAEntered = false
      const disposeA = sessionReg.register('provider', {
        id: asProviderInstanceId('fake-held-prov'),
        apiRange: '^1.0.0',
        namespace: 'test',
        capabilities: [],
        implementation: {
          describe: () => ({ id: asProviderInstanceId('fake-held-prov'), name: 'FakeA', version: '1.0.0' }),
          capabilities: () => [],
          async discover() {
            discoverAEntered = true
            await discoverGateA
            return { items: [] }
          },
          async snapshot() {
            throw new Error('unused')
          },
          async create() {
            throw new Error('unused')
          },
          async execute() {
            throw new Error('unused')
          },
          subscribe: () => () => {},
        } as never,
      })

      applyOrganizationPlugin(fakeCtx, { dbPath: ':memory:' })
      applyMessagingPlugin(fakeCtx, { dbPath: ':memory:', pollIntervalMs: 10 })

      try {
        const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
        await gate.waitFor('provider-register-fence')
        await new Promise(r => setTimeout(r, 30))
        expect(discoverAEntered).toBe(true)
        // Stage 4 MUST still be running and Stage 5 (outbox) MUST still be pending while A is held.
        expect(gate.snapshot().stages.map(s => s.status)).toEqual([
          'ready',
          'ready',
          'ready',
          'running',
          'pending',
          'pending',
        ])

        // Replace A under the SAME ID with B (held) AND register a second provider C under a DISTINCT ID (held).
        disposeA()
        let releaseDiscoverB!: () => void
        const discoverGateB = new Promise<void>(resolve => {
          releaseDiscoverB = resolve
        })
        let discoverBEntered = false
        sessionReg.register('provider', {
          id: asProviderInstanceId('fake-held-prov'),
          apiRange: '^1.0.0',
          namespace: 'test',
          capabilities: [],
          implementation: {
            describe: () => ({ id: asProviderInstanceId('fake-held-prov'), name: 'FakeB', version: '1.0.0' }),
            capabilities: () => [],
            async discover() {
              discoverBEntered = true
              await discoverGateB
              return { items: [] }
            },
            async snapshot() {
              throw new Error('unused')
            },
            async create() {
              throw new Error('unused')
            },
            async execute() {
              throw new Error('unused')
            },
            subscribe: () => () => {},
          } as never,
        })

        let releaseDiscoverC!: () => void
        const discoverGateC = new Promise<void>(resolve => {
          releaseDiscoverC = resolve
        })
        let discoverCEntered = false
        sessionReg.register('provider', {
          id: asProviderInstanceId('fake-second-prov'),
          apiRange: '^1.0.0',
          namespace: 'test',
          capabilities: [],
          implementation: {
            describe: () => ({ id: asProviderInstanceId('fake-second-prov'), name: 'FakeC', version: '1.0.0' }),
            capabilities: () => [],
            async discover() {
              discoverCEntered = true
              await discoverGateC
              return { items: [] }
            },
            async snapshot() {
              throw new Error('unused')
            },
            async create() {
              throw new Error('unused')
            },
            async execute() {
              throw new Error('unused')
            },
            subscribe: () => () => {},
          } as never,
        })

        // Release ONLY A: Stage 4 and outbox MUST stay pending while B and C are still held.
        releaseDiscoverA()
        await new Promise(r => setTimeout(r, 30))
        expect(discoverBEntered).toBe(true)
        expect(discoverCEntered).toBe(true)
        expect(gate.snapshot().stages.map(s => s.status)).toEqual([
          'ready',
          'ready',
          'ready',
          'running',
          'pending',
          'pending',
        ])

        // Release B: Stage 4 and outbox MUST STILL stay pending while C is held.
        releaseDiscoverB()
        await new Promise(r => setTimeout(r, 30))
        expect(gate.snapshot().stages.map(s => s.status)).toEqual([
          'ready',
          'ready',
          'ready',
          'running',
          'pending',
          'pending',
        ])

        // Release C: all current provider epochs settled -> Stage 4 and Stage 5 (outbox) become ready.
        releaseDiscoverC()
        const stage5 = await gate.waitFor('outbox')
        expect(stage5.status).toBe('ready')
        expect(gate.snapshot().stages[3]?.status).toBe('ready')
      } finally {
        for (const d of disposers) await d()
      }
    }

    // Part A2: reverse-order replacement where disposed provider A NEVER settles and replacement B
    // finishes -> Stage 4 and outbox complete promptly without waiting on obsolete A.
    {
      const provided = new Map<string, unknown>()
      const disposers: Array<() => Promise<void> | void> = []
      const fakeCtx = {
        get: (k: string) => provided.get(k),
        provide: (k: string, v: unknown) => {
          provided.set(k, v)
        },
        effect: (fn: () => () => Promise<void> | void) => {
          disposers.push(fn())
        },
        logger: { warn: () => {} },
      } as unknown as Context

      applySessionPlugin(fakeCtx, { dbPath: ':memory:' })
      const sessionReg = provided.get(SESSION_SERVICE_KEY) as SessionRegistryV1
      const neverSettling = new Promise<void>(() => {})
      const disposeA = sessionReg.register('provider', {
        id: asProviderInstanceId('fake-reverse-prov'),
        apiRange: '^1.0.0',
        namespace: 'test',
        capabilities: [],
        implementation: {
          describe: () => ({ id: asProviderInstanceId('fake-reverse-prov'), name: 'NeverA', version: '1.0.0' }),
          capabilities: () => [],
          async discover() {
            await neverSettling
            return { items: [] }
          },
          async snapshot() {
            throw new Error('unused')
          },
          async create() {
            throw new Error('unused')
          },
          async execute() {
            throw new Error('unused')
          },
          subscribe: () => () => {},
        } as never,
      })

      applyOrganizationPlugin(fakeCtx, { dbPath: ':memory:' })
      applyMessagingPlugin(fakeCtx, { dbPath: ':memory:', pollIntervalMs: 10 })

      try {
        const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
        await gate.waitFor('provider-register-fence')
        await new Promise(r => setTimeout(r, 20))
        expect(gate.snapshot().stages[3]?.status).toBe('running')

        // Dispose A (whose promise NEVER settles) and register B under the same ID with a 20ms timer
        // plus an explicit reconcileProvider() call (proving no event-loop starvation!).
        disposeA()
        const idB = asProviderInstanceId('fake-reverse-prov')
        sessionReg.register('provider', {
          id: idB,
          apiRange: '^1.0.0',
          namespace: 'test',
          capabilities: [],
          implementation: {
            describe: () => ({ id: idB, name: 'TimerB', version: '1.0.0' }),
            capabilities: () => [],
            async discover() {
              await new Promise(r => setTimeout(r, 20))
              return { items: [] }
            },
            async snapshot() {
              throw new Error('unused')
            },
            async create() {
              throw new Error('unused')
            },
            async execute() {
              throw new Error('unused')
            },
            subscribe: () => () => {},
          } as never,
        })
        const explicitReconcile = (
          sessionReg as unknown as { reconcileProvider(id: typeof idB): Promise<void> }
        ).reconcileProvider(idB)

        await explicitReconcile
        const stage5 = await gate.waitFor('outbox')
        expect(stage5.status).toBe('ready')
        expect(gate.snapshot().stages[3]?.status).toBe('ready')
      } finally {
        for (const d of disposers) await d()
      }
    }

    // Part A3: held restoreOwnership blocks both discover() and Stage 5 even if provider.resyncRequired
    // is emitted or reconcileProvider() is called during Stage 4.
    {
      const sessDir = mkdtempSync(join(tmpdir(), 'conductable-restore-prereq-'))
      const sessDbPath = join(sessDir, 'session.sqlite')
      const provId = asProviderInstanceId('fake-restore-prov')
      try {
        // Boot 1: seed a managed session into file-backed SQLite.
        {
          const provided = new Map<string, unknown>()
          const disposers: Array<() => Promise<void> | void> = []
          const fakeCtx = {
            get: (k: string) => provided.get(k),
            provide: (k: string, v: unknown) => {
              provided.set(k, v)
            },
            effect: (fn: () => () => Promise<void> | void) => {
              disposers.push(fn())
            },
            logger: { warn: () => {} },
          } as unknown as Context
          applySessionPlugin(fakeCtx, { dbPath: sessDbPath, allowStandaloneRecovery: true })
          const sessionReg = provided.get(SESSION_SERVICE_KEY) as SessionRegistryV1
          sessionReg.register('provider', {
            id: provId,
            apiRange: '^1.0.0',
            namespace: 'test',
            capabilities: ['session.create', 'session.createEmpty'],
            implementation: {
              describe: () => ({ id: provId, name: 'RestoreProv', version: '1.0.0', supportedCapabilities: ['session.create', 'session.createEmpty'] }),
              capabilities: () => ['session.create', 'session.createEmpty'],
              async discover() {
                return {
                  items: [
                    {
                      ref: {
                        id: 'sess_restore_1',
                        providerInstanceId: provId,
                        nativeId: 'native_restore_1',
                      },
                      ownership: 'managed',
                      state: 'idle',
                      nativeState: 'idle',
                      capabilities: [],
                      pendingRequests: [],
                      observedAt: new Date().toISOString(),
                      updatedAt: new Date().toISOString(),
                    },
                  ],
                }
              },
              async snapshot(ref: unknown) {
                return {
                  ref,
                  state: 'idle',
                  ownership: 'managed',
                  nativeState: 'idle',
                  capabilities: [],
                  updatedAt: new Date().toISOString(),
                }
              },
              async create() {
                throw new Error('unused')
              },
              async execute() {
                throw new Error('unused')
              },
              subscribe: () => () => {},
            } as never,
          })
          try {
            await (
              sessionReg as unknown as { reconcileProvider(id: typeof provId): Promise<void> }
            ).reconcileProvider(provId)
          } finally {
            for (const d of disposers) await d()
          }
        }

        // Boot 2: reopen with session + organization + messaging and hold restoreOwnership.
        {
          const provided = new Map<string, unknown>()
          const disposers: Array<() => Promise<void> | void> = []
          const fakeCtx = {
            get: (k: string) => provided.get(k),
            provide: (k: string, v: unknown) => {
              provided.set(k, v)
            },
            effect: (fn: () => () => Promise<void> | void) => {
              disposers.push(fn())
            },
            logger: { warn: () => {} },
          } as unknown as Context

          applySessionPlugin(fakeCtx, { dbPath: sessDbPath })
          const sessionReg = provided.get(SESSION_SERVICE_KEY) as SessionRegistryV1
          let releaseRestore!: () => void
          const restoreGate = new Promise<void>(resolve => {
            releaseRestore = resolve
          })
          let restoreCalls = 0
          let discoverCalls = 0
          let emitProviderEvent: ((ev: unknown) => void) | undefined
          sessionReg.register('provider', {
            id: provId,
            apiRange: '^1.0.0',
            namespace: 'test',
            capabilities: ['session.create', 'session.createEmpty'],
            implementation: {
              describe: () => ({ id: provId, name: 'RestoreProv', version: '1.0.0', supportedCapabilities: ['session.create', 'session.createEmpty'] }),
              capabilities: () => ['session.create', 'session.createEmpty'],
              async restoreOwnership(this: { capabilities(): string[] }) {
                // Exercise receiver (`this`) binding AND synchronous reentrant resync emission.
                expect(this.capabilities()).toEqual(['session.create', 'session.createEmpty'])
                restoreCalls += 1
                emitProviderEvent?.({
                  kind: 'provider.resyncRequired',
                  providerInstanceId: provId,
                  generation: 1,
                  sequence: 0,
                  occurredAt: new Date().toISOString(),
                  source: 'provider',
                  confidence: 'authoritative',
                  reason: 'sync-reentrant-during-restore',
                })
                await restoreGate
              },
              async discover() {
                discoverCalls += 1
                return { items: [] }
              },
              async snapshot() {
                throw new Error('unused')
              },
              async create() {
                throw new Error('unused')
              },
              async execute() {
                throw new Error('unused')
              },
              subscribe: (listener: (ev: unknown) => void) => {
                emitProviderEvent = listener
                return () => {
                  emitProviderEvent = undefined
                }
              },
            } as never,
          })

          applyOrganizationPlugin(fakeCtx, { dbPath: ':memory:' })
          applyMessagingPlugin(fakeCtx, { dbPath: ':memory:', pollIntervalMs: 10 })

          try {
            const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
            await gate.waitFor('provider-register-fence')
            await new Promise(r => setTimeout(r, 25))
            expect(restoreCalls).toBe(1)
            expect(discoverCalls).toBe(0)
            expect(gate.snapshot().stages[3]?.status).toBe('running')
            expect(gate.snapshot().stages[4]?.status).toBe('pending')

            // Emit provider.resyncRequired AND invoke explicit reconcileProvider() while restore is held:
            // neither may bypass restoreOwnership to call discover() or release Stage 5!
            emitProviderEvent?.({
              kind: 'provider.resyncRequired',
              providerInstanceId: provId,
              generation: 1,
              sequence: 1,
              occurredAt: new Date().toISOString(),
              source: 'provider',
              confidence: 'authoritative',
              reason: 'test-resync-during-restore',
            })
            const explicitP = (
              sessionReg as unknown as { reconcileProvider(id: typeof provId): Promise<void> }
            ).reconcileProvider(provId)
            await new Promise(r => setTimeout(r, 30))
            expect(restoreCalls).toBe(1)
            expect(discoverCalls).toBe(0)
            expect(gate.snapshot().stages[3]?.status).toBe('running')
            expect(gate.snapshot().stages[4]?.status).toBe('pending')

            // Release restoreOwnership -> discover() runs and Stage 4 + outbox become ready.
            releaseRestore()
            await explicitP
            const stage5 = await gate.waitFor('outbox')
            expect(stage5.status).toBe('ready')
            expect(discoverCalls).toBeGreaterThanOrEqual(1)
            expect(gate.snapshot().stages[3]?.status).toBe('ready')
          } finally {
            for (const d of disposers) await d()
          }
        }
      } finally {
        rmSync(sessDir, { recursive: true, force: true })
      }
    }

    // Part B: failing provider discover() marks Stage 4 degraded and lets Stage 5 proceed.
    {
      const provided = new Map<string, unknown>()
      const disposers: Array<() => Promise<void> | void> = []
      const fakeCtx = {
        get: (k: string) => provided.get(k),
        provide: (k: string, v: unknown) => {
          provided.set(k, v)
        },
        effect: (fn: () => () => Promise<void> | void) => {
          disposers.push(fn())
        },
        logger: { warn: () => {} },
      } as unknown as Context

      applySessionPlugin(fakeCtx, { dbPath: ':memory:' })
      const sessionReg = provided.get(SESSION_SERVICE_KEY) as SessionRegistryV1
      sessionReg.register('provider', {
        id: asProviderInstanceId('fake-failing-prov'),
        apiRange: '^1.0.0',
        namespace: 'test',
        capabilities: [],
        implementation: {
          describe: () => ({ id: asProviderInstanceId('fake-failing-prov'), name: 'FakeFail', version: '1.0.0' }),
          capabilities: () => [],
          async discover() {
            throw new Error('simulated provider discovery failure')
          },
          async snapshot() {
            throw new Error('unused')
          },
          async create() {
            throw new Error('unused')
          },
          async execute() {
            throw new Error('unused')
          },
          subscribe: () => () => {},
        } as never,
      })

      applyOrganizationPlugin(fakeCtx, { dbPath: ':memory:' })
      applyMessagingPlugin(fakeCtx, { dbPath: ':memory:', pollIntervalMs: 10 })

      try {
        const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
        const stage5 = await gate.waitFor('outbox')
        expect(stage5.status).toBe('ready')
        expect(gate.snapshot().stages[3]?.status).toBe('degraded')
      } finally {
        for (const d of disposers) await d()
      }
    }

    // Part C: messaging DB with PRAGMA user_version = 999 fails Stage 1 closed and keeps Stages 2–6 pending.
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-bad-schema-'))
    const badDbPath = join(dir, 'bad-messaging.sqlite')
    try {
      const seed = new DatabaseSync(badDbPath)
      seed.exec('PRAGMA user_version = 999;')
      seed.close()

      const provided = new Map<string, unknown>()
      const disposers: Array<() => Promise<void> | void> = []
      const fakeCtx = {
        get: (k: string) => provided.get(k),
        provide: (k: string, v: unknown) => {
          provided.set(k, v)
        },
        effect: (fn: () => () => Promise<void> | void) => {
          disposers.push(fn())
        },
        logger: { warn: () => {} },
      } as unknown as Context

      applySessionPlugin(fakeCtx, { dbPath: ':memory:' })
      applyOrganizationPlugin(fakeCtx, { dbPath: ':memory:' })
      expect(() => applyMessagingPlugin(fakeCtx, { dbPath: badDbPath })).toThrow()

      try {
        const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
        await new Promise(r => setTimeout(r, 30))
        expect(gate.snapshot().stages.map(s => s.status)).toEqual([
          'failed',
          'pending',
          'pending',
          'pending',
          'pending',
          'pending',
        ])
      } finally {
        for (const d of disposers) await d()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('MSG-02: wakeup budget exhaustion surfaces structured ConductableErrorV1, cooldown defers without drop, and hop limit dead-letters with structured reason', async () => {
    const result = await verifyMsg02WakeupControls()
    expect(result).toEqual({ cooldownVerified: true, hopLimitVerified: true, budgetVerified: true })
  })

  it('MSG-02 regressions: per-member batch suppression (same & mixed scope), throwing observer isolation, and IN_DOUBT restore across DB reopen', async () => {
    // Part A: Same-scope batch + mixed-scope batch (including primary filtered out by revalidateSender)
    {
      let now = 200_000
      const wakeupErrors: Array<{ deliveryId: string; error: { code: string; message: string; detail?: Record<string, unknown> } }> = []
      let dropPrimaryId: string | undefined
      const db = openMessagingDb(':memory:')
      const repo = new MessagingRepository(db, () => now)
      const runtime = createMessagingRuntime({
        repository: repo,
        clock: () => now,
        resolveAddress: async p => ({ providerId: 'fake-ep', accountId: p }),
        revalidateSender: msgs => new Set(msgs.filter(m => m.id !== dropPrimaryId).map(m => m.id)),
        onWakeupError: (deliveryId, error) => {
          wakeupErrors.push({ deliveryId, error })
        },
      })
      const access = createTestAccessService()
      access.register('view', runtime.viewProvider)
      const disposeEp = runtime.registry.register('endpoint', {
        id: 'fake-ep',
        async deliver(_addr, outbound) {
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const disposePolicy = runtime.registry.register('wakeupPolicy', {
        id: 'msg02-batch',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 1,
        budgetWindowMs: 60_000,
        queueWhenRunning: true,
      })
      try {
        const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
        // Exhaust budget of 1
        unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('reg-b-seed'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'seed' }],
            delivery: 'wake',
          }),
        )
        expect(await runtime.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })

        // Same-scope batch: both members notify onWakeupError and persist personal scopeId
        now = 210_000
        const s1 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('reg-same-1'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'same-1' }],
            delivery: 'batch',
          }),
        )
        const s2 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('reg-same-2'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'same-2' }],
            delivery: 'batch',
          }),
        )
        const oSame = await runtime.worker.processOnce()
        expect(oSame).toMatchObject({
          kind: 'delivered',
          wake: false,
          error: { code: 'UNAVAILABLE', detail: { reason: 'wakeup-budget-exhausted', scopeId: 'personal', retryAfterMs: 50_000 } },
        })
        expect(wakeupErrors.map(e => e.deliveryId).sort()).toEqual([s1.deliveryId, s2.deliveryId].sort())

        // Mixed-scope batch where both survive: each delivery persists & notifies its own scopeId
        wakeupErrors.length = 0
        now = 215_000
        const m1 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('reg-mix-1'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'mix-personal' }],
            delivery: 'batch',
            priority: 2,
          }),
        )
        const m2 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('reg-mix-2'),
            to: 'owner',
            scopeId: 'team-alpha',
            kind: 'direct',
            content: [{ kind: 'text', text: 'mix-team' }],
            delivery: 'batch',
            priority: 1,
          }),
        )
        const oMix = await runtime.worker.processOnce()
        expect(oMix).toMatchObject({
          kind: 'delivered',
          deliveryId: m1.deliveryId,
          wake: false,
          error: { code: 'UNAVAILABLE', detail: { scopeId: 'personal', retryAfterMs: 45_000 } },
        })
        expect(unwrapOk(await owner.query('delivery', { deliveryId: m1.deliveryId })).lastError).toMatchObject({
          code: 'UNAVAILABLE',
          detail: { scopeId: 'personal', retryAfterMs: 45_000 },
        })
        expect(unwrapOk(await owner.query('delivery', { deliveryId: m2.deliveryId })).lastError).toMatchObject({
          code: 'UNAVAILABLE',
          detail: { scopeId: 'team-alpha', retryAfterMs: 45_000 },
        })
        expect(wakeupErrors).toEqual([
          { deliveryId: m1.deliveryId, error: expect.objectContaining({ detail: expect.objectContaining({ scopeId: 'personal' }) }) },
          { deliveryId: m2.deliveryId, error: expect.objectContaining({ detail: expect.objectContaining({ scopeId: 'team-alpha' }) }) },
        ])

        // Mixed-scope batch where primary is filtered out by revalidateSender: outcome error matches surviving member's scope
        wakeupErrors.length = 0
        now = 220_000
        const f1 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('reg-filt-1'),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'filt-drop' }],
            delivery: 'batch',
            priority: 2,
          }),
        )
        const f2 = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId('reg-filt-2'),
            to: 'owner',
            scopeId: 'team-beta',
            kind: 'direct',
            content: [{ kind: 'text', text: 'filt-keep' }],
            delivery: 'batch',
            priority: 1,
          }),
        )
        dropPrimaryId = f1.messageId
        const oFilt = await runtime.worker.processOnce()
        expect(oFilt).toMatchObject({
          kind: 'delivered',
          deliveryId: f2.deliveryId,
          wake: false,
          error: { code: 'UNAVAILABLE', detail: { scopeId: 'team-beta', retryAfterMs: 40_000 } },
        })
        expect(wakeupErrors).toHaveLength(1)
        expect(wakeupErrors[0]?.deliveryId).toBe(f2.deliveryId)
      } finally {
        disposePolicy()
        disposeEp()
        db.close()
      }
    }

    // Part B: Sync-throwing and async-rejecting onWakeupError observers are both isolated without unhandled rejections
    for (const mode of ['sync', 'async'] as const) {
      let now = 300_000
      let deliverCalls = 0
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason)
      }
      process.on('unhandledRejection', onUnhandled)
      const { db, access, runtime } = setupStandaloneMessaging({
        clock: () => now,
        resolveAddress: async p => ({ providerId: 'fake-ep', accountId: p }),
        onWakeupError:
          mode === 'sync'
            ? () => {
                throw new Error('observer-boom-sync')
              }
            : (async () => {
                throw new Error('observer-boom-async')
              }) as unknown as () => void,
      })
      const disposeEp = runtime.registry.register('endpoint', {
        id: 'fake-ep',
        async deliver(_addr, outbound) {
          deliverCalls += 1
          return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const disposePolicy = runtime.registry.register('wakeupPolicy', {
        id: `msg02-throw-${mode}`,
        maxHops: 1,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 0,
        budgetWindowMs: 60_000,
        queueWhenRunning: true,
      })
      try {
        const owner = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
        const bud = unwrapOk(
          await owner.command('send', {
            requestId: asRequestId(`reg-throw-budget-${mode}`),
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: `budget with ${mode} throwing observer` }],
            delivery: 'wake',
          }),
        )
        const oBud = await runtime.worker.processOnce()
        expect(deliverCalls).toBe(1)
        expect(oBud).toMatchObject({
          kind: 'delivered',
          deliveryId: bud.deliveryId,
          wake: false,
          error: { code: 'UNAVAILABLE', detail: { reason: 'wakeup-budget-exhausted', budget: 0 } },
        })

        runtime.setTurnTrigger('owner', { deliveryId: bud.deliveryId, hopCount: 0 })
        const hop = unwrapOk(
          await owner.command('reply', {
            requestId: asRequestId(`reg-throw-hop-${mode}`),
            replyTo: bud.messageId,
            content: [{ kind: 'text', text: `hop with ${mode} throwing observer` }],
          }),
        )
        runtime.clearTurnTrigger('owner')
        const oHop = await runtime.worker.processOnce()
        expect(oHop).toMatchObject({
          kind: 'dead_letter',
          deliveryId: hop.deliveryId,
          errorCode: 'hop-limit-exceeded:1>=1',
          error: { code: 'FORBIDDEN', detail: { reason: 'hop-limit-exceeded', hopCount: 1, maxHops: 1 } },
        })
        await new Promise(r => setImmediate(r))
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
        disposePolicy()
        disposeEp()
        db.close()
      }
    }

    // Part C: Suppressed wake -> empty receipt list -> IN_DOUBT keeps uncertain transport error -> DB reopen + reconcile restores suppression error
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-indoubt-suppress-'))
    const dbPath = join(dir, 'messaging.sqlite')
    try {
      let now = 400_000
      let deliveryId: string
      const expectedError = {
        code: 'UNAVAILABLE',
        message: 'wakeup budget exhausted',
        detail: {
          reason: 'wakeup-budget-exhausted',
          participantId: 'owner',
          scopeId: 'personal',
          budget: 1,
          recentWakeCount: 1,
          budgetWindowMs: 60_000,
          retryAfterMs: 50_000,
        },
      }
      {
        const db1 = openMessagingDb(dbPath)
        const repo1 = new MessagingRepository(db1, () => now)
        const rt1 = createMessagingRuntime({
          repository: repo1,
          clock: () => now,
          resolveAddress: async p => ({ providerId: 'fake-ep', accountId: p }),
        })
        const access1 = createTestAccessService()
        access1.register('view', rt1.viewProvider)
        let returnEmpty = false
        const dEp1 = rt1.registry.register('endpoint', {
          id: 'fake-ep',
          async deliver(_addr, outbound) {
            if (returnEmpty) return []
            return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
          },
        })
        const dPol1 = rt1.registry.register('wakeupPolicy', {
          id: 'msg02-reconcile',
          maxHops: 4,
          cooldownMs: 0,
          batchWindowMs: 0,
          perParticipantBudget: 1,
          budgetWindowMs: 60_000,
          queueWhenRunning: true,
        })
        try {
          const owner1 = unwrapOk(await access1.authenticate(OWNER_CRED)).messaging
          unwrapOk(
            await owner1.command('send', {
              requestId: asRequestId('reg-rec-seed'),
              to: 'owner',
              scopeId: 'personal',
              kind: 'direct',
              content: [{ kind: 'text', text: 'seed' }],
              delivery: 'wake',
            }),
          )
          expect(await rt1.worker.processOnce()).toMatchObject({ kind: 'delivered', wake: true })

          now = 410_000
          returnEmpty = true
          const suppressed = unwrapOk(
            await owner1.command('send', {
              requestId: asRequestId('reg-rec-suppressed'),
              to: 'owner',
              scopeId: 'personal',
              kind: 'direct',
              content: [{ kind: 'text', text: 'suppressed in-doubt' }],
              delivery: 'wake',
            }),
          )
          deliveryId = suppressed.deliveryId
          expect(await rt1.worker.processOnce()).toEqual({
            kind: 'in_doubt',
            deliveryId,
            reason: 'missing-member-receipt',
          })
          // While IN_DOUBT, the uncertain transport outcome stays visible
          const inDoubtStatus = unwrapOk(await owner1.query('delivery', { deliveryId }))
          expect(inDoubtStatus.state).toBe('IN_DOUBT')
          expect(inDoubtStatus.lastError).toMatchObject({ message: 'missing-member-receipt' })
        } finally {
          dPol1()
          dEp1()
          db1.close()
        }
      }

      // Reopen DB from disk and reconcile: confirmed delivery restores structured wakeup-budget-exhausted error
      const reconciledErrors: Array<{ deliveryId: string; error: unknown }> = []
      const db2 = openMessagingDb(dbPath)
      const repo2 = new MessagingRepository(db2, () => now)
      const rt2 = createMessagingRuntime({
        repository: repo2,
        clock: () => now,
        resolveAddress: async p => ({ providerId: 'fake-ep', accountId: p }),
        onWakeupError: (id, err) => {
          reconciledErrors.push({ deliveryId: id, error: err })
        },
      })
      const access2 = createTestAccessService()
      access2.register('view', rt2.viewProvider)
      const dEp2 = rt2.registry.register('endpoint', {
        id: 'fake-ep',
        async deliver() {
          return []
        },
        async reconcile() {
          return { kind: 'delivered' as const, externalReceiptId: 'ext-reconciled' }
        },
      })
      try {
        expect(await rt2.worker.reconcileInDoubt()).toBe(1)
        const owner2 = unwrapOk(await access2.authenticate(OWNER_CRED)).messaging
        const finalStatus = unwrapOk(await owner2.query('delivery', { deliveryId }))
        expect(finalStatus.state).toBe('delivered')
        expect(finalStatus.lastError).toEqual(expectedError)
        expect(reconciledErrors).toEqual([{ deliveryId, error: expectedError }])
      } finally {
        dEp2()
        db2.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // Part D: Unsuppressed transport returning an envelope-shaped JSON in_doubt reason keeps original reason visible while IN_DOUBT,
    // and clears lastError without invoking onWakeupError after DB reopen + confirmed reconciliation.
    const dirSpoof = mkdtempSync(join(tmpdir(), 'conductable-msg-indoubt-spoof-'))
    const dbSpoofPath = join(dirSpoof, 'messaging.sqlite')
    try {
      const now = 500_000
      const spoofedReason = JSON.stringify({
        __inDoubt: true,
        reason: 'uncertain',
        suppressedError: { code: 'UNAVAILABLE', message: 'no suppression' },
      })
      let spoofDeliveryId: string
      {
        const db1 = openMessagingDb(dbSpoofPath)
        const repo1 = new MessagingRepository(db1, () => now)
        const rt1 = createMessagingRuntime({
          repository: repo1,
          clock: () => now,
          resolveAddress: async p => ({ providerId: 'fake-ep', accountId: p }),
        })
        const access1 = createTestAccessService()
        access1.register('view', rt1.viewProvider)
        const dEp1 = rt1.registry.register('endpoint', {
          id: 'fake-ep',
          async deliver(_addr, outbound) {
            return outbound.members.map(m => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'in_doubt' as const, reason: spoofedReason },
            }))
          },
        })
        const dPol1 = rt1.registry.register('wakeupPolicy', {
          id: 'msg02-spoof-budget',
          maxHops: 4,
          cooldownMs: 0,
          batchWindowMs: 0,
          perParticipantBudget: 3,
          budgetWindowMs: 60_000,
          queueWhenRunning: true,
        })
        try {
          const owner1 = unwrapOk(await access1.authenticate(OWNER_CRED)).messaging
          const sent = unwrapOk(
            await owner1.command('send', {
              requestId: asRequestId('reg-spoof-indoubt'),
              to: 'owner',
              scopeId: 'personal',
              kind: 'direct',
              content: [{ kind: 'text', text: 'unsuppressed spoofed reason' }],
              delivery: 'wake',
            }),
          )
          spoofDeliveryId = sent.deliveryId
          expect(await rt1.worker.processOnce()).toEqual({
            kind: 'in_doubt',
            deliveryId: spoofDeliveryId,
            reason: spoofedReason,
          })
          const inDoubt = unwrapOk(await owner1.query('delivery', { deliveryId: spoofDeliveryId }))
          expect(inDoubt.state).toBe('IN_DOUBT')
          expect(inDoubt.lastError).toEqual({ code: 'UNAVAILABLE', message: spoofedReason })
        } finally {
          dPol1()
          dEp1()
          db1.close()
        }
      }

      const spoofCallbacks: unknown[] = []
      const db2 = openMessagingDb(dbSpoofPath)
      const repo2 = new MessagingRepository(db2, () => now)
      const rt2 = createMessagingRuntime({
        repository: repo2,
        clock: () => now,
        resolveAddress: async p => ({ providerId: 'fake-ep', accountId: p }),
        onWakeupError: (id, err) => {
          spoofCallbacks.push({ id, err })
        },
      })
      const access2 = createTestAccessService()
      access2.register('view', rt2.viewProvider)
      const dEp2 = rt2.registry.register('endpoint', {
        id: 'fake-ep',
        async deliver() {
          return []
        },
        async reconcile() {
          return { kind: 'delivered' as const, externalReceiptId: 'ext-spoof-ok' }
        },
      })
      try {
        expect(await rt2.worker.reconcileInDoubt()).toBe(1)
        const owner2 = unwrapOk(await access2.authenticate(OWNER_CRED)).messaging
        const finalStatus = unwrapOk(await owner2.query('delivery', { deliveryId: spoofDeliveryId }))
        expect(finalStatus.state).toBe('delivered')
        expect(finalStatus.lastError).toBeUndefined()
        expect(spoofCallbacks).toEqual([])
      } finally {
        dEp2()
        db2.close()
      }
    } finally {
      rmSync(dirSpoof, { recursive: true, force: true })
    }
  })
})
