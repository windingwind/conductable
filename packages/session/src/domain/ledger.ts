/**
 * Durable session command ledger keyed by `(namespace, requestId)` (ADR-0007 §7, directive §4).
 * Reserves `state: 'reserved'` in the repository and publishes the shared in-flight promise BEFORE
 * entering provider or resolver code, derives a unique deterministic correlation ID for providers,
 * verifies `(provider, epoch, session)` on settlement, and recovers unresolved entries as `in-doubt`.
 */
import { createHash } from 'node:crypto'
import {
  conductableError,
  fail,
  ledgerConflictError,
  matchLedgerKey,
  nowIsoTimestamp,
  ok,
  type ConductableErrorV1,
  type IdentityNamespace,
  type IsoTimestamp,
  type LedgerKeyV1,
  type PayloadDigest,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import type {
  CreateSessionReceiptDataV1,
  ProviderInstanceId,
  RuntimeEventV1,
  SessionCommandOperation,
  SessionCommandReceiptV1,
  SessionCommandRecordV1,
  SessionId,
  SessionToolBindingV1,
} from '@conductable/api-v1/session'
import { makeLedgerKey, type LedgerRecord, type SessionRepository } from '../infra/repository.js'

/** Metadata required to reserve a new command entry in the ledger. */
export interface LedgerReservationMeta {
  /** Authenticated identity namespace. */
  readonly namespace: IdentityNamespace
  /** Caller-supplied idempotency key. */
  readonly requestId: RequestId
  /** Operation name (`create` or a `RuntimeCommandKind`). */
  readonly operation: SessionCommandOperation
  /** Target provider instance ID. */
  readonly providerInstanceId: ProviderInstanceId
  /** Active provider registration epoch at dispatch time. */
  readonly dispatchEpoch: number
  /** Canonical RFC 8785 payload digest (`commandPayloadDigest`). */
  readonly payloadDigest: PayloadDigest
  /** Target canonical session ID when known before dispatch. */
  readonly sessionId?: SessionId
}

/** Resolved caller-facing metadata returned when a provider `command.settled` event matches a ledger entry. */
export interface SettledCommandInfo {
  /** Owning identity namespace. */
  readonly namespace: IdentityNamespace
  /** Caller's original `requestId`. */
  readonly callerRequestId: RequestId
  /** Updated ledger record. */
  readonly record: SessionCommandRecordV1
}

/** Result of atomically claiming or joining a ledger reservation (M2). */
export type LedgerReserveResult =
  | { readonly kind: 'reserved'; readonly handle: LedgerReservationHandle }
  | { readonly kind: 'joined'; readonly promise: Promise<ResultV1<SessionCommandReceiptV1>> }
  | { readonly kind: 'replayed'; readonly receipt: ResultV1<SessionCommandReceiptV1> }
  | { readonly kind: 'conflict'; readonly error: ConductableErrorV1 }

/** Handle returned by `CommandLedger.reserve` for driving the `reserved -> dispatched -> settled` lifecycle. */
export interface LedgerReservationHandle {
  /** Deterministic provider-facing correlation ID (never the caller's raw `requestId`). */
  readonly correlationId: RequestId
  /** Shared promise resolved when this reservation completes or fails (reused by concurrent duplicates). */
  readonly promise: Promise<ResultV1<SessionCommandReceiptV1>>
  /**
   * Transitions the persisted record from `reserved` to `dispatched`.
   * Returns `false` if the reservation was already marked `in-doubt`/reloaded and must not be dispatched.
   */
  markDispatched(): boolean
  /** Finalizes the reservation after provider acceptance, applying any matching early settlement or reload `in-doubt`. */
  finishAccepted(update?: {
    readonly sessionId?: SessionId
    readonly created?: CreateSessionReceiptDataV1
    readonly toolBinding?: SessionToolBindingV1
  }): ResultV1<SessionCommandReceiptV1>
  /** Finalizes the reservation as `failed` with `error`. */
  finishFailed(error: ConductableErrorV1): ResultV1<SessionCommandReceiptV1>
  /** Finalizes the reservation as `in-doubt` with `error`. */
  finishInDoubt(error: ConductableErrorV1): ResultV1<SessionCommandReceiptV1>
}

interface ValidatedSettlement {
  readonly outcome: 'completed' | 'failed' | 'in-doubt'
  readonly updatedAt: IsoTimestamp
  readonly sessionId?: SessionId
  readonly error?: ConductableErrorV1
  readonly deferredEvent?: Extract<RuntimeEventV1, { readonly kind: 'command.settled' }>
}

interface InFlightEntry {
  readonly meta: LedgerReservationMeta
  readonly correlationId: RequestId
  readonly promise: Promise<ResultV1<SessionCommandReceiptV1>>
  reloaded: boolean
  earlySettlement?: ValidatedSettlement
  pendingCreateSettlements?: Map<SessionId | '', ValidatedSettlement>
}

function noop(): void {}

/** Derives a deterministic provider-facing correlation ID unique per `(namespace, requestId)`. */
export function deriveCorrelationId(namespace: IdentityNamespace, requestId: RequestId): RequestId {
  const hash = createHash('sha256').update(makeLedgerKey(namespace, requestId), 'utf8').digest('hex')
  return `corr_v1_${hash.slice(0, 32)}` as RequestId
}

/** Derives a deterministic follow-up correlation ID (e.g. held `initialPrompt` after `confirm`). */
export function deriveFollowupCorrelationId(correlationId: RequestId, suffix: string): RequestId {
  const hash = createHash('sha256').update(`${correlationId}:${suffix}`, 'utf8').digest('hex')
  return `corr_v1_${hash.slice(0, 32)}` as RequestId
}

/** Coordinates namespace-isolated idempotent session commands backed by a `SessionRepository`. */
export class CommandLedger {
  private readonly inFlight = new Map<string, InFlightEntry>()
  private readonly correlationIndex = new Map<RequestId, { readonly namespace: IdentityNamespace; readonly requestId: RequestId }>()

  constructor(
    private readonly repo: SessionRepository,
    private readonly clock: () => IsoTimestamp = nowIsoTimestamp,
    private readonly onDeferredSettlement?: (
      event: Extract<RuntimeEventV1, { readonly kind: 'command.settled' }>,
      namespace: IdentityNamespace,
    ) => void,
  ) {
    this.recoverUnresolved()
  }

  private recoverUnresolved(): void {
    const now = this.clock()
    for (const stored of this.repo.listLedger()) {
      this.correlationIndex.set(stored.correlationId, {
        namespace: stored.namespace,
        requestId: stored.record.requestId,
      })
      if (stored.record.state !== 'reserved' && stored.record.state !== 'dispatched') continue
      const err = conductableError('IN_DOUBT', 'Recovered unresolved command after restart; reconcile via snapshot')
      this.repo.putLedger({
        ...stored,
        record: { ...stored.record, state: 'in-doubt', updatedAt: now, error: err },
      })
    }
  }

  /** Reads the public `SessionCommandRecordV1` for `(namespace, requestId)`. */
  getRecord(namespace: IdentityNamespace, requestId: RequestId): SessionCommandRecordV1 | undefined {
    return this.repo.getLedger(namespace, requestId)?.record
  }

  /** Looks up `(namespace, requestId, payloadDigest)` in in-flight and persisted history (ADR-0007 §7 step 2). */
  async lookup(key: LedgerKeyV1): Promise<ResultV1<SessionCommandReceiptV1> | undefined> {
    const composite = makeLedgerKey(key.namespace, key.requestId)
    const active = this.inFlight.get(composite)
    if (active) {
      const storedKey: LedgerKeyV1 = {
        namespace: active.meta.namespace,
        requestId: active.meta.requestId,
        payloadDigest: active.meta.payloadDigest,
      }
      if (matchLedgerKey(storedKey, key) === 'conflict') return fail(ledgerConflictError(key.requestId))
      const res = await active.promise
      return res.ok ? ok({ ...res.value, replayed: true }) : res
    }
    const existing = this.repo.getLedger(key.namespace, key.requestId)
    if (!existing) return undefined
    const storedKey: LedgerKeyV1 = {
      namespace: existing.namespace,
      requestId: existing.record.requestId,
      payloadDigest: existing.record.payloadDigest,
    }
    if (matchLedgerKey(storedKey, key) === 'conflict') return fail(ledgerConflictError(key.requestId))
    return ok({ ...existing.record, replayed: true })
  }

  /**
   * Synchronously claims a new `reserved` entry or returns an existing in-flight/persisted entry
   * (joining on digest match, returning `conflict` on mismatch) BEFORE entering provider code (M2).
   */
  reserve(meta: LedgerReservationMeta): LedgerReserveResult {
    const composite = makeLedgerKey(meta.namespace, meta.requestId)
    const incomingKey: LedgerKeyV1 = {
      namespace: meta.namespace,
      requestId: meta.requestId,
      payloadDigest: meta.payloadDigest,
    }
    const existingActive = this.inFlight.get(composite)
    if (existingActive) {
      const storedKey: LedgerKeyV1 = {
        namespace: existingActive.meta.namespace,
        requestId: existingActive.meta.requestId,
        payloadDigest: existingActive.meta.payloadDigest,
      }
      if (matchLedgerKey(storedKey, incomingKey) === 'conflict') {
        return { kind: 'conflict', error: ledgerConflictError(meta.requestId) }
      }
      return { kind: 'joined', promise: existingActive.promise }
    }
    const existingStored = this.repo.getLedger(meta.namespace, meta.requestId)
    if (existingStored) {
      const storedKey: LedgerKeyV1 = {
        namespace: existingStored.namespace,
        requestId: existingStored.record.requestId,
        payloadDigest: existingStored.record.payloadDigest,
      }
      if (matchLedgerKey(storedKey, incomingKey) === 'conflict') {
        return { kind: 'conflict', error: ledgerConflictError(meta.requestId) }
      }
      return { kind: 'replayed', receipt: ok({ ...existingStored.record, replayed: true }) }
    }

    const correlationId = deriveCorrelationId(meta.namespace, meta.requestId)
    const now = this.clock()

    const initialRecord: SessionCommandRecordV1 = {
      requestId: meta.requestId,
      operation: meta.operation,
      payloadDigest: meta.payloadDigest,
      state: 'reserved',
      createdAt: now,
      updatedAt: now,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    }
    const stored: LedgerRecord = {
      namespace: meta.namespace,
      correlationId,
      providerInstanceId: meta.providerInstanceId,
      dispatchEpoch: meta.dispatchEpoch,
      record: initialRecord,
    }
    const reserveOutcome = this.repo.reserveLedger(stored)
    if (!reserveOutcome.inserted) {
      const existing = reserveOutcome.existing
      const storedKey: LedgerKeyV1 = {
        namespace: existing.namespace,
        requestId: existing.record.requestId,
        payloadDigest: existing.record.payloadDigest,
      }
      if (matchLedgerKey(storedKey, incomingKey) === 'conflict') {
        return { kind: 'conflict', error: ledgerConflictError(meta.requestId) }
      }
      return { kind: 'replayed', receipt: ok({ ...existing.record, replayed: true }) }
    }
    this.correlationIndex.set(correlationId, { namespace: meta.namespace, requestId: meta.requestId })

    let resolveShared: (res: ResultV1<SessionCommandReceiptV1>) => void = noop
    const promise = new Promise<ResultV1<SessionCommandReceiptV1>>(resolve => { resolveShared = resolve })
    const entry: InFlightEntry = { meta, correlationId, promise, reloaded: false }
    this.inFlight.set(composite, entry)

    const persistAndResolve = (nextRecord: SessionCommandRecordV1): ResultV1<SessionCommandReceiptV1> => {
      this.repo.putLedger({ ...stored, record: nextRecord })
      if (this.inFlight.get(composite) === entry) this.inFlight.delete(composite)
      const receipt: ResultV1<SessionCommandReceiptV1> = ok({ ...nextRecord, replayed: false })
      resolveShared(receipt)
      return receipt
    }

    return {
      kind: 'reserved',
      handle: {
        correlationId,
        promise,
        markDispatched: () => {
          if (entry.reloaded) return false
          const cur = this.repo.getLedger(meta.namespace, meta.requestId)
          if (!cur || cur.record.state !== 'reserved') return false
          this.repo.putLedger({ ...cur, record: { ...cur.record, state: 'dispatched', updatedAt: this.clock() } })
          return true
        },
        finishAccepted: update => {
          const cur = this.repo.getLedger(meta.namespace, meta.requestId)?.record ?? initialRecord
          const early =
            meta.sessionId === undefined
              ? ((update?.sessionId ? entry.pendingCreateSettlements?.get(update.sessionId) : undefined) ??
                  entry.pendingCreateSettlements?.get(''))
              : entry.earlySettlement
          const reloadInDoubt = !early && entry.reloaded
          const state = early ? early.outcome : reloadInDoubt ? 'in-doubt' : 'dispatched'
          const error = early
            ? early.error
            : reloadInDoubt
              ? conductableError('IN_DOUBT', 'Provider unloaded or reloaded before command settled; reconcile via snapshot')
              : undefined
          const nextRecord: SessionCommandRecordV1 = {
            ...cur,
            state,
            updatedAt: early ? early.updatedAt : this.clock(),
            ...(update?.sessionId ? { sessionId: update.sessionId } : {}),
            ...(update?.created ? { created: update.created } : {}),
            ...(update?.toolBinding ? { toolBinding: update.toolBinding } : {}),
            ...(error ? { error } : {}),
          }
          const receipt = persistAndResolve(nextRecord)
          if (early?.deferredEvent) {
            this.onDeferredSettlement?.({ ...early.deferredEvent, requestId: meta.requestId }, meta.namespace)
          }
          return receipt
        },
        finishFailed: error => {
          const cur = this.repo.getLedger(meta.namespace, meta.requestId)?.record ?? initialRecord
          return persistAndResolve({ ...cur, state: 'failed', updatedAt: this.clock(), error })
        },
        finishInDoubt: error => {
          const cur = this.repo.getLedger(meta.namespace, meta.requestId)?.record ?? initialRecord
          return persistAndResolve({ ...cur, state: 'in-doubt', updatedAt: this.clock(), error })
        },
      },
    }
  }

  /**
   * Settles a command ONLY when `correlationId` matches an existing reservation/record with matching
   * `providerInstanceId`, `registrationEpoch`, and (when supplied) target `sessionId` (M3).
   * Early settlements for `create` (target ref not yet known) are deferred until `finishAccepted`
   * confirms the created session ref. Terminal records (`completed` / `failed`) ignore later settlements.
   */
  settle(
    correlationId: RequestId,
    providerInstanceId: ProviderInstanceId,
    registrationEpoch: number,
    sessionId: SessionId | undefined,
    outcome: 'completed' | 'failed' | 'in-doubt',
    error?: ConductableErrorV1,
    rawEvent?: Extract<RuntimeEventV1, { readonly kind: 'command.settled' }>,
  ): SettledCommandInfo | undefined {
    const owner = this.correlationIndex.get(correlationId)
    if (!owner) return undefined

    const composite = makeLedgerKey(owner.namespace, owner.requestId)
    const active = this.inFlight.get(composite)
    if (active) {
      if (active.meta.providerInstanceId !== providerInstanceId) return undefined
      if (active.meta.dispatchEpoch !== registrationEpoch) return undefined
      const now = this.clock()
      // Create has no known target ref until receipt: keep the first candidate per session key until finishAccepted selects it.
      if (active.meta.sessionId === undefined) {
        const key: SessionId | '' = sessionId ?? ''
        const candidates = active.pendingCreateSettlements ?? new Map<SessionId | '', ValidatedSettlement>()
        active.pendingCreateSettlements = candidates
        if (!candidates.has(key)) {
          candidates.set(key, {
            outcome,
            updatedAt: now,
            ...(sessionId ? { sessionId } : {}),
            ...(error ? { error } : {}),
            ...(rawEvent ? { deferredEvent: rawEvent } : {}),
          })
        }
        return undefined
      }
      if (active.earlySettlement !== undefined) return undefined
      if (sessionId !== undefined && active.meta.sessionId !== sessionId) {
        return undefined
      }
      active.earlySettlement = { outcome, updatedAt: now, ...(sessionId ? { sessionId } : {}), ...(error ? { error } : {}) }
      const cur = this.repo.getLedger(owner.namespace, owner.requestId)?.record
      if (!cur) return undefined
      return {
        namespace: owner.namespace,
        callerRequestId: owner.requestId,
        record: { ...cur, state: outcome, updatedAt: now, ...(error ? { error } : {}) },
      }
    }

    const stored = this.repo.getLedger(owner.namespace, owner.requestId)
    if (!stored) return undefined
    if (stored.providerInstanceId !== providerInstanceId || stored.dispatchEpoch !== registrationEpoch) return undefined
    // Reject contradictory later settlements on terminal records.
    if (stored.record.state === 'completed' || stored.record.state === 'failed') return undefined
    if (sessionId !== undefined && stored.record.sessionId !== undefined && stored.record.sessionId !== sessionId) {
      return undefined
    }
    const nextRecord: SessionCommandRecordV1 = {
      ...stored.record,
      state: outcome,
      updatedAt: this.clock(),
      ...(error ? { error } : {}),
    }
    this.repo.putLedger({ ...stored, record: nextRecord })
    return { namespace: owner.namespace, callerRequestId: owner.requestId, record: nextRecord }
  }

  /** Marks active in-flight dispatches and persisted `reserved`/`dispatched` entries as `in-doubt` on unload/reload. */
  markUnsettledInDoubt(providerId: ProviderInstanceId): number {
    const now = this.clock()
    let updated = 0
    for (const active of this.inFlight.values()) {
      if (active.meta.providerInstanceId === providerId) active.reloaded = true
    }
    for (const stored of this.repo.listLedger()) {
      if (stored.providerInstanceId !== providerId) continue
      if (stored.record.state !== 'reserved' && stored.record.state !== 'dispatched') continue
      this.repo.putLedger({
        ...stored,
        record: {
          ...stored.record,
          state: 'in-doubt',
          updatedAt: now,
          error: conductableError('IN_DOUBT', 'Provider unloaded or reloaded before command settled; reconcile via snapshot'),
        },
      })
      updated += 1
    }
    return updated
  }
}
