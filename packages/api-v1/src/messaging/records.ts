/**
 * Messaging read models with ISO-8601 time (ADR-0007 §8, §10). `from`, `fromBindingEpoch`,
 * `causationId` and `hopCount` are stamped by the messaging service from the bound principal and
 * the delivery that started the sending turn; no request can set or lower them (M7).
 */
import type { ConductableErrorV1, Cursor, IsoTimestamp } from '../common/index.js'
import type { EndpointRef, ParticipantId, ScopeId } from '../organization/types.js'
import type { CausationId, ContentPartV1, CorrelationId, DeliveryId, DeliveryMode, DeliveryState, MessageId, MessageKind, TaskId } from './types.js'

/** Durable message record (spec p.26); content is untrusted data and always carries its source. */
export interface MessageRecordV1 {
  /** Message id. */
  readonly id: MessageId
  /** Sending participant, taken from the bound principal. */
  readonly from: ParticipantId
  /** Sender's binding epoch at send time. */
  readonly fromBindingEpoch: number
  /** Recipient participant. */
  readonly to: ParticipantId
  /** Scope of the message. */
  readonly scopeId: ScopeId
  /** Linked coordination task. */
  readonly taskId?: TaskId
  /** Message this one replies to. */
  readonly replyTo?: MessageId
  /** Conversation correlation id. */
  readonly correlationId: CorrelationId
  /** Delivery that caused the sending turn; host-derived. */
  readonly causationId?: CausationId
  /** Semantic kind. */
  readonly kind: MessageKind
  /** Content parts. */
  readonly content: readonly ContentPartV1[]
  /** Requested delivery mode. */
  readonly delivery: DeliveryMode
  /** Priority (higher first). */
  readonly priority: number
  /** Automated causal-chain length; host-derived, never reset by a new send (ADR-0007 §8). */
  readonly hopCount: number
  /** Acceptance time. */
  readonly createdAt: IsoTimestamp
}

/** Per-recipient delivery; `accepted`, `delivered` and `processed` each need their own evidence (directive §6). */
export interface DeliveryV1 {
  /** Delivery id. */
  readonly id: DeliveryId
  /** Delivered message. */
  readonly messageId: MessageId
  /** Recipient participant. */
  readonly recipientId: ParticipantId
  /** Endpoint the delivery targets, once routed. */
  readonly endpointRef?: EndpointRef
  /** Current state. */
  readonly state: DeliveryState
  /** Transport attempts so far. */
  readonly attempts: number
  /** Next scheduled attempt. */
  readonly nextAttemptAt?: IsoTimestamp
  /** Transport receipt id, when the transport returned one. */
  readonly externalReceiptId?: string
  /** Last transport or reconciliation error (safe, structured). */
  readonly lastError?: ConductableErrorV1
  /** Creation time. */
  readonly createdAt: IsoTimestamp
  /** Last state change. */
  readonly updatedAt: IsoTimestamp
}

/** Inbox entry: a message with the bound principal's delivery of it. */
export interface InboxEntryV1 {
  /** Message. */
  readonly message: MessageRecordV1
  /** Delivery to the bound principal. */
  readonly delivery: DeliveryV1
}

/** Inbox subscription event; `cursor` orders events and resumes a subscription after a gap. */
export type InboxEventV1 =
  | {
      /** A message reached the principal's inbox. */
      readonly kind: 'delivered'
      /** Resume position of this event. */
      readonly cursor: Cursor
      /** The delivered entry. */
      readonly entry: InboxEntryV1
    }
  | {
      /** A delivery visible to the principal changed state (e.g. its sent message was processed). */
      readonly kind: 'stateChanged'
      /** Resume position of this event. */
      readonly cursor: Cursor
      /** Delivery id. */
      readonly deliveryId: DeliveryId
      /** New state. */
      readonly state: DeliveryState
      /** Transition time. */
      readonly occurredAt: IsoTimestamp
    }
