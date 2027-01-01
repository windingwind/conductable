/**
 * Package-private persistence boundary for `@conductable/session` (ADR-0005).
 * Ledger records are keyed by `(namespace, requestId)` so each authenticated identity namespace is
 * isolated (ADR-0007 §7). Production runs use `SqliteSessionRepository`; unit tests may use either
 * `InMemorySessionRepository` or `SqliteSessionRepository`.
 */
import type { IdentityNamespace, RequestId } from '@conductable/api-v1/common'
import type {
  ProviderInstanceId,
  SessionCommandRecordV1,
  SessionId,
  SessionObservation,
} from '@conductable/api-v1/session'

/** Stored command ledger entry pairing `(namespace, requestId)` with its provider correlation ID and record. */
export interface LedgerRecord {
  /** Authenticated identity namespace (never exposed in public DTOs). */
  readonly namespace: IdentityNamespace
  /** Service-derived deterministic correlation ID sent to the provider. */
  readonly correlationId: RequestId
  /** Target provider instance ID. */
  readonly providerInstanceId: ProviderInstanceId
  /** Registration epoch active when this command was reserved/dispatched. */
  readonly dispatchEpoch: number
  /** Public ledger record visible to the owning caller namespace. */
  readonly record: SessionCommandRecordV1
}

/** Package-private storage contract for session projections, command ledger, and provider epochs. */
export interface SessionRepository {
  /** Reads a persisted session observation by canonical `SessionId`. */
  getSession(sessionId: SessionId): SessionObservation | undefined
  /** Lists all persisted session observations. */
  listSessions(): SessionObservation[]
  /** Inserts or replaces a session observation. */
  putSession(observation: SessionObservation): void
  /** Deletes a session observation from the projection. */
  deleteSession(sessionId: SessionId): void
  /** Reads a command ledger record by `(namespace, requestId)`. */
  getLedger(namespace: IdentityNamespace, requestId: RequestId): LedgerRecord | undefined
  /** Lists all stored command ledger records. */
  listLedger(): LedgerRecord[]
  /**
   * Atomically inserts `record` if `(namespace, requestId)` does not exist; otherwise returns the
   * winning existing record without overwriting it (directive §4, M2).
   */
  reserveLedger(record: LedgerRecord): { readonly inserted: true } | { readonly inserted: false; readonly existing: LedgerRecord }
  /** Persists or updates a command ledger record. */
  putLedger(record: LedgerRecord): void
  /** Reads the last monotonic registration epoch assigned to `providerId` (0 if never registered). */
  getProviderGeneration(providerId: ProviderInstanceId): number
  /** Persists the latest monotonic registration epoch assigned to `providerId`. */
  setProviderGeneration(providerId: ProviderInstanceId, generation: number): void
  /** Releases underlying storage handles without deleting persisted data (ADR-0005). */
  close?(): void
}

/** Collision-free composite key for `(namespace, requestId)` isolation. */
export function makeLedgerKey(namespace: IdentityNamespace, requestId: RequestId): string {
  return `${namespace.length}:${namespace}:${requestId}`
}

/** In-memory repository for unit/contract tests and pre-ADR-0005 standalone operation. */
export class InMemorySessionRepository implements SessionRepository {
  private readonly sessions = new Map<SessionId, SessionObservation>()
  private readonly ledger = new Map<string, LedgerRecord>()
  private readonly generations = new Map<ProviderInstanceId, number>()

  getSession(sessionId: SessionId): SessionObservation | undefined {
    return this.sessions.get(sessionId)
  }

  listSessions(): SessionObservation[] {
    return Array.from(this.sessions.values())
  }

  putSession(observation: SessionObservation): void {
    this.sessions.set(observation.ref.id, observation)
  }

  deleteSession(sessionId: SessionId): void {
    this.sessions.delete(sessionId)
  }

  getLedger(namespace: IdentityNamespace, requestId: RequestId): LedgerRecord | undefined {
    return this.ledger.get(makeLedgerKey(namespace, requestId))
  }

  listLedger(): LedgerRecord[] {
    return Array.from(this.ledger.values())
  }

  reserveLedger(record: LedgerRecord): { readonly inserted: true } | { readonly inserted: false; readonly existing: LedgerRecord } {
    const key = makeLedgerKey(record.namespace, record.record.requestId)
    const existing = this.ledger.get(key)
    if (existing) return { inserted: false, existing }
    this.ledger.set(key, record)
    return { inserted: true }
  }

  putLedger(record: LedgerRecord): void {
    this.ledger.set(makeLedgerKey(record.namespace, record.record.requestId), record)
  }

  getProviderGeneration(providerId: ProviderInstanceId): number {
    return this.generations.get(providerId) ?? 0
  }

  setProviderGeneration(providerId: ProviderInstanceId, generation: number): void {
    this.generations.set(providerId, generation)
  }
}
