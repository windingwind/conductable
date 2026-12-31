/**
 * Runtime command discriminated union, create input, request decisions, and history DTOs (spec pp.16, 20).
 * Every side-effecting command carries a caller-supplied `requestId`; the session service ledgers it
 * (ADR-0007 §7) and providers see it only as a correlation key.
 */
import type { Brand, IsoTimestamp, JsonObject, PageQueryV1, RequestId } from '../common/index.js'
import type { ExecutionRef, ProviderInstanceId, SessionRef, WorkspaceRef } from './ids.js'
import type { ToolAttachmentRef } from './tool-attachment.js'

/** Structured attachment passed with a `send` command. */
export interface MessageAttachmentV1 {
  /** Attachment representation kind. */
  readonly kind: 'file' | 'image' | 'text'
  /** Optional filesystem path for file or image attachments. */
  readonly path?: string
  /** Optional MIME type. */
  readonly mimeType?: string
  /** Optional human-readable label. */
  readonly label?: string
  /** Optional inline text payload. */
  readonly content?: string
}

/** Cursor-paged query for reading a session's native transcript history. */
export type HistoryQueryV1 = PageQueryV1

/** Normalized, JSON-serializable transcript entry returned by `history`. */
export interface HistoryEntryV1 {
  /** Stable entry identifier within the session history. */
  readonly id: string
  /** Speaker role (`unknown` for unrecognized future roles). */
  readonly role: 'user' | 'assistant' | 'system' | 'tool' | 'unknown'
  /** Textual content of the entry. */
  readonly content: string
  /** Optional creation timestamp. */
  readonly createdAt?: IsoTimestamp
  /** Optional turn identifier associating this entry with an execution turn. */
  readonly turnId?: string
  /** Optional JSON-serializable harness metadata. */
  readonly metadata?: Readonly<Record<string, unknown>>
}

/** Input payload for creating a new managed session on a provider. */
export interface CreateSessionInputV1 {
  /** Session ledger idempotency key; providers use it only for correlation (ADR-0007 §7). */
  readonly requestId: RequestId
  /** Optional workspace directory to bind to the new session. */
  readonly workspace?: WorkspaceRef
  /** Optional initial prompt to dispatch once the session is live. */
  readonly initialPrompt?: string
  /** Optional human-readable title. */
  readonly title?: string
  /** Optional JSON-serializable metadata. */
  readonly metadata?: JsonObject
  /** Optional non-secret attachment handle; the session service resolves it host-side (ADR-0006 §2). */
  readonly toolAttachmentRef?: ToolAttachmentRef
}

/** Acceptance payload returned in `create` command receipts once native identity is persisted. */
export interface CreateSessionReceiptDataV1 {
  /** Discriminant against `PendingSessionCreateV1`; absent means native (required once the provider lanes migrate). */
  readonly kind?: 'native'
  /** Canonical reference to the newly created session. */
  readonly sessionRef: SessionRef
  /** Optional initial execution reference if a turn started immediately. */
  readonly execution?: ExecutionRef
}

/** Opaque logical reference of a persisted create reservation whose native id does not exist yet (M13). */
export type SessionReservationRef = Brand<string, 'SessionReservationRef'>

/**
 * Acceptance of a create whose native session id appears only later (e.g. Claude's first turn).
 * The provider has persisted the reservation; it is not a native session yet and must not be reported
 * as one. A `session.reservationResolved` event carrying the same ref supplies the `SessionRef`.
 */
export interface PendingSessionCreateV1 {
  /** Discriminant. */
  readonly kind: 'pending'
  /** Provider instance holding the reservation. */
  readonly providerInstanceId: ProviderInstanceId
  /** Logical reservation reference, stable until native confirmation. */
  readonly reservationRef: SessionReservationRef
}

/** Result of a provider `create`: a native session, or an explicitly pending reservation. */
export type CreateSessionOutcomeV1 = CreateSessionReceiptDataV1 | PendingSessionCreateV1

/** Returns true when a create outcome is a pending reservation rather than a native session. */
export function isPendingCreate(outcome: CreateSessionOutcomeV1): outcome is PendingSessionCreateV1 {
  return outcome.kind === 'pending'
}

/** Structured human or policy decision applied to a pending native request. */
export interface RequestDecisionV1 {
  /** Decision action (`approve`, `deny`, or `answer`). */
  readonly action: 'approve' | 'deny' | 'answer'
  /** Free-text answer required when `action` is `'answer'`. */
  readonly answer?: string
  /** Optional rationale recorded in audit trails. */
  readonly reason?: string
  /** Optional durable business Decision ID correlated with this resolution (spec p.25). */
  readonly decisionId?: string
}

/** Discriminated union of all commands executable against a `SessionRef` (spec p.20). */
export type RuntimeCommandV1 =
  | {
      /** Resumes a cold session or explicitly adopts an observed session. */
      readonly kind: 'resume'
      /** Session ledger idempotency key; providers use it only for correlation (ADR-0007 §7). */
      readonly requestId: RequestId
      /** When true, explicitly requests adopting control of an observed session. */
      readonly adopt?: boolean
    }
  | {
      /** Sends a user or agent message to a live session. */
      readonly kind: 'send'
      /** Session ledger idempotency key; providers use it only for correlation (ADR-0007 §7). */
      readonly requestId: RequestId
      /** Message text content. */
      readonly content: string
      /** Optional attachments accompanying the message. */
      readonly attachments?: readonly MessageAttachmentV1[]
    }
  | {
      /** Steers an in-flight execution without waiting for turn completion. */
      readonly kind: 'steer'
      /** Session ledger idempotency key; providers use it only for correlation (ADR-0007 §7). */
      readonly requestId: RequestId
      /** Steering instruction content. */
      readonly content: string
    }
  | {
      /** Interrupts an active execution or turn. */
      readonly kind: 'interrupt'
      /** Session ledger idempotency key; providers use it only for correlation (ADR-0007 §7). */
      readonly requestId: RequestId
      /** Optional specific execution to interrupt. */
      readonly execution?: ExecutionRef
      /** Optional human-readable reason. */
      readonly reason?: string
    }
  | {
      /** Detaches from a managed or adopted session without deleting its history. */
      readonly kind: 'detach'
      /** Session ledger idempotency key; providers use it only for correlation (ADR-0007 §7). */
      readonly requestId: RequestId
      /** Optional human-readable reason. */
      readonly reason?: string
    }
  | {
      /** Resolves an active native pending request bound by digest and generation. */
      readonly kind: 'resolveRequest'
      /** Session ledger idempotency key; providers use it only for correlation (ADR-0007 §7). */
      readonly requestId: RequestId
      /** Harness-native request identifier to resolve. */
      readonly nativeRequestId: string
      /** Expected action digest; mismatch must be rejected (spec pp.24-25). */
      readonly actionDigest: string
      /** Expected provider generation; stale generation must be rejected. */
      readonly generation: number
      /** Decision payload to apply. */
      readonly decision: RequestDecisionV1
    }

/** Discriminant literal union of all `RuntimeCommandV1` kinds. */
export type RuntimeCommandKind = RuntimeCommandV1['kind']
