import type { BoundClientV1 } from '../../packages/api-v1/src/access/index.js'
import type { DecisionEventV1 } from '../../packages/api-v1/src/coordination/index.js'
import type { ParticipantId } from '../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  hasStrictStageOrdering,
  type ProviderInstanceId,
} from '../../packages/api-v1/src/session/index.js'
import * as conductorPlugin from '../../packages/conductor/src/index.js'
import { createRecoveryGate } from '../../packages/session/src/index.js'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

const { apply: applyConductor } = conductorPlugin

const REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry'
const DSH_PID = 'provider-dsh:local' as ProviderInstanceId
const LEAD_P = 'p_conductor_contract_lead' as ParticipantId

function makeSubscribingClient() {
  const listeners = new Set<(ev: DecisionEventV1) => void>()
  const client = {
    check: () => ({ ok: true, value: undefined }),
    onInvalidated: () => () => {},
    coordination: {
      subscribeDecisions: (_filter: unknown, cb: (ev: DecisionEventV1) => void): (() => void) => {
        listeners.add(cb)
        return () => {
          listeners.delete(cb)
        }
      },
    },
  } as unknown as BoundClientV1
  return { client, listeners }
}

function createFakeCtx(services: ReadonlyMap<string, unknown>) {
  const cleanups: Array<() => void> = []
  const warnings: string[] = []
  const ctx = {
    get: (key: string) => services.get(key),
    effect: (fn: () => () => void) => {
      cleanups.push(fn())
    },
    logger: {
      warn: (msg: string) => {
        warnings.push(msg)
      },
    },
  } as unknown as Context
  return {
    ctx,
    warnings,
    dispose: () => {
      for (const c of cleanups) c()
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('@conductable/conductor + @conductable/session RecoveryGate contract (ADR-0012)', () => {
  it('enforces strict 6-stage non-overlapping order across multi-owner Stage 5 (messaging + coordination)', async () => {
    const gate = createRecoveryGate()
    const stage1to4 = gate.registerOwner('test-host-stages-1-4', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
    ])
    const messagingStage5 = gate.registerOwner('conductable-messaging', ['outbox'])
    const coordinationStage5 = gate.registerOwner('conductable-coordination', ['outbox'])

    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner })],
      ]),
    )

    try {
      applyConductor(ctx, {
        bindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
      })

      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
      ] as const) {
        stage1to4.start(stage)
        stage1to4.complete(stage, 'ready')
      }

      // Messaging finishes Stage 5 first while coordination is still running Stage 5:
      // conductor MUST remain held and Stage 6 MUST stay pending.
      messagingStage5.start('outbox')
      messagingStage5.complete('outbox', 'ready')
      await flushMicrotasks()
      expect(listeners.size).toBe(0)
      expect(gate.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')

      // Coordination finishes Stage 5 -> aggregate Stage 5 becomes ready -> conductor starts Stage 6
      // and transitions automation to ready with strictly monotonic sequence numbers.
      coordinationStage5.start('outbox')
      coordinationStage5.complete('outbox', 'ready')
      await flushMicrotasks()

      expect(listeners.size).toBe(1)
      expect(warnings).toEqual([])
      const snap = gate.observer.snapshot()
      expect(hasStrictStageOrdering(snap)).toBe(true)
      const stage5 = snap.stages.find(s => s.stage === 'outbox')!
      const stage6 = snap.stages.find(s => s.stage === 'automation')!
      expect(stage5.status).toBe('ready')
      expect(stage6.status).toBe('ready')
      expect(stage6.startSeq!).toBeGreaterThan(stage5.completeSeq!)
      expect(stage6.completeSeq!).toBeGreaterThan(stage6.startSeq!)
    } finally {
      dispose()
      gate.dispose()
    }
  })

  it('fails closed when a Stage 5 owner fails outbox', async () => {
    const gate = createRecoveryGate()
    const stage1to4 = gate.registerOwner('test-host-stages-1-4', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
    ])
    const coordinationStage5 = gate.registerOwner('conductable-coordination', ['outbox'])

    const { client, listeners } = makeSubscribingClient()
    const { ctx, warnings, dispose } = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate.registerOwner })],
      ]),
    )

    try {
      applyConductor(ctx, {
        bindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
      })

      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
      ] as const) {
        stage1to4.start(stage)
        stage1to4.complete(stage, 'ready')
      }

      coordinationStage5.start('outbox')
      coordinationStage5.complete('outbox', 'failed', { reason: 'reconcile-error' })
      await flushMicrotasks()

      expect(listeners.size).toBe(0)
      expect(gate.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')
      expect(warnings.some(w => w.includes('failed closed'))).toBe(true)
    } finally {
      dispose()
      gate.dispose()
    }
  })

  it('cancels waitFor cleanly on plugin dispose and on gate dispose without unhandled rejections', async () => {
    const gate1 = createRecoveryGate()
    const stage1to5 = gate1.registerOwner('test-host-stages-1-5', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ])
    const { client: c1, listeners: l1 } = makeSubscribingClient()
    const host1 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate1.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate1.registerOwner })],
      ]),
    )
    applyConductor(host1.ctx, {
      bindings: [{ participantId: LEAD_P, client: c1, providerInstanceId: DSH_PID }],
    })
    host1.dispose()
    for (const stage of [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ] as const) {
      stage1to5.start(stage)
      stage1to5.complete(stage, 'ready')
    }
    await flushMicrotasks()
    expect(l1.size).toBe(0)
    expect(gate1.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')
    gate1.dispose()

    const gate2 = createRecoveryGate()
    const { client: c2, listeners: l2 } = makeSubscribingClient()
    const host2 = createFakeCtx(
      new Map<string, unknown>([
        [RECOVERY_GATE_SERVICE_KEY, gate2.observer],
        [REPORTER_REGISTRY_KEY, Object.freeze({ registerOwner: gate2.registerOwner })],
      ]),
    )
    applyConductor(host2.ctx, {
      bindings: [{ participantId: LEAD_P, client: c2, providerInstanceId: DSH_PID }],
    })
    gate2.dispose()
    await flushMicrotasks()
    expect(l2.size).toBe(0)
    host2.dispose()
  })

  it('wires RECOVERY_GATE_SERVICE_KEY and reporter registry through a real Cordis Context', async () => {
    const root = new Context()
    const gate = createRecoveryGate()
    const stage1to5 = gate.registerOwner('test-cordis-stages-1-5', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
    ])
    const { client, listeners } = makeSubscribingClient()

    let fork: { dispose(): void | Promise<void> } | undefined
    try {
      ;(root as unknown as { provide(k: string, v: unknown): void }).provide(
        RECOVERY_GATE_SERVICE_KEY,
        gate.observer,
      )
      ;(root as unknown as { provide(k: string, v: unknown): void }).provide(
        REPORTER_REGISTRY_KEY,
        Object.freeze({ registerOwner: gate.registerOwner }),
      )

      fork = root.plugin(conductorPlugin, {
        bindings: [{ participantId: LEAD_P, client, providerInstanceId: DSH_PID }],
      })
      await flushMicrotasks()

      expect(listeners.size).toBe(0)
      expect(gate.observer.snapshot().stages.find(s => s.stage === 'automation')?.status).toBe('pending')

      for (const stage of [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
        'outbox',
      ] as const) {
        stage1to5.start(stage)
        stage1to5.complete(stage, 'ready')
      }
      await flushMicrotasks()

      expect(listeners.size).toBe(1)
      expect(hasStrictStageOrdering(gate.observer.snapshot())).toBe(true)
    } finally {
      await fork?.dispose()
      gate.dispose()
      expect(listeners.size).toBe(0)
    }
  })
})
