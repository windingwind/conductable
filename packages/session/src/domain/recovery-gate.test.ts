import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  RECOVERY_GATE_SERVICE_KEY,
  RESTART_RECOVERY_STAGES,
  hasStrictStageOrdering,
  type RecoveryGateObserverV1,
  type RecoveryStageTransitionV1,
} from '@conductable/api-v1/session'
import { apply as applySession } from '../index.js'
import { createRecoveryGate } from './recovery-gate.js'

describe('RecoveryGateRuntime (ADR-0012)', () => {
  it('enforces strict non-overlapping six-stage ordering and exposes read-only observer', async () => {
    const gate = createRecoveryGate()
    const events: RecoveryStageTransitionV1[] = []
    const unsub = gate.observer.subscribe((e) => events.push(e))

    // Observer exposes only read-only methods (no start/complete/registerOwner).
    expect(Object.keys(gate.observer).toSorted()).toEqual(['snapshot', 'subscribe', 'waitFor'])

    const owner = gate.registerOwner('host', RESTART_RECOVERY_STAGES)
    const outboxWait = gate.observer.waitFor('outbox')

    // Cannot start outbox before predecessors complete.
    expect(() => owner.start('outbox')).toThrow(/CONFLICT|startup order violation/i)

    for (const stage of RESTART_RECOVERY_STAGES) {
      owner.start(stage)
      owner.complete(stage, 'ready')
    }

    const outboxRecord = await outboxWait
    expect(outboxRecord.status).toBe('ready')
    const snap = gate.observer.snapshot()
    expect(hasStrictStageOrdering(snap)).toBe(true)
    expect(events).toHaveLength(12)
    unsub()
    gate.dispose()
  })

  it('aggregates multiple Stage 5 owners (messaging + coordination) before releasing Stage 6', async () => {
    const gate = createRecoveryGate()
    const core = gate.registerOwner('core', [
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
    ])
    const messaging = gate.registerOwner('messaging', ['outbox'])
    const coordination = gate.registerOwner('coordination', ['outbox'])
    const automation = gate.registerOwner('conductor', ['automation'])

    for (const stage of core.stages) {
      core.start(stage)
      core.complete(stage, 'ready')
    }

    let stage5Resolved = false
    const waitStage5 = gate.observer.waitFor('outbox').then((rec) => {
      stage5Resolved = true
      return rec
    })

    messaging.start('outbox')
    messaging.complete('outbox', 'ready')
    await Promise.resolve()
    // Messaging drained, but coordination is still held: Stage 5 must NOT be ready yet.
    expect(stage5Resolved).toBe(false)
    expect(() => automation.start('automation')).toThrow(/startup order violation/i)

    coordination.start('outbox')
    coordination.complete('outbox', 'ready')
    const outboxRec = await waitStage5
    expect(stage5Resolved).toBe(true)
    expect(outboxRec.status).toBe('ready')

    automation.start('automation')
    automation.complete('automation', 'ready')
    expect(hasStrictStageOrdering(gate.observer.snapshot())).toBe(true)
    gate.dispose()
  })

  it('allows degraded only for provider stages 3 and 4 and fails closed on Stage 1/2 failure', async () => {
    const gate = createRecoveryGate()
    const owner = gate.registerOwner('host', RESTART_RECOVERY_STAGES)

    owner.start('migration-backup')
    expect(() => owner.complete('migration-backup', 'degraded')).toThrow(/degraded/)
    owner.complete('migration-backup', 'ready')

    owner.start('identity-grants')
    expect(() => owner.complete('identity-grants', 'degraded')).toThrow(/degraded/)
    owner.complete('identity-grants', 'ready')

    owner.start('provider-register-fence')
    owner.complete('provider-register-fence', 'degraded', { unavailable: ['codex'] })

    owner.start('native-snapshot-reconcile')
    owner.complete('native-snapshot-reconcile', 'degraded', { unavailable: ['codex'] })

    owner.start('outbox')
    expect(() => owner.complete('outbox', 'degraded')).toThrow(/degraded/)
    owner.complete('outbox', 'ready')

    owner.start('automation')
    expect(() => owner.complete('automation', 'degraded')).toThrow(/degraded/)
    owner.complete('automation', 'ready')

    expect(hasStrictStageOrdering(gate.observer.snapshot())).toBe(true)
    gate.dispose()

    // Independent Stage 2 failure keeps downstream stages blocked.
    const failedGate = createRecoveryGate()
    const failedOwner = failedGate.registerOwner('host', RESTART_RECOVERY_STAGES)
    failedOwner.start('migration-backup')
    failedOwner.complete('migration-backup', 'ready')
    failedOwner.start('identity-grants')
    failedOwner.complete('identity-grants', 'failed', { error: 'authority load failed' })
    expect(() => failedOwner.start('provider-register-fence')).toThrow(/startup order violation/i)
    expect(hasStrictStageOrdering(failedGate.observer.snapshot())).toBe(false)
    failedGate.dispose()
  })

  it('redacts sensitive fields, JWTs, bot tokens, and local paths, isolates snapshot mutations, and rejects pending waitFor on dispose', async () => {
    const gate = createRecoveryGate()
    const owner = gate.registerOwner('host', ['migration-backup', 'identity-grants'])

    owner.start('migration-backup', {
      authToken: 'secret-token-value',
      nested: { note: 'safe-note' },
      message:
        'Bearer abc.def.ghi https://demo:placeholder@example.test/hook eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 at /Users/alice/.dsh/db.sqlite /tmp/leak.db',
    })
    owner.complete('migration-backup', 'ready')

    const snap1 = gate.observer.snapshot()
    const serialized = JSON.stringify(snap1)
    expect(serialized).not.toContain('secret-token-value')
    expect(serialized).not.toContain('abc.def.ghi')
    expect(serialized).not.toContain('demo:placeholder')
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(serialized).not.toContain('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456')
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).not.toContain('/tmp/leak.db')
    expect(serialized).toContain('[REDACTED]')
    expect(serialized).toContain('<REDACTED_PATH>')

    // Mutating returned snapshot detail must NOT affect subsequent snapshots.
    const hostDetail = snap1.stages[0]?.detail?.['host'] as { nested?: { note?: string } }
    if (hostDetail?.nested) hostDetail.nested.note = 'mutated-by-observer'
    const snap2 = gate.observer.snapshot()
    const hostDetail2 = snap2.stages[0]?.detail?.['host'] as { nested?: { note?: string } }
    expect(hostDetail2?.nested?.note).toBe('safe-note')

    // Subscriber mutating emitted event.seq or detail must NOT corrupt stored transitions or snapshots.
    const subUnsub = gate.observer.subscribe((ev) => {
      ;(ev as { seq: number }).seq = 999
      if (ev.detail && typeof ev.detail === 'object') {
        ;(ev.detail as Record<string, unknown>)['injected'] = 'tampered'
      }
    })
    owner.start('identity-grants', { note: 'clean' })
    owner.complete('identity-grants', 'ready')
    subUnsub()
    const snapAfterSub = gate.observer.snapshot()
    expect(snapAfterSub.transitions.some((t) => t.seq === 999)).toBe(false)
    expect(JSON.stringify(snapAfterSub)).not.toContain('tampered')

    const pendingWait = gate.observer.waitFor('outbox')
    gate.dispose()
    await expect(pendingWait).rejects.toThrow(/disposed/i)
  })

  it('rejects invalid runtime outcomes in complete() without marking the stage ready', () => {
    const gate = createRecoveryGate()
    try {
      const ownerA = gate.registerOwner('session', ['migration-backup'])
      const ownerB = gate.registerOwner('organization', ['migration-backup'])
      ownerA.start('migration-backup')
      ownerA.complete('migration-backup', 'ready')
      ownerB.start('migration-backup')
      expect(() =>
        ownerB.complete('migration-backup', 'invalid' as unknown as 'ready'),
      ).toThrow(/invalid recovery stage outcome/i)
      const snap = gate.observer.snapshot()
      expect(snap.stages[0]?.status).toBe('running')
      expect(hasStrictStageOrdering(snap)).toBe(false)
    } finally {
      gate.dispose()
    }
  })

  it('default session apply() publishes reporter registry before completing migration-backup and leaves stages 2–6 pending without a Stage 2 owner', async () => {
    const provided = new Map<string, unknown>()
    const disposers: Array<() => void> = []
    const fakeCtx = {
      get: (k: string) => provided.get(k),
      provide: (k: string, v: unknown) => {
        provided.set(k, v)
      },
      effect: (fn: () => () => void) => {
        disposers.push(fn())
      },
    } as unknown as Context

    applySession(fakeCtx, { dbPath: ':memory:' })
    try {
      const observer = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      const registry = provided.get('__conductableRecoveryGateReporterRegistry') as {
        registerOwner: (
          id: string,
          stages: readonly string[],
        ) => { start(s: string): void; complete(s: string, o: 'ready' | 'failed'): void }
      }
      expect(observer).toBeDefined()
      expect(registry).toBeDefined()

      // Immediately after session.apply(), Stage 1 is running (not terminal) so sibling stores
      // can register for migration-backup without CONFLICT.
      expect(observer.snapshot().stages[0]?.status).toBe('running')
      const sibling = registry.registerOwner('sibling-store', ['migration-backup'])
      sibling.start('migration-backup')
      sibling.complete('migration-backup', 'ready')

      // After microtask flush, Stage 1 completes ready while Stages 2-6 remain pending.
      await new Promise((r) => setTimeout(r, 10))
      const snap = observer.snapshot()
      expect(snap.stages[0]?.stage).toBe('migration-backup')
      expect(snap.stages[0]?.status).toBe('ready')
      for (const stage of snap.stages.slice(1)) {
        expect(stage.status, `${stage.stage} must remain pending`).toBe('pending')
      }
      expect(hasStrictStageOrdering(snap)).toBe(false)
    } finally {
      for (const d of disposers) d()
    }
  })
})
