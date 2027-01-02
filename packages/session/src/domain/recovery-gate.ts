/**
 * Host-level restart recovery gate runtime (`ADR-0012`, `spec p.32`, R08 `REC-01`).
 *
 * Exposes two strictly separated surfaces:
 * 1. Public read-only observer (`RecoveryGateObserverV1`, provided under `conductableRecoveryGateV1`):
 *    `snapshot()`, `waitFor(stage, options?)`, and `subscribe(listener)` — zero mutating methods.
 * 2. Internal per-owner reporter handle (`RecoveryStageReporterHandle`):
 *    each enabled stage owner registers for its owned stage(s) and reports `start` / `complete`.
 *
 * Enforces strict non-overlapping stage progression (`startSeq < completeSeq`,
 * `stage[i].completeSeq < stage[i + 1].startSeq`), restricts `degraded` to provider stages 3–4,
 * aggregates all registered owners per stage before advancing, redacts `detail` payloads before
 * storing or emitting, and cancels pending `waitFor` promises cleanly on disposal.
 */
import { conductableError, nowIsoTimestamp, type IsoTimestamp } from '@conductable/api-v1/common'
import {
  RESTART_RECOVERY_STAGES,
  type RecoveryGateObserverV1,
  type RecoveryGateSnapshotV1,
  type RecoveryGateWaitOptionsV1,
  type RecoveryStageRecordV1,
  type RecoveryStageStatusV1,
  type RecoveryStageTransitionV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'

/** Terminal completion status an owner may report for a stage. */
export type RecoveryOwnerOutcome = 'ready' | 'degraded' | 'failed'

/** Privileged per-owner handle used internally by stage owners to report start/completion. */
export interface RecoveryStageReporterHandle {
  /** Stable identifier of the registered stage owner (e.g., `'messaging'`, `'coordination'`). */
  readonly ownerId: string
  /** Stages this handle is authorized to report on. */
  readonly stages: readonly RestartRecoveryStageV1[]
  /** Signals that this owner has begun work for `stage` (requires all predecessor stages completed). */
  start(stage: RestartRecoveryStageV1, detail?: Readonly<Record<string, unknown>>): void
  /** Signals that this owner has finished `stage` with `'ready'`, `'degraded'` (stages 3–4 only), or `'failed'`. */
  complete(
    stage: RestartRecoveryStageV1,
    outcome: RecoveryOwnerOutcome,
    detail?: Readonly<Record<string, unknown>>,
  ): void
}

/** Full recovery gate runtime owned by `@conductable/session`. */
export interface RecoveryGateRuntime {
  /** Public read-only observer exposed on Cordis `ctx` under `conductableRecoveryGateV1`. */
  readonly observer: RecoveryGateObserverV1
  /** Registers an internal stage owner for one or more stages before those stages complete. */
  registerOwner(
    ownerId: string,
    stages: readonly RestartRecoveryStageV1[],
  ): RecoveryStageReporterHandle
  /**
   * Pre-declares required owner IDs for `stage` so the stage cannot complete `'ready'` until
   * every declared owner has registered and reported completion (ADR-0012 §1).
   */
  declareOwners(stage: RestartRecoveryStageV1, ownerIds: readonly string[]): void
  /**
   * Fails `stage` closed if it has not yet reached a terminal status (e.g. declared owner timeout).
   * Returns `true` if the stage transitioned to `'failed'`.
   */
  failStageIfIncomplete(
    stage: RestartRecoveryStageV1,
    detail?: Readonly<Record<string, unknown>>,
  ): boolean
  /** Disposes the gate, rejecting all pending `waitFor` promises cleanly without leaks. */
  dispose(): void
}

const DEGRADABLE_STAGES: ReadonlySet<RestartRecoveryStageV1> = new Set([
  'provider-register-fence',
  'native-snapshot-reconcile',
])
const VALID_OUTCOMES: ReadonlySet<string> = new Set(['ready', 'degraded', 'failed'])

const SENSITIVE_KEY_RE = /secret|token|password|passwd|apikey|api_key|auth|cookie|credential/i
const SECRET_VALUE_RE =
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|\bhttps?:\/\/[^\s"'`@]+:[^\s"'`@]+@[^\s"'`]+|\bsk-[A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b\d{6,}:[A-Za-z0-9_-]{30,}\b|\b(?:token|api_key|apikey|secret|password)\s*[=:]\s*[^\s,;]+/gi
const LOCAL_PATH_RE =
  /(?:\/Users\/|\/home\/|\/Volumes\/|\/root\/|\/tmp\/|\/private\/var\/folders\/)[^\s"'`]+|[A-Za-z]:\\Users\\[^\s"'`]+/g
const MAX_STRING_LEN = 240

function redactString(raw: string): string {
  const scrubbed = raw
    .replace(SECRET_VALUE_RE, '[REDACTED]')
    .replace(LOCAL_PATH_RE, '<REDACTED_PATH>')
  return scrubbed.length > MAX_STRING_LEN ? `${scrubbed.slice(0, MAX_STRING_LEN)}...` : scrubbed
}

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[TRUNCATED]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return redactString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return Object.freeze(value.slice(0, 32).map((item) => redactValue(item, depth + 1)))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactValue(v, depth + 1)
    }
    return Object.freeze(out)
  }
  return String(value)
}

function redactDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!detail) return undefined
  return redactValue(detail, 0) as Readonly<Record<string, unknown>>
}

interface MutableStageState {
  status: RecoveryStageStatusV1
  startSeq: number | null
  completeSeq: number | null
  startedAt: IsoTimestamp | null
  completedAt: IsoTimestamp | null
  detail: Record<string, unknown> | undefined
  readonly owners: Set<string>
  readonly ownerOutcomes: Map<string, RecoveryOwnerOutcome>
}

interface PendingWaiter {
  readonly stage: RestartRecoveryStageV1
  readonly resolve: (record: RecoveryStageRecordV1) => void
  readonly reject: (err: unknown) => void
  readonly cleanup: () => void
}

function isTerminalStatus(status: RecoveryStageStatusV1): boolean {
  return status === 'ready' || status === 'degraded' || status === 'failed'
}

/** Creates a new `RecoveryGateRuntime` with separated read-only observer and internal owner reporters. */
export function createRecoveryGate(
  options: {
    readonly now?: () => IsoTimestamp
    readonly expectedStageOwners?: Partial<Record<RestartRecoveryStageV1, readonly string[]>>
  } = {},
): RecoveryGateRuntime {
  const now = options.now ?? nowIsoTimestamp
  let disposed = false
  let seq = 0

  const stageStates = new Map<RestartRecoveryStageV1, MutableStageState>()
  for (const stage of RESTART_RECOVERY_STAGES) {
    const initialOwners = new Set<string>()
    for (const raw of options.expectedStageOwners?.[stage] ?? []) {
      const trimmed = raw.trim()
      if (trimmed) initialOwners.add(trimmed)
    }
    stageStates.set(stage, {
      status: 'pending',
      startSeq: null,
      completeSeq: null,
      startedAt: null,
      completedAt: null,
      detail: undefined,
      owners: initialOwners,
      ownerOutcomes: new Map(),
    })
  }

  const transitions: RecoveryStageTransitionV1[] = []
  const listeners = new Set<(event: RecoveryStageTransitionV1) => void>()
  const waiters = new Set<PendingWaiter>()

  const toPublicRecord = (stage: RestartRecoveryStageV1): RecoveryStageRecordV1 => {
    const s = stageStates.get(stage)!
    return {
      stage,
      status: s.status,
      startSeq: s.startSeq,
      completeSeq: s.completeSeq,
      startedAt: s.startedAt,
      completedAt: s.completedAt,
      ...(s.detail ? { detail: structuredClone(s.detail) } : {}),
    }
  }

  const emitTransition = (event: RecoveryStageTransitionV1): void => {
    const stored: RecoveryStageTransitionV1 = Object.freeze({
      ...event,
      ...(event.detail ? { detail: structuredClone(event.detail) } : {}),
    })
    transitions.push(stored)
    for (const listener of Array.from(listeners)) {
      try {
        listener({
          ...stored,
          ...(stored.detail ? { detail: structuredClone(stored.detail) } : {}),
        })
      } catch {
        // Isolate throwing observer subscribers so recovery gating is never disrupted.
      }
    }
  }

  const resolveWaitersFor = (stage: RestartRecoveryStageV1): void => {
    const record = toPublicRecord(stage)
    for (const waiter of Array.from(waiters)) {
      if (waiter.stage !== stage) continue
      waiters.delete(waiter)
      waiter.cleanup()
      waiter.resolve(record)
    }
  }

  const assertPredecessorsComplete = (stage: RestartRecoveryStageV1): void => {
    const idx = RESTART_RECOVERY_STAGES.indexOf(stage)
    for (let i = 0; i < idx; i += 1) {
      const predStage = RESTART_RECOVERY_STAGES[i]!
      const pred = stageStates.get(predStage)!
      const predOk =
        pred.status === 'ready' ||
        (pred.status === 'degraded' && DEGRADABLE_STAGES.has(predStage))
      if (!predOk) {
        throw conductableError(
          'CONFLICT',
          `ADR-0012 startup order violation: cannot start '${stage}' while predecessor '${predStage}' is '${pred.status}'`,
        )
      }
    }
  }

  const mergeDetail = (
    state: MutableStageState,
    ownerId: string,
    detail: Readonly<Record<string, unknown>> | undefined,
  ): void => {
    const safe = redactDetail(detail)
    if (!safe) return
    if (!state.detail) state.detail = {}
    state.detail[ownerId] = safe
  }

  const observer: RecoveryGateObserverV1 = Object.freeze({
    snapshot(): RecoveryGateSnapshotV1 {
      return {
        stages: RESTART_RECOVERY_STAGES.map((stage) => toPublicRecord(stage)),
        transitions: transitions.map((t) => ({
          ...t,
          ...(t.detail ? { detail: structuredClone(t.detail) } : {}),
        })),
      }
    },

    waitFor(
      stage: RestartRecoveryStageV1,
      waitOptions?: RecoveryGateWaitOptionsV1,
    ): Promise<RecoveryStageRecordV1> {
      const current = stageStates.get(stage)
      if (!current) {
        return Promise.reject(conductableError('INVALID', `Unknown recovery stage: ${String(stage)}`))
      }
      if (isTerminalStatus(current.status)) {
        return Promise.resolve(toPublicRecord(stage))
      }
      if (disposed) {
        return Promise.reject(conductableError('UNAVAILABLE', 'Recovery gate disposed'))
      }
      const signal = waitOptions?.signal
      if (signal?.aborted) {
        return Promise.reject(conductableError('UNAVAILABLE', `Aborted waiting for recovery stage '${stage}'`))
      }
      return new Promise<RecoveryStageRecordV1>((resolve, reject) => {
        const onAbort = () => {
          waiters.delete(waiter)
          reject(conductableError('UNAVAILABLE', `Aborted waiting for recovery stage '${stage}'`))
        }
        const waiter: PendingWaiter = {
          stage,
          resolve,
          reject,
          cleanup: () => {
            signal?.removeEventListener('abort', onAbort)
          },
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        waiters.add(waiter)
      })
    },

    subscribe(listener: (event: RecoveryStageTransitionV1) => void): () => void {
      if (disposed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  })

  const registerOwner = (
    ownerId: string,
    stages: readonly RestartRecoveryStageV1[],
  ): RecoveryStageReporterHandle => {
    const trimmedOwner = ownerId.trim()
    if (!trimmedOwner) {
      throw conductableError('INVALID', 'Recovery stage ownerId must be non-empty')
    }
    if (stages.length === 0) {
      throw conductableError('INVALID', 'Recovery stage owner must register at least one stage')
    }
    const ownedStages = new Set<RestartRecoveryStageV1>()
    for (const stage of stages) {
      const state = stageStates.get(stage)
      if (!state) {
        throw conductableError('INVALID', `Unknown recovery stage: ${String(stage)}`)
      }
      if (isTerminalStatus(state.status)) {
        throw conductableError(
          'CONFLICT',
          `Cannot register owner '${trimmedOwner}' for already-completed stage '${stage}'`,
        )
      }
      ownedStages.add(stage)
    }
    for (const stage of ownedStages) {
      stageStates.get(stage)!.owners.add(trimmedOwner)
    }

    return Object.freeze({
      ownerId: trimmedOwner,
      stages: Object.freeze([...ownedStages]),

      start(stage: RestartRecoveryStageV1, detail?: Readonly<Record<string, unknown>>): void {
        if (disposed) {
          throw conductableError('UNAVAILABLE', 'Recovery gate disposed')
        }
        if (!ownedStages.has(stage)) {
          throw conductableError('FORBIDDEN', `Owner '${trimmedOwner}' is not registered for stage '${stage}'`)
        }
        const state = stageStates.get(stage)!
        if (isTerminalStatus(state.status)) {
          throw conductableError('CONFLICT', `Stage '${stage}' is already terminal ('${state.status}')`)
        }
        assertPredecessorsComplete(stage)
        mergeDetail(state, trimmedOwner, detail)
        if (state.status === 'pending') {
          const at = now()
          seq += 1
          state.status = 'running'
          state.startSeq = seq
          state.startedAt = at
          emitTransition({
            seq,
            stage,
            phase: 'start',
            status: 'running',
            at,
            ...(state.detail ? { detail: { ...state.detail } } : {}),
          })
        }
      },

      complete(
        stage: RestartRecoveryStageV1,
        outcome: RecoveryOwnerOutcome,
        detail?: Readonly<Record<string, unknown>>,
      ): void {
        if (disposed) {
          throw conductableError('UNAVAILABLE', 'Recovery gate disposed')
        }
        if (!ownedStages.has(stage)) {
          throw conductableError('FORBIDDEN', `Owner '${trimmedOwner}' is not registered for stage '${stage}'`)
        }
        if (typeof outcome !== 'string' || !VALID_OUTCOMES.has(outcome)) {
          throw conductableError(
            'INVALID',
            `Invalid recovery stage outcome '${String(outcome)}' (expected 'ready', 'degraded', or 'failed')`,
          )
        }
        if (outcome === 'degraded' && !DEGRADABLE_STAGES.has(stage)) {
          throw conductableError(
            'INVALID',
            `Stage '${stage}' cannot complete as 'degraded' (only provider stages 3–4 may degrade)`,
          )
        }
        const state = stageStates.get(stage)!
        if (state.status === 'pending') {
          throw conductableError('CONFLICT', `Stage '${stage}' must be started before completing`)
        }
        if (isTerminalStatus(state.status)) {
          throw conductableError('CONFLICT', `Stage '${stage}' is already terminal ('${state.status}')`)
        }
        mergeDetail(state, trimmedOwner, detail)
        state.ownerOutcomes.set(trimmedOwner, outcome)

        // Any owner failure immediately fails the stage closed.
        if (outcome === 'failed') {
          const at = now()
          seq += 1
          state.status = 'failed'
          state.completeSeq = seq
          state.completedAt = at
          emitTransition({
            seq,
            stage,
            phase: 'complete',
            status: 'failed',
            at,
            ...(state.detail ? { detail: { ...state.detail } } : {}),
          })
          resolveWaitersFor(stage)
          return
        }

        // Advance stage only when EVERY registered owner for this stage has reported completion.
        for (const owner of state.owners) {
          if (!state.ownerOutcomes.has(owner)) return
        }

        const anyDegraded = [...state.ownerOutcomes.values()].some((o) => o === 'degraded')
        const finalStatus: RecoveryStageStatusV1 = anyDegraded ? 'degraded' : 'ready'
        const at = now()
        seq += 1
        state.status = finalStatus
        state.completeSeq = seq
        state.completedAt = at
        emitTransition({
          seq,
          stage,
          phase: 'complete',
          status: finalStatus,
          at,
          ...(state.detail ? { detail: { ...state.detail } } : {}),
        })
        resolveWaitersFor(stage)
      },
    })
  }

  const declareOwners = (stage: RestartRecoveryStageV1, ownerIds: readonly string[]): void => {
    if (disposed) {
      throw conductableError('UNAVAILABLE', 'Recovery gate disposed')
    }
    const state = stageStates.get(stage)
    if (!state) {
      throw conductableError('INVALID', `Unknown recovery stage: ${String(stage)}`)
    }
    if (isTerminalStatus(state.status)) {
      throw conductableError('CONFLICT', `Cannot declare owners for already-completed stage '${stage}'`)
    }
    for (const raw of ownerIds) {
      const trimmed = raw.trim()
      if (trimmed) state.owners.add(trimmed)
    }
  }

  const failStageIfIncomplete = (
    stage: RestartRecoveryStageV1,
    detail?: Readonly<Record<string, unknown>>,
  ): boolean => {
    if (disposed) return false
    const state = stageStates.get(stage)
    if (!state || isTerminalStatus(state.status)) return false
    const missingOwners = [...state.owners].filter((owner) => !state.ownerOutcomes.has(owner))
    const at = now()
    if (state.status === 'pending') {
      seq += 1
      state.startSeq = seq
      state.startedAt = at
    }
    mergeDetail(state, 'recovery-gate', { ...detail, ...(missingOwners.length > 0 ? { missingOwners } : {}) })
    seq += 1
    state.status = 'failed'
    state.completeSeq = seq
    state.completedAt = at
    emitTransition({ seq, stage, phase: 'complete', status: 'failed', at, ...(state.detail ? { detail: { ...state.detail } } : {}) })
    resolveWaitersFor(stage)
    return true
  }

  return {
    observer,
    registerOwner,
    declareOwners,
    failStageIfIncomplete,
    dispose(): void {
      if (disposed) return
      disposed = true
      listeners.clear()
      for (const waiter of Array.from(waiters)) {
        waiters.delete(waiter)
        waiter.cleanup()
        waiter.reject(conductableError('UNAVAILABLE', 'Recovery gate disposed'))
      }
    },
  }
}
