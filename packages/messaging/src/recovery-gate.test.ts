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
  let resolveStage4!: (rec: RecoveryStageRecordV1) => void
  let settledStage4: RecoveryStageRecordV1 | null = null
  const stage4Promise = new Promise<RecoveryStageRecordV1>((resolve) => {
    resolveStage4 = (rec) => {
      settledStage4 = rec
      resolve(rec)
    }
  })
  const observer: RecoveryGateObserverV1 = {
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
    waitFor: async (stage: RestartRecoveryStageV1, options) => {
      if (stage !== 'native-snapshot-reconcile') {
        throw new Error(`Unexpected stage wait: ${stage}`)
      }
      if (settledStage4) return settledStage4
      return await new Promise<RecoveryStageRecordV1>((resolve, reject) => {
        const onAbort = () => reject(new Error('aborted'))
        options?.signal?.addEventListener('abort', onAbort, { once: true })
        void stage4Promise.then((rec) => {
          options?.signal?.removeEventListener('abort', onAbort)
          resolve(rec)
        })
      })
    },
    subscribe: () => () => {},
  }
  return {
    observer,
    releaseStage4: (status: 'ready' | 'degraded' | 'failed') =>
      resolveStage4({
        stage: 'native-snapshot-reconcile',
        status,
        startSeq: 7,
        completeSeq: 8,
        startedAt: '2027-01-01T00:00:00.000Z' as RecoveryStageRecordV1['startedAt'],
        completedAt: '2027-01-01T00:00:00.000Z' as RecoveryStageRecordV1['completedAt'],
      }),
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
  it('holds DeliveryWorker until Stage 4 completes, runs initial drain, and reports Stage 5 ready', async () => {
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

    const stage5Events: string[] = []
    let deliveredCount = 0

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
      const sent = await owner.command('send', {
        requestId: asRequestId('gate-msg-1'),
        to: 'owner',
        scopeId: 'personal',
        kind: 'direct',
        delivery: 'wake',
        content: [{ kind: 'text', text: 'held until stage 4' }],
      })
      expect(sent.ok).toBe(true)

      // Wait multiple poll intervals while Stage 4 is held: zero drains and zero Stage 5 events.
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(0)
      expect(stage5Events).toEqual([])

      // Release Stage 4 -> Stage 5 runs initial drain pass and reports complete:ready.
      releaseStage4('ready')
      await new Promise((r) => setTimeout(r, 80))
      expect(deliveredCount).toBe(1)
      expect(stage5Events).toEqual(['start', 'complete:ready'])
    } finally {
      for (const d of disposers) await d()
    }
  })

  it('fails closed when requireRecoveryGate is true and conductableRecoveryGateV1 is absent', async () => {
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
      requireRecoveryGate: true,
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
})
