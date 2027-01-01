/**
 * Bound messaging view (`BoundClientV1.messaging`), its inbox subscription, and the messaging
 * registry under `MESSAGING_SERVICE_KEY` with the outbound transport SPI (spec pp.26, 29; ADR-0007 §2).
 * Inbound platform messages do not bypass identity: a channel adapter authenticates the platform user
 * (`channelIdentity` credential) and sends through that user's bound client.
 */
import type { Cursor, Disposer, PageV1, ResultV1 } from '../common/index.js'
import type { ScopeId } from '../organization/types.js'
import type { DeliveryV1, InboxEntryV1, InboxEventV1, MessageRecordV1 } from './records.js'
import type { AckReceiptV1, AckRequestV1, DeliveryQueryV1, InboxPageQueryV1, ReplyRequestV1, SendReceiptV1, SendRequestV1 } from './requests.js'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointProviderId,
  EndpointRoutingPolicyV1,
  WakeupPolicyV1,
} from './types.js'

/** Named read-only queries of the bound messaging view. */
export interface MessagingQueriesV1 {
  /** The bound principal's inbox. */
  inbox: { readonly input: InboxPageQueryV1; readonly output: PageV1<InboxEntryV1> }
  /** One delivery the principal sent or received. */
  delivery: { readonly input: DeliveryQueryV1; readonly output: DeliveryV1 }
}

/** Named commands of the bound messaging view. */
export interface MessagingCommandsV1 {
  /** Sends a direct message as the bound principal. */
  send: { readonly input: SendRequestV1; readonly output: SendReceiptV1 }
  /** Replies to a message delivered to the bound principal. */
  reply: { readonly input: ReplyRequestV1; readonly output: SendReceiptV1 }
  /** Acknowledges processing of a delivery to the bound principal. */
  ack: { readonly input: AckRequestV1; readonly output: AckReceiptV1 }
}

/** Inbox subscription filter; `after` first replays durable events after that cursor, then streams live. */
export interface InboxSubscriptionV1 {
  /** Scope filter. */
  readonly scopeId?: ScopeId
  /** Resume position from a previous `InboxEventV1.cursor`. */
  readonly after?: Cursor
}

/** Messaging operations exposed to a bound client. */
export interface MessagingClientV1 {
  /** Runs a read-only query; `FORBIDDEN` once the client is invalidated. */
  query<K extends keyof MessagingQueriesV1>(
    name: K,
    input: MessagingQueriesV1[K]['input'],
  ): Promise<ResultV1<MessagingQueriesV1[K]['output']>>
  /** Runs a command; a reused requestId with another payload is `CONFLICT`. */
  command<K extends keyof MessagingCommandsV1>(
    name: K,
    input: MessagingCommandsV1[K]['input'],
  ): Promise<ResultV1<MessagingCommandsV1[K]['output']>>
  /** Subscribes to the principal's inbox; a throwing listener is isolated; ends when the client is invalidated. */
  subscribe(filter: InboxSubscriptionV1, listener: (event: InboxEventV1) => void): Disposer
}

/** One member of an outbound delivery; batches keep per-member correlation and settlement (M5). */
export interface OutboundMemberV1 {
  /** Delivery id of this member. */
  readonly deliveryId: DeliveryId
  /** Message to deliver. */
  readonly message: MessageRecordV1
}

/** Outbound payload handed to a transport outside any database transaction. */
export interface OutboundDeliveryV1 {
  /** Members delivered together; a single message is a batch of one. */
  readonly members: readonly OutboundMemberV1[]
  /** True when the recipient should be woken. */
  readonly wake: boolean
}

/** Settlement of one batch member. */
export interface MemberReceiptV1 {
  /** Delivery id of the member. */
  readonly deliveryId: DeliveryId
  /** Member outcome; `in_doubt` is reconciled, never blindly resent. */
  readonly receipt: DeliveryReceiptV1
}

/** Outbound transport implemented by channels and agent bridges (spec p.29); methods reject with `ConductableErrorV1`. */
export interface EndpointTransportV1 {
  /** Transport id. */
  readonly id: EndpointProviderId
  /** Delivers all members and settles each one; a missing member settlement counts as `in_doubt`. */
  deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]>
  /** Resolves an `in_doubt` member, when the transport can tell. */
  reconcile?(deliveryId: DeliveryId, address: EndpointAddressV1): Promise<DeliveryReceiptV1>
}

/** Registrations accepted under `MESSAGING_SERVICE_KEY`; operations go through `BoundClientV1.messaging`. */
export interface MessagingRegistryV1 {
  /** Registers an outbound transport; a duplicate id throws `CONFLICT`. Without one, deliveries wait or report unavailable (M6). */
  register(kind: 'endpoint', transport: EndpointTransportV1): Disposer
  /** Registers a wakeup policy; a duplicate id throws `CONFLICT`. */
  register(kind: 'wakeupPolicy', policy: WakeupPolicyV1): Disposer
  /** Registers an endpoint routing policy for multi-endpoint primary/backup failover (ADR-0013 §1); a duplicate id throws `CONFLICT`. */
  register(kind: 'endpointPolicy', policy: EndpointRoutingPolicyV1): Disposer
}
