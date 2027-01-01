import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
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
})
