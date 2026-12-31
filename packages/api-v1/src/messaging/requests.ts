/**
 * Messaging commands and queries of the bound view (ADR-0007 §2, §8). Requests carry no sender,
 * reader, causation or hop fields: identity comes from the bound principal and hop accounting from
 * the host. Commands carry a `RequestId` for messaging's own transactional idempotency (ADR-0007 §7).
 */
import type { PageQueryV1, RequestId } from '../common/index.js'
import type { ParticipantId, ScopeId } from '../organization/types.js'
import type { ContentPartV1, CorrelationId, DeliveryId, DeliveryMode, DeliveryState, MessageId, MessageKind, TaskId } from './types.js'

/** Input of `send`; causation and hop count come from the host's hop context (`nextHop`). */
export interface SendRequestV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Recipient participant. */
  readonly to: ParticipantId
  /** Scope of the message. */
  readonly scopeId: ScopeId
  /** Linked coordination task. */
  readonly taskId?: TaskId
  /** Conversation correlation id; generated when absent. */
  readonly correlationId?: CorrelationId
  /** Semantic kind. */
  readonly kind: MessageKind
  /** Content parts. */
  readonly content: readonly ContentPartV1[]
  /** Delivery mode. */
  readonly delivery: DeliveryMode
  /** Priority (higher first). */
  readonly priority?: number
}

/**
 * Input of `reply`. `replyTo` supplies conversation linkage only (scope, correlation, `replyTo`);
 * causation and hop progression always come from the host's hop context (`nextHop`), even when the
 * reply targets an older message than the delivery that woke the current turn.
 */
export interface ReplyRequestV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Message replied to; must have been delivered to the bound principal. */
  readonly replyTo: MessageId
  /** Content parts. */
  readonly content: readonly ContentPartV1[]
  /** Delivery mode. */
  readonly delivery?: DeliveryMode
  /** Priority (higher first). */
  readonly priority?: number
}

/** Input of `ack`, the only `delivered` → `processed` transition (spec p.26). */
export interface AckRequestV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Delivery to the bound principal being acknowledged. */
  readonly deliveryId: DeliveryId
}

/** Receipt of `send` and `reply`, returned after the durable transaction commits. */
export interface SendReceiptV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Accepted message. */
  readonly messageId: MessageId
  /** Delivery to the recipient. */
  readonly deliveryId: DeliveryId
  /** Delivery state at commit (normally `accepted`). */
  readonly state: DeliveryState
  /** True when an identical earlier request answered this call. */
  readonly replayed: boolean
}

/** Receipt of `ack`. */
export interface AckReceiptV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Acknowledged delivery. */
  readonly deliveryId: DeliveryId
  /** State after the acknowledgement. */
  readonly state: DeliveryState
  /** True when an identical earlier request answered this call. */
  readonly replayed: boolean
}

/** Paged query of the bound principal's own inbox. */
export interface InboxPageQueryV1 extends PageQueryV1 {
  /** Scope filter. */
  readonly scopeId?: ScopeId
  /** State filter. */
  readonly states?: readonly DeliveryState[]
}

/** Query of one delivery the bound principal sent or received; otherwise `NOT_FOUND`. */
export interface DeliveryQueryV1 {
  /** Delivery id. */
  readonly deliveryId: DeliveryId
}
