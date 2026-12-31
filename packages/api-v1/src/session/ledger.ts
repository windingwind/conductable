/**
 * Session command ledger contract (ADR-0007 §7, directive §4). The session service is the only
 * authority for session business commands; providers keep only protocol correlation and transient
 * de-duplication. Records are scoped to the caller's identity namespace and never expose it.
 * Providers receive a correlation id unique per ledger entry, derived deterministically from
 * namespace + requestId, never the caller's raw requestId.
 */
import type { ConductableErrorV1, IsoTimestamp, PayloadDigest, RequestId } from '../common/index.js'
import type { CreateSessionReceiptDataV1, RuntimeCommandKind } from './commands.js'
import type { SessionId } from './ids.js'
import type { SessionToolBindingV1 } from './tool-attachment.js'

/**
 * Ledger states in order: `reserved` (persisted before any external I/O), `dispatched` (handed to the
 * provider), then terminal `completed` / `failed`, or `in-doubt` when a crash left execution unknown.
 * `in-doubt` is never resent blindly; it settles only through reconciliation.
 */
export const COMMAND_LEDGER_STATES = ['reserved', 'dispatched', 'completed', 'failed', 'in-doubt'] as const

/** Union of session command ledger states. */
export type CommandLedgerState = (typeof COMMAND_LEDGER_STATES)[number]

/** Session operations recorded in the ledger. */
export type SessionCommandOperation = 'create' | RuntimeCommandKind

/** Durable ledger record of one session command, as visible to the caller that issued it. */
export interface SessionCommandRecordV1 {
  /** Caller-supplied idempotency key. */
  readonly requestId: RequestId
  /** Recorded operation. */
  readonly operation: SessionCommandOperation
  /** Digest of the canonical payload; a reused requestId with another digest is `CONFLICT`. */
  readonly payloadDigest: PayloadDigest
  /** Current ledger state. */
  readonly state: CommandLedgerState
  /** Target session, once known. */
  readonly sessionId?: SessionId
  /**
   * Create result once the provider answered. A `reserved` native state is preserved until the first
   * turn produces the native transcript; the session then reports `created` through normal observation.
   */
  readonly created?: CreateSessionReceiptDataV1
  /** Logical tool binding confirmed for this command's session (non-secret; ADR-0006 §2). */
  readonly toolBinding?: SessionToolBindingV1
  /** Failure detail when `state` is `failed` or `in-doubt`. */
  readonly error?: ConductableErrorV1
  /** When the reservation was persisted. */
  readonly createdAt: IsoTimestamp
  /** When the latest state transition was persisted. */
  readonly updatedAt: IsoTimestamp
}

/** Receipt returned by a session command: the ledger record plus whether history answered it. */
export interface SessionCommandReceiptV1 extends SessionCommandRecordV1 {
  /** True when an identical earlier request answered this call and nothing was executed again. */
  readonly replayed: boolean
}

/** Returns true for states after which the record never changes. */
export function isTerminalLedgerState(state: CommandLedgerState): boolean {
  return state === 'completed' || state === 'failed'
}
