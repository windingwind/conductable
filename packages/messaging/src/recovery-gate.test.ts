import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { openMessagingDb } from './infra/sqlite.js'
import { ACCESS_SERVICE_KEY, type AccessPrincipalV1, type AccessServiceV1 } from '@conductable/api-v1/access'
import { asRequestId } from '@conductable/api-v1/common'
import {
  MESSAGING_SERVICE_KEY,
  type MessagingClientV1,
  type MessagingRegistryV1,
} from '@conductable/api-v1/messaging'
import {
  RECOVERY_GATE_SERVICE_KEY,
  RESTART_RECOVERY_STAGES,
  type RecoveryGateObserverV1,
  type RecoveryStageRecordV1,
  type RecoveryStageStatusV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'
import { apply as applyMessaging } from './index.js'

function createFakeGateObserver() {
  const resolvers = new Map<RestartRecoveryStageV1, (rec: RecoveryStageRecordV1) => void>()
  const settled = new Map<RestartRecoveryStageV1, RecoveryStageRecordV1>()
  const promises = new Map<RestartRecoveryStageV1, Promise<RecoveryStageRecordV1>>()
  const ensureStage = (stage: RestartRecoveryStageV1) => {
    if (!promises.has(stage)) {
      promises.set(
        stage,
        new Promise<RecoveryStageRecordV1>((resolve) => {
          resolvers.set(stage, (rec) => {
            settled.set(stage, rec)
            resolve(rec)
          })
        }),
      )
    }
    return promises.get(stage)!
  }
  const observer: RecoveryGateObserverV1 = {
    snapshot: () => ({
      stages: RESTART_RECOVERY_STAGES.map((stage) =>
        settled.get(stage) ?? {
          stage,
          status: 'pending' as RecoveryStageStatusV1,
          startSeq: null,
          completeSeq: null,
          startedAt: null,
          completedAt: null,
        },
      ),
      transitions: [],
    }),
    waitFor: async (stage: RestartRecoveryStageV1, options) => {
      const existing = settled.get(stage)
      if (existing) return existing
      const p = ensureStage(stage)
      return await new Promise<RecoveryStageRecordV1>((resolve, reject) => {
        const onAbort = () => reject(new Error('aborted'))
        options?.signal?.addEventListener('abort', onAbort, { once: true })
        void p.then((rec) => {
          options?.signal?.removeEventListener('abort', onAbort)
          resolve(rec)
        })
      })
    },
    subscribe: () => () => {},
  }
  const releaseStage = (
    stage: RestartRecoveryStageV1,
    status: 'ready' | 'degraded' | 'failed',
  ) => {
    ensureStage(stage)
    resolvers.get(stage)?.({
      stage,
      status,
      startSeq: 7,
      completeSeq: 8,
      startedAt: '2027-01-01T00:00:00.000Z' as RecoveryStageRecordV1['startedAt'],
      completedAt: '2027-01-01T00:00:00.000Z' as RecoveryStageRecordV1['completedAt'],
    })
  }
  return {
    observer,
    releaseStage4: (status: 'ready' | 'degraded' | 'failed') =>
      releaseStage('native-snapshot-reconcile', status),
    releaseStage5: (status: 'ready' | 'failed') => releaseStage('outbox', status),
  }
}

function createMinimalAccess(): {
  readonly access: AccessServiceV1
  readonly openOwnerMessagingView: () => MessagingClientV1
} {
  let openFn: ((principal: AccessPrincipalV1) => MessagingClientV1) | undefined
  const access = {
    register(kind: string, provider: unknown) {
      const p = provider as { kind?: string; open?: (principal: AccessPrincipalV1) => MessagingClientV1 }
      if (kind === 'view' && p?.kind === 'messaging' && typeof p.open === 'function') {
        openFn = p.open
      }
      return () => {}
    },
  } as unknown as AccessServiceV1
  return {
    access,
    openOwnerMessagingView: () => {
      if (!openFn) throw new Error('messaging view provider not registered')
      return openFn({
        namespace: 'local',
        subject: { kind: 'localOwner' },
        epoch: 1,
        issuedAt: '2027-01-01T00:00:00.000Z',
        check: () => ({ ok: true, value: undefined }),
        authorize: async () => ({ ok: true, value: undefined }),
        onInvalidated: () => () => {},
      } as unknown as AccessPrincipalV1)
    },
  }
}

describe('@conductable/messaging Stage 5 recovery gate (ADR-0012)', () => {
  it('holds DeliveryWorker until Stage 4 completes, drains eligible due items past deferred peers, and waits for aggregate Stage 5 readiness before arming recurring work', async () => {
    const { access, openOwnerMessagingView } = createMinimalAccess()
    const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
    const provided = new Map<string, unknown>([
      [ACCESS_SERVICE_KEY, access],
      [RECOVERY_GATE_SERVICE_KEY, observer],
    ])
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

    const stage5Events: string[] = []
    let deliveredCount = 0
    let deliveredAtComplete = -1

    applyMessaging(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      lookupActiveBindings: (participantId) =>
        participantId === 'p_unavailable'
          ? [
              {
                id: 'b_unavail',
                participantId: 'p_unavailable',
                endpointRef: 'missing-ep:1' as never,
                primary: true,
                epoch: 1,
                status: 'active',
                createdAt: '2027-01-01T00:00:00.000Z' as never,
              },
            ]
          : [
              {
                id: 'b_owner',
                participantId: 'owner',
                endpointRef: 'fake-live:1' as never,
                primary: true,
                epoch: 1,
                status: 'active',
                createdAt: '2027-01-01T00:00:00.000Z' as never,
              },
            ],
      recoveryReporter: {
        startOutbox: () => stage5Events.push('start'),
        completeOutbox: (outcome) => {
          deliveredAtComplete = deliveredCount
          stage5Events.push(`complete:${outcome}`)
        },
      },
    })

    const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    registry.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, outbound) {
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
        }))
      },
    })

    try {
      const owner = openOwnerMessagingView()
      // Queue a higher-priority wake to an unavailable endpoint FIRST, then an eligible wake.
      await owner.command('send', {
        requestId: asRequestId('gate-deferred-first'),
        to: 'p_unavailable',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        priority: 1,
        content: [{ kind: 'text', text: 'deferred due to missing transport' }],
      })
      const sent = await owner.command('send', {
        requestId: asRequestId('gate-msg-1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        priority: 0,
        content: [{ kind: 'text', text: 'eligible wake behind deferred item' }],
      })
      expect(sent.ok).toBe(true)

      // While Stage 4 is held: zero drains and zero Stage 5 events.
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(0)
      expect(stage5Events).toEqual([])

      // Release Stage 4 -> initial pass skips the deferred item, drains the eligible wake,
      // and reports messaging complete:ready with deliveredAtComplete === 1.
      releaseStage4('ready')
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(1)
      expect(deliveredAtComplete).toBe(1)
      expect(stage5Events).toEqual(['start', 'complete:ready'])

      // Another Stage 5 owner (e.g., coordination) is still pending: queueing a fresh wake MUST
      // NOT be drained until aggregate Stage 5 (`outbox`) completes!
      await owner.command('send', {
        requestId: asRequestId('gate-msg-2-while-stage5-held'),
        to: 'p_second_target',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'must wait for aggregate Stage 5' }],
      })
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(1)

      // Release aggregate Stage 5 -> recurring worker arms and delivers the fresh wake.
      releaseStage5('ready')
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(2)
    } finally {
      for (const d of disposers) await d()
    }
  })

  it('fails closed by default when conductableRecoveryGateV1 is absent without allowStandaloneWithoutGate', async () => {
    const { access, openOwnerMessagingView } = createMinimalAccess()
    const provided = new Map<string, unknown>([[ACCESS_SERVICE_KEY, access]])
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

    let deliveredCount = 0
    applyMessaging(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
    })

    const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    registry.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, outbound) {
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
        }))
      },
    })

    try {
      const owner = openOwnerMessagingView()
      await owner.command('send', {
        requestId: asRequestId('gate-fail-closed-1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'must not drain without gate' }],
      })

      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(0)
    } finally {
      for (const d of disposers) await d()
    }
  })

  it('keeps zero drains when Stage 4 fails (or when gate is present without a reporter)', async () => {
    const { access, openOwnerMessagingView } = createMinimalAccess()
    const { observer, releaseStage4 } = createFakeGateObserver()
    const provided = new Map<string, unknown>([
      [ACCESS_SERVICE_KEY, access],
      [RECOVERY_GATE_SERVICE_KEY, observer],
    ])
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

    let deliveredCount = 0
    const stage5Events: string[] = []
    applyMessaging(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      recoveryReporter: {
        startOutbox: () => stage5Events.push('start'),
        completeOutbox: (outcome) => stage5Events.push(`complete:${outcome}`),
      },
    })

    const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    registry.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, outbound) {
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
        }))
      },
    })

    try {
      const owner = openOwnerMessagingView()
      await owner.command('send', {
        requestId: asRequestId('gate-stage4-fail-1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'must not drain when stage 4 fails' }],
      })

      releaseStage4('failed')
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(0)
      expect(stage5Events).toEqual([])
    } finally {
      for (const d of disposers) await d()
    }
  })

  it('drains a 257-row restored backlog past 256 deferred priority-1 wakes before reporting Stage 5 ready', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-257-'))
    const dbPath = join(dir, 'messaging.sqlite')
    try {
      // Phase 1: persist 256 priority-1 wakes with no transport + 1 priority-0 live wake, then close DB.
      {
        const { access, openOwnerMessagingView } = createMinimalAccess()
        const { observer } = createFakeGateObserver()
        const provided = new Map<string, unknown>([
          [ACCESS_SERVICE_KEY, access],
          [RECOVERY_GATE_SERVICE_KEY, observer],
        ])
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

        applyMessaging(fakeCtx, {
          dbPath,
          pollIntervalMs: 10,
          recoveryReporter: {
            startOutbox: () => {},
            completeOutbox: () => {},
          },
        })

        try {
          const owner = openOwnerMessagingView()
          for (let i = 0; i < 256; i += 1) {
            const res = await owner.command('send', {
              requestId: asRequestId(`backlog-unavail-${i}`),
              to: `p_unavail_${i}`,
              scopeId: 'personal',
              kind: 'direct',
              delivery: 'wake',
              priority: 1,
              content: [{ kind: 'text', text: `deferred wake ${i}` }],
            })
            expect(res.ok).toBe(true)
          }
          const liveRes = await owner.command('send', {
            requestId: asRequestId('backlog-live-257'),
            to: 'p_live_target',
            scopeId: 'personal',
            kind: 'direct',
            delivery: 'wake',
            priority: 0,
            content: [{ kind: 'text', text: 'eligible 257th wake' }],
          })
          expect(liveRes.ok).toBe(true)
        } finally {
          for (const d of disposers) await d()
        }
      }

      // Phase 2: reopen with 60s retry delay, release Stage 4, and assert the 257th live wake is
      // already delivered when completeOutbox('ready') fires (before aggregate Stage 5 releases).
      {
        const { access } = createMinimalAccess()
        const { observer, releaseStage4 } = createFakeGateObserver()
        const provided = new Map<string, unknown>([
          [ACCESS_SERVICE_KEY, access],
          [RECOVERY_GATE_SERVICE_KEY, observer],
        ])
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

        let liveDelivered = 0
        let deliveredAtComplete = -1
        let resolveCompleted!: () => void
        const completedPromise = new Promise<void>((resolve) => {
          resolveCompleted = resolve
        })

        applyMessaging(fakeCtx, {
          dbPath,
          pollIntervalMs: 10,
          retryDelayMs: 60_000,
          lookupActiveBindings: (participantId) =>
            participantId === 'p_live_target'
              ? [
                  {
                    id: 'b_live',
                    participantId: 'p_live_target',
                    endpointRef: 'fake-live:1' as never,
                    primary: true,
                    epoch: 1,
                    status: 'active',
                    createdAt: '2027-01-01T00:00:00.000Z' as never,
                  },
                ]
              : [
                  {
                    id: `b_${participantId}`,
                    participantId,
                    endpointRef: 'missing-ep:1' as never,
                    primary: true,
                    epoch: 1,
                    status: 'active',
                    createdAt: '2027-01-01T00:00:00.000Z' as never,
                  },
                ],
          recoveryReporter: {
            startOutbox: () => {},
            completeOutbox: (outcome) => {
              if (outcome === 'ready') {
                deliveredAtComplete = liveDelivered
                resolveCompleted()
              }
            },
          },
        })

        const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
        registry.register('endpoint', {
          id: 'fake-live',
          async deliver(_addr, outbound) {
            liveDelivered += outbound.members.length
            return outbound.members.map((m) => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
            }))
          },
        })

        try {
          releaseStage4('ready')
          await completedPromise
          expect(deliveredAtComplete).toBe(1)
          expect(liveDelivered).toBe(1)
        } finally {
          for (const d of disposers) await d()
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('waits for an in-flight post-Stage-5 delivery to settle before closing the database on disposal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-dispose-'))
    const dbPath = join(dir, 'messaging.sqlite')
    try {
      const { access, openOwnerMessagingView } = createMinimalAccess()
      const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
      const provided = new Map<string, unknown>([
        [ACCESS_SERVICE_KEY, access],
        [RECOVERY_GATE_SERVICE_KEY, observer],
      ])
      const disposers: Array<() => Promise<void> | void> = []
      const warnings: string[] = []
      const fakeCtx = {
        get: (k: string) => provided.get(k),
        provide: (k: string, v: unknown) => {
          provided.set(k, v)
        },
        effect: (fn: () => () => Promise<void> | void) => {
          disposers.push(fn())
        },
        logger: {
          warn: (msg: string) => warnings.push(msg),
        },
      } as unknown as Context

      let resolveCompleted!: () => void
      const completedPromise = new Promise<void>((resolve) => {
        resolveCompleted = resolve
      })

      applyMessaging(fakeCtx, {
        dbPath,
        pollIntervalMs: 10,
        lookupActiveBindings: (participantId) => [
          {
            id: `b_${participantId}`,
            participantId,
            endpointRef: 'fake-held:1' as never,
            primary: true,
            epoch: 1,
            status: 'active',
            createdAt: '2027-01-01T00:00:00.000Z' as never,
          },
        ],
        recoveryReporter: {
          startOutbox: () => {},
          completeOutbox: () => resolveCompleted(),
        },
      })

      let resolveDeliverEntered!: () => void
      const deliverEntered = new Promise<void>((resolve) => {
        resolveDeliverEntered = resolve
      })
      let releaseDeliver!: () => void
      const deliverGate = new Promise<void>((resolve) => {
        releaseDeliver = resolve
      })

      const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
      registry.register('endpoint', {
        id: 'fake-held',
        async deliver(_addr, outbound) {
          resolveDeliverEntered()
          await deliverGate
          return outbound.members.map((m) => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
          }))
        },
      })

      const owner = openOwnerMessagingView()
      // Complete messaging's own Stage 5 pass while aggregate Stage 5 (coordination) is still held.
      releaseStage4('ready')
      await completedPromise

      // Queue a fresh wake while aggregate Stage 5 is held, then release aggregate Stage 5 so
      // the post-Stage-5 kickDrain() starts and blocks inside transport.deliver.
      const sent = await owner.command('send', {
        requestId: asRequestId('held-dispose-1'),
        to: 'p_held_target',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'must settle before db.close()' }],
      })
      expect(sent.ok).toBe(true)

      releaseStage5('ready')
      await deliverEntered

      // Begin disposal while transport.deliver is still in-flight.
      let disposed = false
      const disposePromise = Promise.all(disposers.map((d) => d())).then(() => {
        disposed = true
      })

      await new Promise((r) => setTimeout(r, 40))
      expect(disposed).toBe(false)

      // Release transport.deliver -> receipt settles into SQLite cleanly, then disposer finishes.
      releaseDeliver()
      await disposePromise
      expect(disposed).toBe(true)
      expect(warnings).toEqual([])

      // Reopen SQLite and verify the delivery receipt settled as 'delivered' before db.close().
      const checkDb = openMessagingDb(dbPath, 'WAL')
      try {
        const rows = checkDb
          .prepare(`SELECT state, external_receipt_id FROM deliveries`)
          .all() as Array<{ state: string; external_receipt_id: string | null }>
        expect(rows).toHaveLength(1)
        expect(rows[0]?.state).toBe('delivered')
        expect(rows[0]?.external_receipt_id).toMatch(/^ext-/)
      } finally {
        checkDb.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not allow allowStandaloneWithoutGate=true to bypass a present recovery gate', async () => {
    const { access, openOwnerMessagingView } = createMinimalAccess()
    const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
    const provided = new Map<string, unknown>([
      [ACCESS_SERVICE_KEY, access],
      [RECOVERY_GATE_SERVICE_KEY, observer],
    ])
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

    let deliveredCount = 0
    applyMessaging(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      allowStandaloneWithoutGate: true,
      recoveryReporter: {
        startOutbox: () => {},
        completeOutbox: () => releaseStage5('ready'),
      },
    })

    const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    registry.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, outbound) {
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
        }))
      },
    })

    try {
      const owner = openOwnerMessagingView()
      await owner.command('send', {
        requestId: asRequestId('present-gate-wins-1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'must wait for present gate even with allowStandaloneWithoutGate' }],
      })

      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(0)

      releaseStage4('ready')
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(1)
    } finally {
      for (const d of disposers) await d()
    }
  })

  it('revalidates bound-view sender authority at dispatch time for revocation and expiry without epoch rotation', async () => {
    let openFn: ((principal: AccessPrincipalV1) => MessagingClientV1) | undefined
    const access = {
      register(kind: string, provider: unknown) {
        const p = provider as { kind?: string; open?: (principal: AccessPrincipalV1) => MessagingClientV1 }
        if (kind === 'view' && p?.kind === 'messaging' && typeof p.open === 'function') {
          openFn = p.open
        }
        return () => {}
      },
    } as unknown as AccessServiceV1

    const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
    const provided = new Map<string, unknown>([
      [ACCESS_SERVICE_KEY, access],
      [RECOVERY_GATE_SERVICE_KEY, observer],
    ])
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

    let deliveredCount = 0
    applyMessaging(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      recoveryReporter: {
        startOutbox: () => {},
        completeOutbox: () => releaseStage5('ready'),
      },
    })

    const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    registry.register('endpoint', {
      id: 'fake-live',
      async deliver(_addr, outbound) {
        deliveredCount += outbound.members.length
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
        }))
      },
    })

    try {
      let checkAllowed = true
      let grantActive = true
      const revokedPrincipal = {
        namespace: 'ns_p_revoked',
        subject: { kind: 'participant', participantId: 'p_revoked', endpointRef: 'fake:1', bindingId: 'b1', epoch: 1 },
        check: () =>
          checkAllowed
            ? { ok: true as const, value: undefined }
            : { ok: false as const, error: { code: 'FORBIDDEN' as const, message: 'principal revoked' } },
        authorize: async () =>
          grantActive
            ? { ok: true as const, value: undefined }
            : { ok: false as const, error: { code: 'FORBIDDEN' as const, message: 'grant expired/revoked' } },
        onInvalidated: () => () => {},
      } as unknown as AccessPrincipalV1

      const client = openFn!(revokedPrincipal)
      const sentRevoked = await client.command('send', {
        requestId: asRequestId('reval-revoked-1'),
        to: 'p_target_1',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'sent before grant expiry without epoch rotation' }],
      })
      expect(sentRevoked.ok).toBe(true)

      // Revoke/expire grant WITHOUT rotating binding epoch while Stage 4 is still held.
      grantActive = false
      releaseStage4('ready')
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(0)

      // Also verify principal.check() refusal blocks dispatch.
      grantActive = true
      const sentCheckFail = await client.command('send', {
        requestId: asRequestId('reval-check-fail-1'),
        to: 'p_target_2',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'sent before check() flips' }],
      })
      expect(sentCheckFail.ok).toBe(true)
      checkAllowed = false
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(0)
    } finally {
      for (const d of disposers) await d()
    }
  })

  it('reloads cleanly against a live session gate whose outbox stage is already ready without CONFLICT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-reload-'))
    const dbPath = join(dir, 'messaging.sqlite')
    try {
      const { access, openOwnerMessagingView } = createMinimalAccess()
      const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
      releaseStage4('ready')
      releaseStage5('ready')

      const provided = new Map<string, unknown>([
        [ACCESS_SERVICE_KEY, access],
        [RECOVERY_GATE_SERVICE_KEY, observer],
        [
          '__conductableRecoveryGateReporterRegistry',
          {
            registerOwner: () => {
              throw new Error('CONFLICT: outbox stage already terminal')
            },
          },
        ],
      ])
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

      let deliveredCount = 0
      // Apply messaging against a live gate where outbox is ALREADY ready (hot-reload path).
      expect(() =>
        applyMessaging(fakeCtx, {
          dbPath,
          pollIntervalMs: 10,
        }),
      ).not.toThrow()

      const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
      registry.register('endpoint', {
        id: 'fake-reload',
        async deliver(_addr, outbound) {
          deliveredCount += outbound.members.length
          return outbound.members.map((m) => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered', externalReceiptId: `ext-${m.deliveryId}` },
          }))
        },
      })

      try {
        const owner = openOwnerMessagingView()
        const sent = await owner.command('send', {
          requestId: asRequestId('reload-msg-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          delivery: 'wake',
          content: [{ kind: 'text', text: 'delivered on hot-reloaded worker' }],
        })
        expect(sent.ok).toBe(true)
        await new Promise((r) => setTimeout(r, 80))
        expect(deliveredCount).toBe(1)
      } finally {
        for (const d of disposers) await d()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('absorbs session-first gate disposal while awaiting Stage 4 without unhandledRejection', async () => {
    const { access } = createMinimalAccess()
    let rejectStage4!: (err: unknown) => void
    const disposedObserver: RecoveryGateObserverV1 = {
      snapshot: () => ({
        stages: RESTART_RECOVERY_STAGES.map((stage) => ({
          stage,
          status: 'pending' as RecoveryStageStatusV1,
          startSeq: null,
          completeSeq: null,
          startedAt: null,
          completedAt: null,
        })),
        transitions: [],
      }),
      waitFor: () =>
        new Promise<RecoveryStageRecordV1>((_resolve, reject) => {
          rejectStage4 = reject
        }),
      subscribe: () => () => {},
    }

    const provided = new Map<string, unknown>([
      [ACCESS_SERVICE_KEY, access],
      [RECOVERY_GATE_SERVICE_KEY, disposedObserver],
    ])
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

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)

    let completeCalls = 0
    applyMessaging(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      recoveryReporter: {
        startOutbox: () => {},
        completeOutbox: () => {
          completeCalls += 1
          throw Object.assign(new Error('Recovery gate disposed'), { code: 'UNAVAILABLE' })
        },
      },
    })

    try {
      // Simulate session disposing first while messaging awaits Stage 4.
      rejectStage4(Object.assign(new Error('Recovery gate disposed'), { code: 'UNAVAILABLE' }))
      await new Promise((r) => setTimeout(r, 50))
      expect(unhandled).toEqual([])
      expect(completeCalls).toBe(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
      for (const d of disposers) await d()
    }
  })

  it('reruns async bound-principal revalidation before backup failover dispatch when grant is revoked mid-flight', async () => {
    let openFn: ((principal: AccessPrincipalV1) => MessagingClientV1) | undefined
    const access = {
      register(kind: string, provider: unknown) {
        const p = provider as { kind?: string; open?: (principal: AccessPrincipalV1) => MessagingClientV1 }
        if (kind === 'view' && p?.kind === 'messaging' && typeof p.open === 'function') {
          openFn = p.open
        }
        return () => {}
      },
    } as unknown as AccessServiceV1

    const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
    const provided = new Map<string, unknown>([
      [ACCESS_SERVICE_KEY, access],
      [RECOVERY_GATE_SERVICE_KEY, observer],
    ])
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

    applyMessaging(fakeCtx, {
      dbPath: ':memory:',
      pollIntervalMs: 10,
      lookupActiveBindings: () => [
        {
          id: 'b_primary',
          participantId: 'p_target',
          endpointRef: 'ep-primary:1' as never,
          primary: true,
          epoch: 1,
          status: 'active',
          createdAt: '2027-01-01T00:00:00.000Z' as never,
        },
        {
          id: 'b_backup',
          participantId: 'p_target',
          endpointRef: 'ep-backup:1' as never,
          primary: false,
          epoch: 1,
          status: 'active',
          createdAt: '2027-01-01T00:00:00.000Z' as never,
        },
      ],
      recoveryReporter: {
        startOutbox: () => {},
        completeOutbox: () => releaseStage5('ready'),
      },
    })

    let grantActive = true
    let primaryCalls = 0
    let backupCalls = 0
    const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
    registry.register('endpoint', {
      id: 'ep-primary',
      async deliver(_addr, outbound) {
        primaryCalls += 1
        // Revoke grant mid-flight before returning confirmed non-retryable failure.
        grantActive = false
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'failed' as const, retryable: false, errorCode: 'primary-down' },
        }))
      },
    })
    registry.register('endpoint', {
      id: 'ep-backup',
      async deliver(_addr, outbound) {
        backupCalls += 1
        return outbound.members.map((m) => ({
          deliveryId: m.deliveryId,
          receipt: { kind: 'delivered' as const, externalReceiptId: `bk-${m.deliveryId}` },
        }))
      },
    })

    try {
      const principal = {
        namespace: 'ns_p_failover',
        subject: { kind: 'participant', participantId: 'p_failover', endpointRef: 'fake:1', bindingId: 'b1', epoch: 1 },
        check: () => ({ ok: true as const, value: undefined }),
        authorize: async () =>
          grantActive
            ? { ok: true as const, value: undefined }
            : { ok: false as const, error: { code: 'FORBIDDEN' as const, message: 'grant revoked mid-flight' } },
        onInvalidated: () => () => {},
      } as unknown as AccessPrincipalV1

      const client = openFn!(principal)
      const sent = await client.command('send', {
        requestId: asRequestId('failover-reval-1'),
        to: 'p_target',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'must not fail over after mid-flight revocation' }],
      })
      expect(sent.ok).toBe(true)

      releaseStage4('ready')
      await new Promise((r) => setTimeout(r, 100))
      expect(primaryCalls).toBe(1)
      expect(backupCalls).toBe(0)
    } finally {
      for (const d of disposers) await d()
    }
  })

  it('dispatches distinct-scope async batches independently on primary and backup and settles deferred backup auth with matching errorCode', async () => {
    // Part A: distinct-scope batch items (s1, s2) dispatch independently when only async per-member
    // checks are available, preventing cross-member revocation TOCTOU on both primary and backup.
    {
      let openFn: ((principal: AccessPrincipalV1) => MessagingClientV1) | undefined
      const access = {
        register(kind: string, provider: unknown) {
          const p = provider as { kind?: string; open?: (principal: AccessPrincipalV1) => MessagingClientV1 }
          if (kind === 'view' && p?.kind === 'messaging' && typeof p.open === 'function') {
            openFn = p.open
          }
          return () => {}
        },
      } as unknown as AccessServiceV1

      const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
      const provided = new Map<string, unknown>([
        [ACCESS_SERVICE_KEY, access],
        [RECOVERY_GATE_SERVICE_KEY, observer],
      ])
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

      applyMessaging(fakeCtx, {
        dbPath: ':memory:',
        pollIntervalMs: 10,
        lookupActiveBindings: () => [
          {
            id: 'b_p',
            participantId: 'p_batch_target',
            endpointRef: 'batch-primary:1' as never,
            primary: true,
            epoch: 1,
            status: 'active',
            createdAt: '2027-01-01T00:00:00.000Z' as never,
          },
          {
            id: 'b_bk',
            participantId: 'p_batch_target',
            endpointRef: 'batch-backup:1' as never,
            primary: false,
            epoch: 1,
            status: 'active',
            createdAt: '2027-01-01T00:00:00.000Z' as never,
          },
        ],
        recoveryReporter: {
          startOutbox: () => {},
          completeOutbox: () => releaseStage5('ready'),
        },
      })

      const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
      registry.register('wakeupPolicy', {
        id: 'batch-now',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 100,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })

      const primaryBatchSizes: number[] = []
      const backupBatchSizes: number[] = []
      const backupDeliveredScopes: string[] = []
      registry.register('endpoint', {
        id: 'batch-primary',
        async deliver(_addr, outbound) {
          primaryBatchSizes.push(outbound.members.length)
          return outbound.members.map((m) => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'failed' as const, retryable: false, errorCode: 'primary-down' },
          }))
        },
      })
      registry.register('endpoint', {
        id: 'batch-backup',
        async deliver(_addr, outbound) {
          backupBatchSizes.push(outbound.members.length)
          for (const m of outbound.members) backupDeliveredScopes.push(m.message.scopeId)
          return outbound.members.map((m) => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered' as const, externalReceiptId: `bk-${m.deliveryId}` },
          }))
        },
      })

      try {
        let scope2Allowed = true
        let inDispatch = false
        const principal = {
          namespace: 'ns_p_batch',
          subject: { kind: 'participant', participantId: 'p_batch', endpointRef: 'fake:1', bindingId: 'b1', epoch: 1 },
          check: () => ({ ok: true as const, value: undefined }),
          authorize: async (req: { scopeId?: string }) => {
            if (req.scopeId === 's1' && inDispatch) {
              // Revoke s2 during s1's dispatch (unchanged epoch).
              scope2Allowed = false
            }
            if (req.scopeId === 's2') {
              return scope2Allowed
                ? { ok: true as const, value: undefined }
                : { ok: false as const, error: { code: 'FORBIDDEN' as const, message: 's2 revoked' } }
            }
            return { ok: true as const, value: undefined }
          },
          onInvalidated: () => () => {},
        } as unknown as AccessPrincipalV1

        const client = openFn!(principal)
        const d1 = await client.command('send', {
          requestId: asRequestId('batch-reval-1'),
          to: 'p_batch_target',
          scopeId: 's1',
          kind: 'direct',
          delivery: 'batch',
          priority: 1,
          content: [{ kind: 'text', text: 'scope 1' }],
        })
        // Second separate principal object sharing the exact same participant, binding, epoch, and scope s1!
        let secondPrincipalValid = true
        const secondPrincipal = {
          namespace: 'ns_p_batch',
          subject: { kind: 'participant', participantId: 'p_batch', endpointRef: 'fake:1', bindingId: 'b1', epoch: 1 },
          check: () =>
            secondPrincipalValid
              ? { ok: true as const, value: undefined }
              : { ok: false as const, error: { code: 'FORBIDDEN' as const, message: 'second principal invalidated' } },
          authorize: async () => ({ ok: true as const, value: undefined }),
          onInvalidated: () => () => {},
        } as unknown as AccessPrincipalV1
        const secondClient = openFn!(secondPrincipal)
        const dSameScopeOtherPrincipal = await secondClient.command('send', {
          requestId: asRequestId('batch-reval-same-scope-other-principal'),
          to: 'p_batch_target',
          scopeId: 's1',
          kind: 'direct',
          delivery: 'batch',
          priority: 0,
          content: [{ kind: 'text', text: 'same scope s1, separate principal' }],
        })
        const d2 = await client.command('send', {
          requestId: asRequestId('batch-reval-2'),
          to: 'p_batch_target',
          scopeId: 's2',
          kind: 'direct',
          delivery: 'batch',
          priority: 0,
          content: [{ kind: 'text', text: 'scope 2' }],
        })
        expect(d1.ok && dSameScopeOtherPrincipal.ok && d2.ok).toBe(true)

        // Invalidate the second principal BEFORE releasing Stage 4 (same participant/binding/epoch/scope s1!).
        secondPrincipalValid = false
        inDispatch = true
        releaseStage4('ready')
        await new Promise((r) => setTimeout(r, 100))
        // Distinct scopes dispatch independently and the invalidated second principal sharing
        // scope s1 is excluded before transport I/O, so only the valid s1 message reaches primary and backup.
        expect(primaryBatchSizes).toEqual([1])
        expect(backupBatchSizes).toEqual([1])
        expect(backupDeliveredScopes).toEqual(['s1'])
      } finally {
        for (const d of disposers) await d()
      }
    }

    // Part B: confirmed primary failure + deferred backup authorization settles cleanly to dead_letter
    // (never stranded in IN_DOUBT and never blindly resending primary).
    {
      const dir = mkdtempSync(join(tmpdir(), 'conductable-backup-defer-'))
      const dbPath = join(dir, 'messaging.sqlite')
      try {
        // Seed a persisted participant message in Boot 1 so Boot 2 exercises restored-sender auth.
        {
          const { access } = createMinimalAccess()
          let openFn: ((principal: AccessPrincipalV1) => MessagingClientV1) | undefined
          const captureAccess = {
            register(kind: string, provider: unknown) {
              const p = provider as { kind?: string; open?: (principal: AccessPrincipalV1) => MessagingClientV1 }
              if (kind === 'view' && p?.kind === 'messaging' && typeof p.open === 'function') {
                openFn = p.open
              }
              return access.register(kind as never, provider as never)
            },
          } as unknown as AccessServiceV1
          const { observer } = createFakeGateObserver()
          const provided = new Map<string, unknown>([
            [ACCESS_SERVICE_KEY, captureAccess],
            [RECOVERY_GATE_SERVICE_KEY, observer],
          ])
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
          applyMessaging(fakeCtx, {
            dbPath,
            pollIntervalMs: 10,
            recoveryReporter: { startOutbox: () => {}, completeOutbox: () => {} },
          })
          try {
            const pClient = openFn!({
              namespace: 'ns_p_sender',
              subject: { kind: 'participant', participantId: 'p_sender', endpointRef: 'ep:1', bindingId: 'b1', epoch: 1 },
              check: () => ({ ok: true as const, value: undefined }),
              authorize: async () => ({ ok: true as const, value: undefined }),
              onInvalidated: () => () => {},
            } as unknown as AccessPrincipalV1)
            const res = await pClient.command('send', {
              requestId: asRequestId('backup-defer-1'),
              to: 'p_target',
              scopeId: 'personal',
              kind: 'direct',
              delivery: 'wake',
              content: [{ kind: 'text', text: 'fail primary then defer backup auth' }],
            })
            expect(res.ok).toBe(true)
          } finally {
            for (const d of disposers) await d()
          }
        }

        // Boot 2: primary returns confirmed non-retryable failure, then authority becomes UNAVAILABLE
        // (causing restored-sender revalidation to return 'defer' before backup).
        let authUnavailable = false
        let primaryCalls = 0
        let backupCalls = 0
        const accessBoot2 = {
          register: () => () => {},
          authorizeSubject: async () =>
            authUnavailable
              ? { ok: false as const, error: { code: 'UNAVAILABLE' as const, message: 'authority offline' } }
              : { ok: true as const, value: undefined },
        } as unknown as AccessServiceV1
        const { observer, releaseStage4, releaseStage5 } = createFakeGateObserver()
        const provided = new Map<string, unknown>([
          [ACCESS_SERVICE_KEY, accessBoot2],
          [RECOVERY_GATE_SERVICE_KEY, observer],
        ])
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

        applyMessaging(fakeCtx, {
          dbPath,
          pollIntervalMs: 10,
          retryDelayMs: 20,
          lookupActiveBindings: (pid) =>
            pid === 'p_sender'
              ? [
                  {
                    id: 'b_sender',
                    participantId: 'p_sender',
                    endpointRef: 'ep:1' as never,
                    primary: true,
                    epoch: 1,
                    status: 'active',
                    createdAt: '2027-01-01T00:00:00.000Z' as never,
                  },
                ]
              : [
                  {
                    id: 'b_primary',
                    participantId: 'p_target',
                    endpointRef: 'ep-primary:1' as never,
                    primary: true,
                    epoch: 1,
                    status: 'active',
                    createdAt: '2027-01-01T00:00:00.000Z' as never,
                  },
                  {
                    id: 'b_backup',
                    participantId: 'p_target',
                    endpointRef: 'ep-backup:1' as never,
                    primary: false,
                    epoch: 1,
                    status: 'active',
                    createdAt: '2027-01-01T00:00:00.000Z' as never,
                  },
                ],
          recoveryReporter: {
            startOutbox: () => {},
            completeOutbox: () => releaseStage5('ready'),
          },
        })

        const registry = provided.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1
        registry.register('endpoint', {
          id: 'ep-primary',
          async deliver(_addr, outbound) {
            primaryCalls += 1
            authUnavailable = true
            return outbound.members.map((m) => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'failed' as const, retryable: false, errorCode: 'primary-down' },
            }))
          },
        })
        registry.register('endpoint', {
          id: 'ep-backup',
          async deliver(_addr, outbound) {
            backupCalls += 1
            return outbound.members.map((m) => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'delivered' as const, externalReceiptId: `bk-${m.deliveryId}` },
            }))
          },
        })

        try {
          releaseStage4('ready')
          await new Promise((r) => setTimeout(r, 120))
          expect(primaryCalls).toBe(1)
          expect(backupCalls).toBe(0)
        } finally {
          for (const d of disposers) await d()
        }

        // Durable SQLite state must be settled ('dead_letter'), NEVER stranded in 'IN_DOUBT'.
        const checkDb = openMessagingDb(dbPath, 'WAL')
        try {
          const dRows = checkDb.prepare(`SELECT state, last_error_code FROM deliveries`).all() as Array<{
            state: string
            last_error_code: string | null
          }>
          const oRows = checkDb.prepare(`SELECT status FROM outbox`).all() as Array<{ status: string }>
          expect(dRows).toEqual([{ state: 'dead_letter', last_error_code: 'sender-revalidation-unavailable' }])
          expect(oRows).toEqual([{ status: 'dead_letter' }])
        } finally {
          checkDb.close()
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })
})
