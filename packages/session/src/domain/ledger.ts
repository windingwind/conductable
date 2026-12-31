/**
 * Durable command ledger enforcing idempotency on `(requestId, caller, operation, providerInstanceId, sessionId)`
 * (spec pp.16, 20, 24). Reserves in-flight requests before dispatch to prevent concurrent duplicates,
 * keeps `accepted` distinct from `completed`, and records `IN_DOUBT` on uncertain outcomes.
 */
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
import type { SessionRepository } from '../infra/repository.js'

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
  /** Target canonical session ID when known before dispatch. */
  readonly sessionId?: SessionId
}

interface PendingSettlement {
  readonly outcome: 'completed' | 'failed' | 'in-doubt'
  readonly updatedAt: IsoTimestamp
  readonly error?: ConductableErrorV1
  readonly detail?: Readonly<Record<string, unknown>>
}

interface InFlightCommand {
  readonly meta: LedgerCommandMeta
  readonly promise: Promise<CommandReceiptV1<unknown>>
}

function matchesMeta(
  existing: {
    readonly caller: string
    readonly operation: 'create' | RuntimeCommandKind
    readonly providerInstanceId: ProviderInstanceId
    readonly sessionId?: SessionId
  },
  incoming: LedgerCommandMeta,
): boolean {
  return (
    existing.caller === incoming.caller &&
    existing.operation === incoming.operation &&
    existing.providerInstanceId === incoming.providerInstanceId &&
    existing.sessionId === incoming.sessionId
  )
}

function conflictReceipt<TData>(requestId: RequestId): CommandReceiptV1<TData> {
  return {
    requestId,
    status: 'rejected',
    error: conductableError('CONFLICT', 'requestId already used for a different caller, operation, provider, or session'),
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

  /** Reserves `requestId` before dispatch, sharing in-flight results for identical concurrent calls. */
  async run<TData = Readonly<Record<string, unknown>>>(
    meta: LedgerCommandMeta,
    dispatch: () => Promise<CommandReceiptV1<TData>>,
  ): Promise<CommandReceiptV1<TData>> {
    const existing = this.repo.getLedger(meta.requestId)
    if (existing) {
      const scope = {
        caller: existing.caller,
        operation: existing.status.operation,
        providerInstanceId: existing.status.providerInstanceId,
        ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
      }
      return matchesMeta(scope, meta)
        ? (existing.receipt as CommandReceiptV1<TData>)
        : conflictReceipt<TData>(meta.requestId)
    }

    const active = this.inFlight.get(meta.requestId)
    if (active) {
      return matchesMeta(active.meta, meta)
        ? (active.promise as Promise<CommandReceiptV1<TData>>)
        : conflictReceipt<TData>(meta.requestId)
    }

    const promise = this.executeAndRecord(meta, dispatch)
    this.inFlight.set(meta.requestId, { meta, promise })
    try {
      return await promise
    } finally {
      this.inFlight.delete(meta.requestId)
    }
  }

  /** Transitions a previously accepted or in-doubt command to its terminal outcome (buffers early events). */
  settle(
    requestId: RequestId,
    outcome: 'completed' | 'failed' | 'in-doubt',
    error?: ConductableErrorV1,
    detail?: Readonly<Record<string, unknown>>,
  ): CommandStatusV1 | undefined {
    const existing = this.repo.getLedger(requestId)
    if (!existing) {
      this.pendingSettlements.set(requestId, {
        outcome,
        updatedAt: this.clock(),
        ...(error ? { error } : {}),
        ...(detail ? { detail } : {}),
      })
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
    return nextStatus
  }

  private async executeAndRecord<TData>(
    meta: LedgerCommandMeta,
    dispatch: () => Promise<CommandReceiptV1<TData>>,
  ): Promise<CommandReceiptV1<TData>> {
    let receipt: CommandReceiptV1<TData>
    try {
      receipt = await dispatch()
    } catch {
      // Transport or runtime threw after dispatch: outcome is unknown, never blindly retry (spec p.24).
      receipt = {
        requestId: meta.requestId,
        status: 'in-doubt',
        error: conductableError('IN_DOUBT', `Uncertain outcome for '${meta.operation}'; reconcile via snapshot`),
      }
    }
    this.recordReceipt(meta, receipt)
    return receipt
  }

  private recordReceipt<TData>(meta: LedgerCommandMeta, receipt: CommandReceiptV1<TData>): void {
    const now = this.clock()
    const early = this.pendingSettlements.get(meta.requestId)
    if (early) this.pendingSettlements.delete(meta.requestId)
    const applyEarly = early !== undefined && receipt.status !== 'rejected'
    const status: CommandStatusV1 = {
      requestId: meta.requestId,
      operation: meta.operation,
      providerInstanceId: meta.providerInstanceId,
      receiptStatus: receipt.status,
      state: applyEarly ? early.outcome : receipt.status,
      createdAt: now,
      updatedAt: applyEarly ? early.updatedAt : now,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(applyEarly && early.error ? { error: early.error } : receipt.error ? { error: receipt.error } : {}),
      ...(applyEarly && early.detail ? { detail: early.detail } : {}),
    }
    this.repo.putLedger({
      caller: meta.caller,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      receipt,
      status,
    })
  }
}
