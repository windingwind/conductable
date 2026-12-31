/**
 * Durable command ledger enforcing idempotency on `(requestId, caller, operation, providerInstanceId,
 * sessionId, payloadDigest)` (spec pp.16, 20, 24; directive §4). Supports pre-dispatch reservation,
 * canonical payload digest conflict detection, caller-namespace scoping, provider-ownership checks
 * on settle, and reload/unload `accepted -> in-doubt` transitions including late in-flight receipts.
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
import type { LedgerRecord, SessionRepository } from '../infra/repository.js'

/** Descriptor identifying a ledgered command invocation. */
export interface LedgerCommandMeta {
  /** Caller-supplied idempotency key. */
  readonly requestId: RequestId
  /** Host-bound caller identifier. */
  readonly caller: string
  /** Operation name (`create` or a `RuntimeCommandKind`). */
  readonly operation: 'create' | RuntimeCommandKind
  /** Target provider instance ID. */
  readonly providerInstanceId: ProviderInstanceId
  /** Canonical SHA-256 digest of the normalized command payload. */
  readonly payloadDigest: string
  /** Target canonical session ID when known before dispatch. */
  readonly sessionId?: SessionId
}

/** Partial lookup descriptor used before provider/session resolution (M1). */
export interface LedgerLookupKey {
  /** Caller-supplied idempotency key. */
  readonly requestId: RequestId
  /** Host-bound caller identifier. */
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

interface PendingSettlement {
  readonly providerInstanceId: ProviderInstanceId
  readonly outcome: 'completed' | 'failed' | 'in-doubt'
  readonly updatedAt: IsoTimestamp
  readonly error?: ConductableErrorV1
  readonly detail?: Readonly<Record<string, unknown>>
}

interface InFlightCommand {
  readonly meta: LedgerCommandMeta
  readonly promise: Promise<CommandReceiptV1<unknown>>
  reloaded: boolean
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

function matchesLookup(
  existing: {
    readonly caller: string
    readonly operation: 'create' | RuntimeCommandKind
    readonly providerInstanceId: ProviderInstanceId
    readonly payloadDigest: string
    readonly sessionId?: SessionId
  },
  key: LedgerLookupKey,
): boolean {
  if (existing.caller !== key.caller || existing.operation !== key.operation) return false
  if (existing.payloadDigest !== key.payloadDigest) return false
  if (key.providerInstanceId !== undefined && existing.providerInstanceId !== key.providerInstanceId) return false
  return existing.sessionId === key.sessionId
}

function conflictReceipt<TData>(requestId: RequestId): CommandReceiptV1<TData> {
  return {
    requestId,
    status: 'rejected',
    error: conductableError(
      'CONFLICT',
      'requestId already used for a different caller, operation, provider, session, or payload',
    ),
  }
}

/** Coordinates idempotent command execution and settlement backed by a `SessionRepository`. */
export class CommandLedger {
  private readonly pendingSettlements = new Map<RequestId, PendingSettlement>()
  private readonly inFlight = new Map<RequestId, InFlightCommand>()

  constructor(
    private readonly repo: SessionRepository,
    private readonly clock: () => IsoTimestamp = nowIsoTimestamp,
  ) {}

  /** Looks up current ledger status for `requestId`. */
  getStatus(requestId: RequestId): CommandStatusV1 | undefined {
    return this.repo.getLedger(requestId)?.status
  }

  /** Looks up the full stored `LedgerRecord` (including caller namespace) for `requestId`. */
  getRecord(requestId: RequestId): LedgerRecord | undefined {
    return this.repo.getLedger(requestId)
  }

  /**
   * Checks persisted and in-flight ledger entries after caller validation (directive §4, M1).
   * Returns a recorded receipt/in-flight promise on match, a `CONFLICT` receipt on mismatch, or `undefined`.
   */
  lookup<TData = Readonly<Record<string, unknown>>>(
    key: LedgerLookupKey,
  ): Promise<CommandReceiptV1<TData>> | CommandReceiptV1<TData> | undefined {
    const existing = this.repo.getLedger(key.requestId)
    if (existing) {
      const scope = {
        caller: existing.caller,
        operation: existing.status.operation,
        providerInstanceId: existing.status.providerInstanceId,
        payloadDigest: existing.payloadDigest,
        ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      }
      return matchesLookup(scope, key)
        ? (existing.receipt as CommandReceiptV1<TData>)
        : conflictReceipt<TData>(key.requestId)
    }
    const active = this.inFlight.get(key.requestId)
    if (active) {
      return matchesLookup(active.meta, key)
        ? (active.promise as Promise<CommandReceiptV1<TData>>)
        : conflictReceipt<TData>(key.requestId)
    }
    return undefined
  }

  /** Reserves `requestId` synchronously before dispatch, sharing in-flight results for identical concurrent calls. */
  run<TData = Readonly<Record<string, unknown>>>(
    meta: LedgerCommandMeta,
    dispatch: () => Promise<CommandReceiptV1<TData>>,
  ): Promise<CommandReceiptV1<TData>> {
    const hit = this.lookup<TData>(meta)
    if (hit !== undefined) return Promise.resolve(hit)

    const entry: InFlightCommand = { meta, promise: Promise.resolve({} as CommandReceiptV1<unknown>), reloaded: false }
    const promise = this.executeAndRecord(meta, dispatch, entry)
    const tracked: InFlightCommand = { meta, promise, reloaded: entry.reloaded }
    // Keep one shared mutable flag so unload/reload during synchronous dispatch or await marks it.
    Object.defineProperty(tracked, 'reloaded', {
      get: () => entry.reloaded,
      set: (v: boolean) => { entry.reloaded = v },
    })
    this.inFlight.set(meta.requestId, tracked)
    return promise.finally(() => {
      if (this.inFlight.get(meta.requestId) === tracked) this.inFlight.delete(meta.requestId)
    })
  }

  /** Transitions a command to its terminal outcome only when `providerInstanceId` matches its owner (M3). */
  settle(
    requestId: RequestId,
    providerInstanceId: ProviderInstanceId,
    outcome: 'completed' | 'failed' | 'in-doubt',
    error?: ConductableErrorV1,
    detail?: Readonly<Record<string, unknown>>,
  ): CommandStatusV1 | undefined {
    const existing = this.repo.getLedger(requestId)
    if (!existing) {
      this.pendingSettlements.set(requestId, {
        providerInstanceId,
        outcome,
        updatedAt: this.clock(),
        ...(error ? { error } : {}),
        ...(detail ? { detail } : {}),
      })
      return undefined
    }
    if (existing.status.providerInstanceId !== providerInstanceId) return undefined
    const nextStatus: CommandStatusV1 = {
      ...existing.status,
      state: outcome,
      updatedAt: this.clock(),
      ...(error ? { error } : {}),
      ...(detail ? { detail } : {}),
    }
    this.repo.putLedger({ ...existing, status: nextStatus })
    return nextStatus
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

  private async executeAndRecord<TData>(
    meta: LedgerCommandMeta,
    dispatch: () => Promise<CommandReceiptV1<TData>>,
    entry: InFlightCommand,
  ): Promise<CommandReceiptV1<TData>> {
    let receipt: CommandReceiptV1<TData>
    try {
      receipt = await dispatch()
    } catch {
      receipt = {
        requestId: meta.requestId,
        status: 'in-doubt',
        error: conductableError('IN_DOUBT', `Uncertain outcome for '${meta.operation}'; reconcile via snapshot`),
      }
    }
    this.recordReceipt(meta, receipt, entry.reloaded)
    return receipt
  }

  private recordReceipt<TData>(
    meta: LedgerCommandMeta,
    receipt: CommandReceiptV1<TData>,
    wasReloaded: boolean,
  ): void {
    const now = this.clock()
    const early = this.pendingSettlements.get(meta.requestId)
    if (early) this.pendingSettlements.delete(meta.requestId)
    const applyEarly =
      early !== undefined &&
      early.providerInstanceId === meta.providerInstanceId &&
      receipt.status !== 'rejected'
    const lateAfterReload = !applyEarly && wasReloaded && receipt.status === 'accepted'
    const state = applyEarly ? early.outcome : lateAfterReload ? 'in-doubt' : receipt.status
    const error = applyEarly
      ? early.error
      : lateAfterReload
        ? conductableError('IN_DOUBT', 'Provider unloaded or reloaded before command settled; reconcile via snapshot')
        : receipt.error

    const status: CommandStatusV1 = {
      requestId: meta.requestId,
      operation: meta.operation,
      providerInstanceId: meta.providerInstanceId,
      receiptStatus: receipt.status,
      state,
      createdAt: now,
      updatedAt: applyEarly ? early.updatedAt : now,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(error ? { error } : {}),
      ...(applyEarly && early.detail ? { detail: early.detail } : {}),
    }
    this.repo.putLedger({
      caller: meta.caller,
      payloadDigest: meta.payloadDigest,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      receipt,
      status,
    })
  }
}
