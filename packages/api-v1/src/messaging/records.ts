/**
 * Messaging read models with ISO-8601 time (ADR-0007 §8, §10). `from` and `fromBindingEpoch` come from
 * the bound principal. `causationId` and `hopCount` come from the hop context: the wake delivery that
 * started the principal's current turn, held by messaging for that turn only and cleared afterwards, so
 * a later independent human turn starts at hop 0 (see `nextHop`). This is the successor of the interim
 * `triggeringDeliveryId` field; no request can set, reset or lower them (M7).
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
  /** Wake delivery that started the sender's current turn; absent for an independent turn. Host-derived. */
  readonly causationId?: CausationId
  /** Semantic kind. */
  readonly kind: MessageKind
  /** Content parts. */
  readonly content: readonly ContentPartV1[]
  /** Requested delivery mode. */
  readonly delivery: DeliveryMode
  /** Priority (higher first). */
  readonly priority: number
  /** Automated causal-chain length from the hop context; never reset by a new send or a reply to an older message (ADR-0007 §8). */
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
