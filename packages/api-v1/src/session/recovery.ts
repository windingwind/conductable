/**
 * @conductable/api-v1/session (recovery) — public v1 read-only restart recovery gate observer contract.
 *
 * Defines the Cordis service key (`conductableRecoveryGateV1`), the six spec p.32 restart stages,
 * transition records, and the read-only observer API (`RecoveryGateObserverV1`) specified in
 * ADR-0012. Contracts only: no runtime implementation, browser-safe (no Node imports).
 */
import type { IsoTimestamp } from '../common/index.js'

/** Cordis service key under which `RecoveryGateObserverV1` is provided. */
export const RECOVERY_GATE_SERVICE_KEY = 'conductableRecoveryGateV1' as const

/** Ordered restart recovery stages mandated by spec p.32 and ADR-0012. */
export const RESTART_RECOVERY_STAGES = Object.freeze([
  'migration-backup',
  'identity-grants',
  'provider-register-fence',
  'native-snapshot-reconcile',
  'outbox',
  'automation',
] as const)

/** Union of valid spec p.32 restart recovery stage names. */
export type RestartRecoveryStageV1 = (typeof RESTART_RECOVERY_STAGES)[number]

/** Lifecycle state of a single restart recovery stage. */
export type RecoveryStageStatusV1 = 'pending' | 'running' | 'ready' | 'degraded' | 'failed'

/** Observable state of one restart recovery stage (redacted, secret-free). */
export interface RecoveryStageRecordV1 {
  /** Stage name in spec p.32 order. */
  readonly stage: RestartRecoveryStageV1
  /** Current stage status. */
  readonly status: RecoveryStageStatusV1
  /** Strictly monotonic host-wide sequence number when the stage started, or `null` if pending. */
  readonly startSeq: number | null
  /** Strictly monotonic host-wide sequence number when the stage finished, or `null` if incomplete. */
  readonly completeSeq: number | null
  /** ISO-8601 timestamp when the stage started, or `null` if pending. */
  readonly startedAt: IsoTimestamp | null
  /** ISO-8601 timestamp when the stage completed, or `null` if incomplete. */
  readonly completedAt: IsoTimestamp | null
  /** Optional secret-free diagnostic metadata (e.g., degraded provider IDs or failure codes). */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** One monotonic stage start or completion transition emitted by the recovery gate. */
export interface RecoveryStageTransitionV1 {
  /** Strictly monotonic host-wide sequence number for this transition. */
  readonly seq: number
  /** Stage that transitioned. */
  readonly stage: RestartRecoveryStageV1
  /** Whether this transition marks stage start or completion. */
  readonly phase: 'start' | 'complete'
  /** Resulting stage status after this transition. */
  readonly status: RecoveryStageStatusV1
  /** ISO-8601 timestamp of the transition. */
  readonly at: IsoTimestamp
  /** Optional secret-free diagnostic metadata. */
  readonly detail?: Readonly<Record<string, unknown>>
}

/** Point-in-time read-only snapshot of all six restart recovery stages and transition history. */
export interface RecoveryGateSnapshotV1 {
  /** Ordered stage records matching `RESTART_RECOVERY_STAGES`. */
  readonly stages: readonly RecoveryStageRecordV1[]
  /** Chronological monotonic transition log. */
  readonly transitions: readonly RecoveryStageTransitionV1[]
}

/** Optional parameters for awaiting a recovery stage barrier. */
export interface RecoveryGateWaitOptionsV1 {
  /** Optional abort signal to cancel awaiting on shutdown or timeout. */
  readonly signal?: AbortSignal
}

/**
 * Public read-only observer API for host restart recovery (`conductableRecoveryGateV1`).
 *
 * Exposes only observation and barrier waiting; stage completion reporting is restricted to the
 * internal per-owner reporter handle in `@conductable/session` (ADR-0012 §2).
 */
export interface RecoveryGateObserverV1 {
  /** Returns a point-in-time snapshot of all six stages and their transition log. */
  snapshot(): RecoveryGateSnapshotV1
  /**
   * Resolves once `stage` reaches a terminal completed state (`ready`, `degraded`, or `failed`),
   * or rejects if aborted via `options.signal` or host disposal.
   */
  waitFor(stage: RestartRecoveryStageV1, options?: RecoveryGateWaitOptionsV1): Promise<RecoveryStageRecordV1>
  /** Subscribes to stage start/completion transitions; returns an unsubscribe disposer. */
  subscribe(listener: (event: RecoveryStageTransitionV1) => void): () => void
}

const STAGE_SET: ReadonlySet<string> = new Set(RESTART_RECOVERY_STAGES)
const DEGRADABLE_STAGES: ReadonlySet<RestartRecoveryStageV1> = new Set([
  'provider-register-fence',
  'native-snapshot-reconcile',
])

/** Type guard checking whether `value` is a valid `RestartRecoveryStageV1`. */
export function isRestartRecoveryStage(value: unknown): value is RestartRecoveryStageV1 {
  return typeof value === 'string' && STAGE_SET.has(value)
}

/**
 * Checks whether `snapshot` proves strict, non-overlapping spec p.32 stage ordering:
 * all six stages present in order, stages 1/2/5/6 `ready` and stages 3/4 `ready` or `degraded`
 * (ADR-0012 §§1, 3), finite safe-integer sequences with `startSeq > prevCompleteSeq` and
 * `completeSeq > startSeq`.
 */
export function hasStrictStageOrdering(snapshot: RecoveryGateSnapshotV1): boolean {
  if (snapshot.stages.length !== RESTART_RECOVERY_STAGES.length) return false
  let prevCompleteSeq = -1
  for (let i = 0; i < RESTART_RECOVERY_STAGES.length; i += 1) {
    const expectedStage = RESTART_RECOVERY_STAGES[i]
    const record = snapshot.stages[i]
    if (!record || !expectedStage || record.stage !== expectedStage) return false
    const statusOk =
      record.status === 'ready' ||
      (record.status === 'degraded' && DEGRADABLE_STAGES.has(expectedStage))
    if (!statusOk) return false
    if (
      !Number.isSafeInteger(record.startSeq) ||
      !Number.isSafeInteger(record.completeSeq) ||
      record.startSeq === null ||
      record.completeSeq === null
    ) {
      return false
    }
    if (!(record.startSeq > prevCompleteSeq && record.completeSeq > record.startSeq)) {
      return false
    }
    prevCompleteSeq = record.completeSeq
  }
  return true
}
