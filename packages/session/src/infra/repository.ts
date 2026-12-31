/**
 * Package-private persistence boundary for `@conductable/session` (ADR-0005).
 * Ledger records are keyed by `(caller, requestId)` so each caller namespace is isolated
 * (directive §4 step 2). Only the in-memory adapter ships in M2; production SQLite follows ADR-0005.
 */
import type { CommandReceiptV1, RequestId } from '@conductable/api-v1/common'
import type { CommandStatusV1, ProviderInstanceId, SessionId, SessionObservation } from '@conductable/api-v1/session'

/** Stored command ledger record pairing `(caller, requestId)` with its dispatch ID, receipt, and status. */
export interface LedgerRecord {
  /** Idempotency scope caller identifier (identity namespace). */
  readonly caller: string
  /** Service-derived deterministic dispatch ID sent to the provider (mapped back on settle). */
  readonly dispatchRequestId: RequestId
  /** Registration epoch active when this command was reserved/dispatched. */
  readonly dispatchEpoch: number
  /** Canonical SHA-256 digest of the normalized command payload. */
  readonly payloadDigest: string
  /** True while reserved before provider receipt has been recorded (recovered as IN_DOUBT on restart). */
  readonly reserved: boolean
  /** Target session ID when applicable. */
  readonly sessionId?: SessionId
  /** Original synchronous receipt returned to the caller. */
  readonly receipt: CommandReceiptV1<unknown>
  /** Current command status projection (`accepted` != `completed`). */
  readonly status: CommandStatusV1
}

/** Package-private storage contract for session projections, command ledger, and provider generations. */
export interface SessionRepository {
  /** Reads a persisted session observation by canonical `SessionId`. */
  getSession(sessionId: SessionId): SessionObservation | undefined
  /** Lists all persisted session observations. */
  listSessions(): SessionObservation[]
  /** Inserts or replaces a session observation. */
  putSession(observation: SessionObservation): void
  /** Deletes a session observation from the projection. */
  deleteSession(sessionId: SessionId): void
  /** Reads a command ledger record by `(caller, requestId)` namespace key. */
  getLedger(caller: string, requestId: RequestId): LedgerRecord | undefined
  /** Lists all stored command ledger records. */
  listLedger(): LedgerRecord[]
  /** Persists or updates a command ledger record. */
  putLedger(record: LedgerRecord): void
  /** Reads the last monotonic registration epoch assigned to `providerId` (0 if never registered). */
  getProviderGeneration(providerId: ProviderInstanceId): number
  /** Persists the latest monotonic registration epoch assigned to `providerId`. */
  setProviderGeneration(providerId: ProviderInstanceId, generation: number): void
}

/** Collision-free composite key for `(caller, requestId)` namespace isolation. */
export function makeLedgerKey(caller: string, requestId: RequestId): string {
  return `${caller.length}:${caller}:${requestId}`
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

  getLedger(caller: string, requestId: RequestId): LedgerRecord | undefined {
    return this.ledger.get(makeLedgerKey(caller, requestId))
  }

  listLedger(): LedgerRecord[] {
    return Array.from(this.ledger.values())
  }

  putLedger(record: LedgerRecord): void {
    this.ledger.set(makeLedgerKey(record.caller, record.status.requestId), record)
  }

  getProviderGeneration(providerId: ProviderInstanceId): number {
    return this.generations.get(providerId) ?? 0
  }

  setProviderGeneration(providerId: ProviderInstanceId, generation: number): void {
    this.generations.set(providerId, generation)
  }
}
