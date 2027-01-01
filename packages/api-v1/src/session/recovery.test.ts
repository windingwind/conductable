import { describe, expect, it } from 'vitest'
import type { IsoTimestamp } from '../common/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  RESTART_RECOVERY_STAGES,
  hasStrictStageOrdering,
  isRestartRecoveryStage,
  type RecoveryGateSnapshotV1,
  type RecoveryStageRecordV1,
} from './recovery.js'

const TS = '2027-01-01T00:00:00.000Z' as IsoTimestamp

function makeOrderedSnapshot(): RecoveryGateSnapshotV1 {
  let seq = 1
  const stages: RecoveryStageRecordV1[] = RESTART_RECOVERY_STAGES.map((stage) => {
    const startSeq = seq++
    const completeSeq = seq++
    return {
      stage,
      status: 'ready',
      startSeq,
      completeSeq,
      startedAt: TS,
      completedAt: TS,
    }
  })
  return { stages, transitions: [] }
}

describe('@conductable/api-v1/recovery', () => {
  it('exports the stable service key and exact spec p.32 stage order', () => {
    expect(RECOVERY_GATE_SERVICE_KEY).toBe('conductableRecoveryGateV1')
    expect(RESTART_RECOVERY_STAGES).toEqual([
      'migration-backup',
      'identity-grants',
      'provider-register-fence',
      'native-snapshot-reconcile',
      'outbox',
      'automation',
    ])
    expect(isRestartRecoveryStage('outbox')).toBe(true)
    expect(isRestartRecoveryStage('unknown-stage')).toBe(false)
    expect(Object.isFrozen(RESTART_RECOVERY_STAGES)).toBe(true)
  })

  it('allows degraded only for provider stages 3 and 4 and requires ready for stages 1, 2, 5, and 6', () => {
    const ordered = makeOrderedSnapshot()
    expect(hasStrictStageOrdering(ordered)).toBe(true)

    for (const stage of RESTART_RECOVERY_STAGES) {
      const candidate: RecoveryGateSnapshotV1 = {
        ...ordered,
        stages: ordered.stages.map((s) => (s.stage === stage ? { ...s, status: 'degraded' } : s)),
      }
      const allowed = stage === 'provider-register-fence' || stage === 'native-snapshot-reconcile'
      expect(hasStrictStageOrdering(candidate), `degraded at ${stage}`).toBe(allowed)
    }
  })

  it('rejects NaN, non-finite, non-integer, overlapping, failed, or incomplete snapshots', () => {
    const ordered = makeOrderedSnapshot()

    // NaN completeSeq + same-seq next stage must be rejected.
    const nanComplete: RecoveryGateSnapshotV1 = {
      ...ordered,
      stages: ordered.stages.map((s) =>
        s.stage === 'native-snapshot-reconcile'
          ? { ...s, completeSeq: Number.NaN }
          : s.stage === 'outbox'
            ? { ...s, startSeq: 7 }
            : s,
      ),
    }
    expect(hasStrictStageOrdering(nanComplete)).toBe(false)

    // Non-finite / non-integer startSeq or completeSeq must be rejected.
    const nanStart: RecoveryGateSnapshotV1 = {
      ...ordered,
      stages: ordered.stages.map((s) => (s.stage === 'outbox' ? { ...s, startSeq: Number.NaN } : s)),
    }
    expect(hasStrictStageOrdering(nanStart)).toBe(false)

    const infComplete: RecoveryGateSnapshotV1 = {
      ...ordered,
      stages: ordered.stages.map((s) =>
        s.stage === 'automation' ? { ...s, completeSeq: Number.POSITIVE_INFINITY } : s,
      ),
    }
    expect(hasStrictStageOrdering(infComplete)).toBe(false)

    const floatSeq: RecoveryGateSnapshotV1 = {
      ...ordered,
      stages: ordered.stages.map((s) => (s.stage === 'outbox' ? { ...s, startSeq: 9.5 } : s)),
    }
    expect(hasStrictStageOrdering(floatSeq)).toBe(false)

    // Overlapping stages: outbox starts before native-snapshot-reconcile completes.
    const overlapping: RecoveryGateSnapshotV1 = {
      ...ordered,
      stages: ordered.stages.map((s) =>
        s.stage === 'outbox' ? { ...s, startSeq: 7 } : s,
      ),
    }
    expect(hasStrictStageOrdering(overlapping)).toBe(false)

    // Failed stage must not satisfy strict ordering.
    const failed: RecoveryGateSnapshotV1 = {
      ...ordered,
      stages: ordered.stages.map((s) =>
        s.stage === 'identity-grants' ? { ...s, status: 'failed' } : s,
      ),
    }
    expect(hasStrictStageOrdering(failed)).toBe(false)

    // Pending stage must not satisfy strict ordering.
    const pending: RecoveryGateSnapshotV1 = {
      ...ordered,
      stages: ordered.stages.map((s) =>
        s.stage === 'automation'
          ? { ...s, status: 'pending', startSeq: null, completeSeq: null }
          : s,
      ),
    }
    expect(hasStrictStageOrdering(pending)).toBe(false)
  })
})
