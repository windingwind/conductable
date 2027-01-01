import { describe, expect, it } from 'vitest'
import {
  RESTART_RECOVERY_STAGES,
  hasStrictStageOrdering,
  type RecoveryStageTransitionV1,
} from '@conductable/api-v1/session'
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

  it('redacts sensitive fields and local paths in detail and rejects pending waitFor on dispose', async () => {
    const gate = createRecoveryGate()
    const owner = gate.registerOwner('host', ['migration-backup', 'identity-grants'])

    owner.start('migration-backup', {
      authToken: 'secret-token-value',
      message: 'Bearer abc.def.ghi at /Users/alice/.dsh/db.sqlite',
    })
    owner.complete('migration-backup', 'ready')

    const snap = gate.observer.snapshot()
    const serialized = JSON.stringify(snap)
    expect(serialized).not.toContain('secret-token-value')
    expect(serialized).not.toContain('abc.def.ghi')
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).toContain('[REDACTED]')
    expect(serialized).toContain('<REDACTED_PATH>')

    const pendingWait = gate.observer.waitFor('outbox')
    gate.dispose()
    await expect(pendingWait).rejects.toThrow(/disposed/i)
  })
})
