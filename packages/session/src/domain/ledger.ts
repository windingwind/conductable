/**
 * Durable command ledger keyed by `(caller, requestId)` (directive §4 step 2).
 * Reserves in the repository and publishes the shared in-flight promise BEFORE entering provider code
 * (M2), derives a deterministic per-namespace dispatch ID for providers, verifies (provider, epoch,
 * session) on settlement (M3), and recovers unresolved reservations as `IN_DOUBT`.
 */
import { createHash } from 'node:crypto'
import {
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type ConductableErrorV1,
  type IsoTimestamp,
  type RequestId,
} from '@conductable/api-v1/common'
import type {
  CommandStatusV1,
  ProviderInstanceId,
  RuntimeCommandKind,
  SessionId,
} from '@conductable/api-v1/session'
import { makeLedgerKey, type LedgerRecord, type SessionRepository } from '../infra/repository.js'

/** Descriptor identifying a ledgered command invocation. */
export interface LedgerCommandMeta {
  /** Caller-supplied idempotency key (unique within `caller`'s namespace). */
  readonly requestId: RequestId
  /** Host-bound caller identifier (identity namespace). */
  readonly caller: string
  /** Operation name (`create` or a `RuntimeCommandKind`). */
  readonly operation: 'create' | RuntimeCommandKind
  /** Target provider instance ID. */
  readonly providerInstanceId: ProviderInstanceId
  /** Active provider registration epoch at dispatch time. */
  readonly dispatchEpoch: number
  /** Canonical SHA-256 digest of the normalized command payload. */
  readonly payloadDigest: string
  /** Target canonical session ID when known before dispatch. */
  readonly sessionId?: SessionId
}

/** Partial lookup descriptor used before provider/session resolution (M1). */
export interface LedgerLookupKey {
  /** Caller-supplied idempotency key. */
  readonly requestId: RequestId
  /** Host-bound caller identifier (identity namespace). */
  readonly caller: string
  /** Operation name (`create` or a `RuntimeCommandKind`). */
  readonly operation: 'create' | RuntimeCommandKind
  /** Canonical SHA-256 digest of the normalized command payload. */
  readonly payloadDigest: string
  /** Target provider instance ID when specified on the command (e.g. `create`). */
  readonly providerInstanceId?: ProviderInstanceId
  /** Target canonical session ID when specified on the command. */
  readonly sessionId?: SessionId
}

/** Resolved caller-facing identity for a settled dispatch request ID. */
export interface SettledCommandInfo {
  /** Owning caller namespace. */
  readonly caller: string
  /** Caller's original `requestId`. */
  readonly callerRequestId: RequestId
  /** Updated command status. */
  readonly status: CommandStatusV1
}

interface ValidatedSettlement {
  readonly outcome: 'completed' | 'failed' | 'in-doubt'
  readonly updatedAt: IsoTimestamp
  readonly error?: ConductableErrorV1
  readonly detail?: Readonly<Record<string, unknown>>
}

interface InFlightCommand {
  readonly meta: LedgerCommandMeta
  readonly dispatchRequestId: RequestId
  readonly promise: Promise<CommandReceiptV1<unknown>>
  reloaded: boolean
  earlySettlement?: ValidatedSettlement
}

function canonicalizeValue(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalizeValue).join(',')}]`
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec)
    .filter(k => rec[k] !== undefined)
    .toSorted()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeValue(rec[k])}`).join(',')}}`
}

/** Computes a deterministic SHA-256 digest over canonical sorted-key JSON for payload conflict detection. */
export function computePayloadDigest(payload: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalizeValue(payload), 'utf8').digest('hex')}`
}

/** Derives a deterministic provider-facing dispatch ID from `(caller, requestId)` so namespaces never collide. */
export function deriveDispatchRequestId(caller: string, requestId: RequestId): RequestId {
  const hash = createHash('sha256').update(makeLedgerKey(caller, requestId), 'utf8').digest('hex')
  return `dsp_v1_${hash.slice(0, 32)}` as RequestId
}

function matchesLookup(
  existing: {
    readonly operation: 'create' | RuntimeCommandKind
    readonly providerInstanceId: ProviderInstanceId
    readonly payloadDigest: string
    readonly sessionId?: SessionId
  },
  key: LedgerLookupKey,
): boolean {
  if (existing.operation !== key.operation || existing.payloadDigest !== key.payloadDigest) return false
  if (key.providerInstanceId !== undefined && existing.providerInstanceId !== key.providerInstanceId) return false
  return existing.sessionId === key.sessionId
}

function conflictReceipt<TData>(requestId: RequestId): CommandReceiptV1<TData> {
  return {
    requestId,
    status: 'rejected',
    error: conductableError('CONFLICT', 'requestId already used for a different operation, provider, session, or payload'),
  }
}

function noop(): void {}

/** Coordinates caller-namespaced idempotent command execution and settlement backed by a `SessionRepository`. */
export class CommandLedger {
  private readonly inFlight = new Map<string, InFlightCommand>()
  private readonly dispatchIndex = new Map<RequestId, { readonly caller: string; readonly requestId: RequestId }>()

  constructor(
    private readonly repo: SessionRepository,
    private readonly clock: () => IsoTimestamp = nowIsoTimestamp,
  ) {
    this.recoverReservations()
  }

  private recoverReservations(): void {
    const now = this.clock()
    for (const record of this.repo.listLedger()) {
      this.dispatchIndex.set(record.dispatchRequestId, {
        caller: record.caller,
        requestId: record.status.requestId,
      })
      if (!record.reserved) continue
      const err = conductableError('IN_DOUBT', 'Recovered unresolved command reservation; reconcile via snapshot')
      this.repo.putLedger({
        ...record,
        reserved: false,
        receipt: { requestId: record.status.requestId, status: 'in-doubt', error: err },
        status: { ...record.status, receiptStatus: 'in-doubt', state: 'in-doubt', updatedAt: now, error: err },
      })
    }
  }

  /** Looks up current ledger status for `(caller, requestId)`. */
  getStatus(caller: string, requestId: RequestId): CommandStatusV1 | undefined {
    return this.repo.getLedger(caller, requestId)?.status
  }

  /** Looks up the full stored `LedgerRecord` for `(caller, requestId)`. */
  getRecord(caller: string, requestId: RequestId): LedgerRecord | undefined {
    return this.repo.getLedger(caller, requestId)
  }

  /** Looks up `(caller, requestId)` in-flight and persisted entries; never reveals another caller's records. */
  lookup<TData = Readonly<Record<string, unknown>>>(
    key: LedgerLookupKey,
  ): Promise<CommandReceiptV1<TData>> | CommandReceiptV1<TData> | undefined {
    const composite = makeLedgerKey(key.caller, key.requestId)
    const active = this.inFlight.get(composite)
    if (active) {
      return matchesLookup(active.meta, key)
        ? (active.promise as Promise<CommandReceiptV1<TData>>)
        : conflictReceipt<TData>(key.requestId)
    }
    const existing = this.repo.getLedger(key.caller, key.requestId)
    if (existing) {
      const scope = {
        operation: existing.status.operation,
        providerInstanceId: existing.status.providerInstanceId,
        payloadDigest: existing.payloadDigest,
        ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      }
      return matchesLookup(scope, key)
        ? (existing.receipt as CommandReceiptV1<TData>)
        : conflictReceipt<TData>(key.requestId)
    }
    return undefined
  }

  /**
   * Synchronously reserves `(caller, requestId)` in the repository and publishes the shared in-flight
   * promise BEFORE entering `dispatch(dispatchRequestId)` (M2, directive §4).
   */
  run<TData = Readonly<Record<string, unknown>>>(
    meta: LedgerCommandMeta,
    dispatch: (dispatchRequestId: RequestId) => Promise<CommandReceiptV1<TData>>,
  ): Promise<CommandReceiptV1<TData>> {
    const hit = this.lookup<TData>(meta)
    if (hit !== undefined) return Promise.resolve(hit)

    const composite = makeLedgerKey(meta.caller, meta.requestId)
    const dispatchRequestId = deriveDispatchRequestId(meta.caller, meta.requestId)
    this.writeReservation(meta, dispatchRequestId)
    this.dispatchIndex.set(dispatchRequestId, { caller: meta.caller, requestId: meta.requestId })

    let resolveShared: (receipt: CommandReceiptV1<TData>) => void = noop
    const sharedPromise = new Promise<CommandReceiptV1<TData>>(resolve => { resolveShared = resolve })
    const entry: InFlightCommand = { meta, dispatchRequestId, promise: sharedPromise, reloaded: false }
    this.inFlight.set(composite, entry)

    let dispatchPromise: Promise<CommandReceiptV1<TData>>
    try {
      dispatchPromise = dispatch(dispatchRequestId)
    } catch {
      const err = conductableError('IN_DOUBT', `Uncertain outcome for '${meta.operation}'; reconcile via snapshot`)
      const receipt: CommandReceiptV1<TData> = { requestId: meta.requestId, status: 'in-doubt', error: err }
      this.finalizeRecord(entry, receipt)
      this.inFlight.delete(composite)
      resolveShared(receipt)
      return sharedPromise
    }

    void dispatchPromise.then(
      rawReceipt => {
        // Normalize provider's dispatchRequestId back to caller's original requestId.
        const receipt: CommandReceiptV1<TData> = { ...rawReceipt, requestId: meta.requestId }
        this.finalizeRecord(entry, receipt)
        this.inFlight.delete(composite)
        resolveShared(receipt)
      },
      () => {
        const err = conductableError('IN_DOUBT', `Uncertain outcome for '${meta.operation}'; reconcile via snapshot`)
        const receipt: CommandReceiptV1<TData> = { requestId: meta.requestId, status: 'in-doubt', error: err }
        this.finalizeRecord(entry, receipt)
        this.inFlight.delete(composite)
        resolveShared(receipt)
      },
    )

    return sharedPromise
  }

  /**
   * Settles a command ONLY when `dispatchRequestId` matches an existing reservation/record with the
   * same `providerInstanceId`, `registrationEpoch`, and (when supplied) target `sessionId` (M3).
   */
  settle(
    dispatchRequestId: RequestId,
    providerInstanceId: ProviderInstanceId,
    registrationEpoch: number,
    sessionId: SessionId | undefined,
    outcome: 'completed' | 'failed' | 'in-doubt',
    error?: ConductableErrorV1,
    detail?: Readonly<Record<string, unknown>>,
  ): SettledCommandInfo | undefined {
    const owner = this.dispatchIndex.get(dispatchRequestId)
    if (!owner) return undefined

    const composite = makeLedgerKey(owner.caller, owner.requestId)
    const active = this.inFlight.get(composite)
    if (active) {
      if (active.meta.providerInstanceId !== providerInstanceId) return undefined
      if (active.meta.dispatchEpoch !== registrationEpoch) return undefined
      if (sessionId !== undefined && active.meta.sessionId !== undefined && active.meta.sessionId !== sessionId) {
        return undefined
      }
      const now = this.clock()
      active.earlySettlement = { outcome, updatedAt: now, ...(error ? { error } : {}), ...(detail ? { detail } : {}) }
      const existing = this.repo.getLedger(owner.caller, owner.requestId)
      const status: CommandStatusV1 = existing
        ? { ...existing.status, state: outcome, updatedAt: now, ...(error ? { error } : {}), ...(detail ? { detail } : {}) }
        : {
            requestId: owner.requestId,
            operation: active.meta.operation,
            providerInstanceId,
            receiptStatus: 'accepted',
            state: outcome,
            createdAt: now,
            updatedAt: now,
            ...(active.meta.sessionId ? { sessionId: active.meta.sessionId } : {}),
            ...(error ? { error } : {}),
            ...(detail ? { detail } : {}),
          }
      return { caller: owner.caller, callerRequestId: owner.requestId, status }
    }

    const existing = this.repo.getLedger(owner.caller, owner.requestId)
    if (!existing) return undefined
    if (existing.status.providerInstanceId !== providerInstanceId) return undefined
    if (existing.dispatchEpoch !== registrationEpoch) return undefined
    if (sessionId !== undefined && existing.sessionId !== undefined && existing.sessionId !== sessionId) {
      return undefined
    }

    const nextStatus: CommandStatusV1 = {
      ...existing.status,
      state: outcome,
      updatedAt: this.clock(),
      ...(error ? { error } : {}),
      ...(detail ? { detail } : {}),
    }
    this.repo.putLedger({ ...existing, status: nextStatus })
    return { caller: owner.caller, callerRequestId: owner.requestId, status: nextStatus }
  }

  /** Marks persisted `accepted` commands and outstanding in-flight dispatches as `in-doubt` on unload/reload (M4). */
  markAcceptedInDoubt(providerId: ProviderInstanceId): number {
    const now = this.clock()
    let updated = 0
    for (const active of this.inFlight.values()) {
      if (active.meta.providerInstanceId === providerId) active.reloaded = true
    }
    for (const record of this.repo.listLedger()) {
      if (record.status.providerInstanceId !== providerId || record.status.state !== 'accepted') continue
      this.repo.putLedger({
        ...record,
        status: {
          ...record.status,
          state: 'in-doubt',
          updatedAt: now,
          error: conductableError('IN_DOUBT', 'Provider unloaded or reloaded before command settled; reconcile via snapshot'),
        },
      })
      updated += 1
    }
    return updated
  }

  private writeReservation(meta: LedgerCommandMeta, dispatchRequestId: RequestId): void {
    const now = this.clock()
    const pendingErr = conductableError('IN_DOUBT', 'Command reserved before provider receipt')
    this.repo.putLedger({
      caller: meta.caller,
      dispatchRequestId,
      dispatchEpoch: meta.dispatchEpoch,
      payloadDigest: meta.payloadDigest,
      reserved: true,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      receipt: { requestId: meta.requestId, status: 'in-doubt', error: pendingErr },
      status: {
        requestId: meta.requestId,
        operation: meta.operation,
        providerInstanceId: meta.providerInstanceId,
        receiptStatus: 'in-doubt',
        state: 'in-doubt',
        createdAt: now,
        updatedAt: now,
        ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        error: pendingErr,
      },
    })
  }

  private finalizeRecord<TData>(entry: InFlightCommand, receipt: CommandReceiptV1<TData>): void {
    const now = this.clock()
    const early = entry.earlySettlement
    const applyEarly = early !== undefined && receipt.status !== 'rejected'
    const lateAfterReload = !applyEarly && entry.reloaded && receipt.status === 'accepted'
    const state = applyEarly ? early.outcome : lateAfterReload ? 'in-doubt' : receipt.status
    const error = applyEarly
      ? early.error
      : lateAfterReload
        ? conductableError('IN_DOUBT', 'Provider unloaded or reloaded before command settled; reconcile via snapshot')
        : receipt.error

    const existing = this.repo.getLedger(entry.meta.caller, entry.meta.requestId)
    const status: CommandStatusV1 = {
      requestId: entry.meta.requestId,
      operation: entry.meta.operation,
      providerInstanceId: entry.meta.providerInstanceId,
      receiptStatus: receipt.status,
      state,
      createdAt: existing?.status.createdAt ?? now,
      updatedAt: applyEarly ? early.updatedAt : now,
      ...(entry.meta.sessionId ? { sessionId: entry.meta.sessionId } : {}),
      ...(error ? { error } : {}),
      ...(applyEarly && early.detail ? { detail: early.detail } : {}),
    }
    this.repo.putLedger({
      caller: entry.meta.caller,
      dispatchRequestId: entry.dispatchRequestId,
      dispatchEpoch: entry.meta.dispatchEpoch,
      payloadDigest: entry.meta.payloadDigest,
      reserved: false,
      ...(entry.meta.sessionId ? { sessionId: entry.meta.sessionId } : {}),
      receipt,
      status,
    })
  }
}
