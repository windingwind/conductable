/**
 * Durable Decision repository contract and deterministic in-memory implementation
 * (ADR-0005, ADR-0007 §7, ADR-0011 §4). Keeps business decisions, route explanations,
 * caller-scoped idempotency ledger, and apply outbox atomically consistent.
 */
import {
  conductableError,
  fail,
  ok,
  type Cursor,
  type IdentityNamespace,
  type IsoTimestamp,
  type PageV1,
  type PayloadDigest,
  type RequestId,
  type ResultV1,
  type Revision,
} from '@conductable/api-v1/common'
import type {
  DecisionApplyState,
  DecisionCommandReceiptV1,
  DecisionId,
  DecisionRouteExplanationV1,
  DecisionStatus,
  DecisionV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { SessionId } from '@conductable/api-v1/session'

/** Caller-scoped idempotency ledger entry committed alongside a Decision write. */
export interface DecisionLedgerWrite {
  /** Caller identity namespace (ADR-0007 §7). */
  readonly namespace: IdentityNamespace
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Canonical SHA-256 digest of the command payload. */
  readonly payloadDigest: PayloadDigest
}

/** Pending native-request apply outbox row committed atomically with `respondDecision`. */
export interface DecisionOutboxEntry {
  /** Target Decision identifier. */
  readonly decisionId: DecisionId
  /** Deterministic apply requestId passed to `SessionClientV1.command('resolveRequest', ...)`. */
  readonly applyRequestId: RequestId
  /** Identity namespace of the principal that approved/denied the Decision. */
  readonly approverNamespace: IdentityNamespace
  /** Timestamp when the outbox row was enqueued. */
  readonly createdAt: IsoTimestamp
}

/** Input for atomically creating a new Decision + explanation + ledger row. */
export interface CreateDecisionAtomicInput {
  /** Candidate Decision record to insert if neither ledger nor native-request key matches. */
  readonly decision: DecisionV1
  /** Deterministic route explanation associated with the Decision. */
  readonly explanation: DecisionRouteExplanationV1
  /** Caller-scoped idempotency ledger write. */
  readonly ledger: DecisionLedgerWrite
  /** Optional apply outbox row when a deterministic policy auto-decides on creation. */
  readonly outbox?: DecisionOutboxEntry
}

/** Input for atomically updating a Decision under `revision` CAS + optional outbox enqueue. */
export interface UpdateDecisionCasInput {
  /** Target Decision identifier. */
  readonly decisionId: DecisionId
  /** Expected current revision (CAS precondition). */
  readonly expectedRevision: Revision
  /** Next Decision snapshot to persist (must carry `expectedRevision + 1`). */
  readonly next: DecisionV1
  /** Caller-scoped idempotency ledger write. */
  readonly ledger: DecisionLedgerWrite
  /** Optional apply outbox entry committed in the same transaction. */
  readonly outbox?: DecisionOutboxEntry
}

/** Filter parameters for `DecisionRepository.listDecisions`. */
export interface ListDecisionsFilter {
  /** Optional organization scope filter. */
  readonly scopeId?: ScopeId
  /** Optional active-stage or route approver filter. */
  readonly approverId?: ParticipantId
  /** Optional status filter. */
  readonly status?: DecisionStatus
  /** Optional pagination cursor (1-based offset encoded as string). */
  readonly cursor?: Cursor
  /** Maximum items per page. */
  readonly limit?: number
}

/** Persistence port implemented by `InMemoryDecisionRepository` and `SqliteDecisionRepository`. */
export interface DecisionRepository {
  /** Fetches a Decision by ID. */
  getDecision(id: DecisionId): DecisionV1 | undefined
  /** Finds a Decision correlated to a specific native request tuple. */
  findByNativeRequest(
    sessionId: SessionId,
    nativeRequestId: string,
    sessionGeneration: number,
    actionDigest: string,
  ): DecisionV1 | undefined
  /** Lists Decisions matching `filter` with cursor pagination. */
  listDecisions(filter: ListDecisionsFilter): PageV1<DecisionV1>
  /** Fetches the deterministic route explanation for `id`. */
  getRouteExplanation(id: DecisionId): DecisionRouteExplanationV1 | undefined
  /** Looks up a caller-scoped idempotency receipt by `(namespace, requestId)`. */
  lookupLedger(
    namespace: IdentityNamespace,
    requestId: RequestId,
    payloadDigest: PayloadDigest,
  ): ResultV1<DecisionCommandReceiptV1> | undefined
  /** Atomically creates a Decision, its route explanation, and its ledger record. */
  createDecisionAtomic(input: CreateDecisionAtomicInput): ResultV1<DecisionCommandReceiptV1>
  /** Atomically updates a Decision under `revision` CAS, writing ledger + optional outbox. */
  updateDecisionCasAtomic(input: UpdateDecisionCasInput): ResultV1<DecisionCommandReceiptV1>
  /** Atomically updates `applyState` (and optional `status`) and settles/removes the pending outbox row. */
  updateApplyStateAtomic(
    decisionId: DecisionId,
    applyState: DecisionApplyState,
    updatedAt: IsoTimestamp,
    status?: DecisionStatus,
  ): DecisionV1 | undefined
  /** Lists all pending apply outbox rows in insertion order. */
  listPendingOutbox(): readonly DecisionOutboxEntry[]
  /** Closes the underlying storage handle. */
  close(): void
}

function ledgerKey(namespace: IdentityNamespace, requestId: RequestId): string {
  return `${namespace.length}:${namespace}:${requestId}`
}

function nativeKey(sessionId: SessionId, nativeRequestId: string, gen: number, digest: string): string {
  return `${sessionId.length}:${sessionId}:${nativeRequestId.length}:${nativeRequestId}:${gen}:${digest}`
}

/** Deterministic in-memory `DecisionRepository` for unit tests. */
export class InMemoryDecisionRepository implements DecisionRepository {
  private readonly decisions = new Map<DecisionId, DecisionV1>()
  private readonly explanations = new Map<DecisionId, DecisionRouteExplanationV1>()
  private readonly nativeIndex = new Map<string, DecisionId>()
  private readonly ledger = new Map<string, { readonly payloadDigest: PayloadDigest; readonly decisionId: DecisionId }>()
  private readonly outbox = new Map<DecisionId, DecisionOutboxEntry>()

  getDecision(id: DecisionId): DecisionV1 | undefined {
    return this.decisions.get(id)
  }

  findByNativeRequest(
    sessionId: SessionId,
    nativeRequestId: string,
    sessionGeneration: number,
    actionDigest: string,
  ): DecisionV1 | undefined {
    const id = this.nativeIndex.get(nativeKey(sessionId, nativeRequestId, sessionGeneration, actionDigest))
    return id ? this.decisions.get(id) : undefined
  }

  listDecisions(filter: ListDecisionsFilter): PageV1<DecisionV1> {
    const status = filter.status ?? 'pending'
    const all = Array.from(this.decisions.values()).filter(d => {
      if (d.status !== status) return false
      if (filter.scopeId !== undefined && d.scopeId !== filter.scopeId) return false
      if (filter.approverId !== undefined && !d.route.some(s => s.approverId === filter.approverId)) return false
      return true
    })
    const offset = filter.cursor ? Math.max(0, Number.parseInt(filter.cursor, 10) || 0) : 0
    const limit = filter.limit ?? 50
    const items = all.slice(offset, offset + limit)
    const nextOffset = offset + items.length
    return {
      items,
      total: all.length,
      ...(nextOffset < all.length ? { nextCursor: String(nextOffset) as Cursor } : {}),
    }
  }

  getRouteExplanation(id: DecisionId): DecisionRouteExplanationV1 | undefined {
    return this.explanations.get(id)
  }

  lookupLedger(
    namespace: IdentityNamespace,
    requestId: RequestId,
    payloadDigest: PayloadDigest,
  ): ResultV1<DecisionCommandReceiptV1> | undefined {
    const existing = this.ledger.get(ledgerKey(namespace, requestId))
    if (!existing) return undefined
    if (existing.payloadDigest !== payloadDigest) {
      return fail(conductableError('CONFLICT', 'requestId was already used with a different payload'))
    }
    const decision = this.decisions.get(existing.decisionId)
    if (!decision) return fail(conductableError('NOT_FOUND', 'Recorded decision no longer exists'))
    return ok({ decision, replayed: true })
  }

  createDecisionAtomic(input: CreateDecisionAtomicInput): ResultV1<DecisionCommandReceiptV1> {
    const hit = this.lookupLedger(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest)
    if (hit !== undefined) return hit
    const nk = nativeKey(
      input.decision.target.id,
      input.decision.nativeRequestId,
      input.decision.sessionGeneration,
      input.decision.actionDigest,
    )
    const existingId = this.nativeIndex.get(nk)
    if (existingId) {
      const existing = this.decisions.get(existingId)
      if (existing) {
        this.ledger.set(ledgerKey(input.ledger.namespace, input.ledger.requestId), {
          payloadDigest: input.ledger.payloadDigest,
          decisionId: existing.id,
        })
        return ok({ decision: existing, replayed: false })
      }
    }
    this.decisions.set(input.decision.id, input.decision)
    this.explanations.set(input.decision.id, input.explanation)
    this.nativeIndex.set(nk, input.decision.id)
    this.ledger.set(ledgerKey(input.ledger.namespace, input.ledger.requestId), {
      payloadDigest: input.ledger.payloadDigest,
      decisionId: input.decision.id,
    })
    if (input.outbox) this.outbox.set(input.decision.id, input.outbox)
    return ok({ decision: input.decision, replayed: false })
  }

  updateDecisionCasAtomic(input: UpdateDecisionCasInput): ResultV1<DecisionCommandReceiptV1> {
    const hit = this.lookupLedger(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest)
    if (hit !== undefined) return hit
    const current = this.decisions.get(input.decisionId)
    if (!current) return fail(conductableError('NOT_FOUND', `Decision not found: ${input.decisionId}`))
    if (current.revision !== input.expectedRevision) {
      return fail(conductableError('CONFLICT', `Decision revision mismatch (expected ${input.expectedRevision}, actual ${current.revision})`))
    }
    this.decisions.set(input.decisionId, input.next)
    this.ledger.set(ledgerKey(input.ledger.namespace, input.ledger.requestId), {
      payloadDigest: input.ledger.payloadDigest,
      decisionId: input.decisionId,
    })
    if (input.outbox) this.outbox.set(input.decisionId, input.outbox)
    return ok({ decision: input.next, replayed: false })
  }

  updateApplyStateAtomic(
    decisionId: DecisionId,
    applyState: DecisionApplyState,
    updatedAt: IsoTimestamp,
    status?: DecisionStatus,
  ): DecisionV1 | undefined {
    const current = this.decisions.get(decisionId)
    if (!current) return undefined
    const next: DecisionV1 = {
      ...current,
      applyState,
      updatedAt,
      ...(status !== undefined ? { status } : {}),
    }
    this.decisions.set(decisionId, next)
    if (applyState !== 'pending') this.outbox.delete(decisionId)
    return next
  }

  listPendingOutbox(): readonly DecisionOutboxEntry[] {
    return Array.from(this.outbox.values())
  }

  close(): void {
    // No external resources to release.
  }
}
