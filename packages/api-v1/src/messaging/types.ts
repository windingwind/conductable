/**
 * Public v1 DTOs, commands, queries, and endpoint/wakeup SPIs for `@conductable/api-v1/messaging`.
 *
 * Defines direct authenticated messages, durable inbox/outbox delivery states,
 * endpoint provider transport SPI, and wakeup rate/loop controls (spec pp.26, 29).
 * Pure types and constants only — no implementation logic.
 */
import type { Disposer } from '../common/index.js'
import type { EndpointRef, ParticipantId, ScopeId } from '../organization/types.js'

/** Stable message identifier. */
export type MessageId = string

/** Stable per-recipient delivery record identifier. */
export type DeliveryId = string

/** Stable conversation/workflow correlation identifier. */
export type CorrelationId = string

/** Optional causal parent event/message identifier. */
export type CausationId = string

/** Optional task identifier linking a message to a coordination task. */
export type TaskId = string

/** Stable registered endpoint provider identifier. */
export type EndpointProviderId = string

/** Stable registered wakeup policy identifier. */
export type WakeupPolicyId = string

/** Semantic kind of a direct message (spec p.26). */
export type MessageKind = 'direct' | 'reply' | 'report' | 'request' | 'system'

/** Requested delivery urgency/batching mode (spec p.26). */
export type DeliveryMode = 'inbox' | 'wake' | 'batch'

/** Durable delivery lifecycle states (spec p.26). */
export type DeliveryState = 'accepted' | 'delivered' | 'processed' | 'IN_DOUBT' | 'dead_letter'

/** Structured content part inside a message; external text is always untrusted data. */
export type ContentPartV1 =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'json'; readonly value: Readonly<Record<string, unknown>> }

/** Host-bound authenticated sender identity derived at ingress (never from LLM payload). */
export interface AuthenticatedSenderV1 {
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
  readonly epoch: number
  /**
   * Optional host-bound delivery ID that triggered the current turn (M7 / ADR-0007 §8).
   * When present, `send` and `reply` derive a hop count at least `trigger.hopCount + 1`
   * so omitting `causationId` or replying to an older message cannot reset loop limits.
   */
  readonly triggeringDeliveryId?: DeliveryId
}

/** Durable message record (spec p.26). */
export interface MessageV1 {
  readonly id: MessageId
  readonly from: ParticipantId
  readonly fromBindingEpoch: number
  readonly to: ParticipantId
  readonly scopeId: ScopeId
  readonly taskId?: TaskId
  readonly replyTo?: MessageId
  readonly correlationId: CorrelationId
  readonly causationId?: CausationId
  readonly kind: MessageKind
  readonly content: readonly ContentPartV1[]
  readonly delivery: DeliveryMode
  readonly priority: number
  readonly hopCount: number
  readonly createdAt: number
}

/** Durable per-delivery tracking record distinguishing accepted, delivered, processed, and IN_DOUBT. */
export interface DeliveryRecordV1 {
  readonly id: DeliveryId
  readonly messageId: MessageId
  readonly recipientId: ParticipantId
  readonly endpointRef?: EndpointRef
  readonly state: DeliveryState
  readonly attempts: number
  readonly nextAttemptAt?: number
  readonly claimedUntil?: number
  readonly externalReceiptId?: string
  readonly lastErrorCode?: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** Request payload for `send`; omits `from` and `hopCount` (both derived strictly by host). */
export interface SendMessageRequestV1 {
  readonly requestId: string
  readonly to: ParticipantId
  readonly scopeId: ScopeId
  readonly taskId?: TaskId
  readonly correlationId?: CorrelationId
  readonly causationId?: CausationId
  readonly kind: MessageKind
  readonly content: readonly ContentPartV1[]
  readonly delivery: DeliveryMode
  readonly priority?: number
}

/** Request payload for `reply`; inherits scope/correlation and increments hop count from target message. */
export interface ReplyMessageRequestV1 {
  readonly requestId: string
  readonly replyTo: MessageId
  readonly content: readonly ContentPartV1[]
  readonly delivery?: DeliveryMode
  readonly priority?: number
}

/** Request payload for explicit `ack`, the sole transition from `delivered` to `processed` (spec p.26). */
export interface AckMessageRequestV1 {
  readonly requestId: string
  readonly deliveryId: DeliveryId
}

/** Receipt returned by `send` and `reply` after durable transaction commit. */
export interface SendMessageReceiptV1 {
  readonly messageId: MessageId
  readonly deliveryId: DeliveryId
  readonly state: DeliveryState
  readonly deduplicated: boolean
}

/** Receipt returned by `ack`. */
export interface AckMessageReceiptV1 {
  readonly deliveryId: DeliveryId
  readonly state: DeliveryState
  readonly deduplicated: boolean
}

/** Query filter for `inbox`; requires host-bound authenticated `reader`. */
export interface InboxQueryV1 {
  readonly reader: AuthenticatedSenderV1
  readonly participantId: ParticipantId
  readonly scopeId?: ScopeId
  readonly states?: readonly DeliveryState[]
  readonly limit?: number
}

/** Query filter for `deliveryStatus`; requires host-bound authenticated `reader`. */
export interface DeliveryStatusQueryV1 {
  readonly reader: AuthenticatedSenderV1
  readonly deliveryId: DeliveryId
}

/** Combined message + delivery item returned by `inbox`. */
export interface InboxItemV1 {
  readonly message: MessageV1
  readonly delivery: DeliveryRecordV1
}

/** Endpoint address key = provider instance + platform account + conversation/thread (spec p.29). */
export interface EndpointAddressV1 {
  readonly providerId: EndpointProviderId
  readonly accountId: string
  readonly conversationId?: string
  readonly threadId?: string
}

/** Outbound payload handed to an `EndpointProviderV1` outside any DB transaction. */
export interface OutboundMessageV1 {
  readonly deliveryId: DeliveryId
  readonly message: MessageV1
  readonly wake: boolean
  readonly batchMessages?: readonly MessageV1[]
  readonly batchDeliveryIds?: readonly DeliveryId[]
}

/** Outcome returned by an `EndpointProviderV1.deliver` or `reconcile` call. */
export type DeliveryReceiptV1 =
  | {
      readonly kind: 'delivered'
      readonly externalReceiptId?: string
      /** Optional per-member outcomes for transports that confirm batched deliveries individually. */
      readonly memberReceipts?: Readonly<Record<DeliveryId, DeliveryReceiptV1>>
    }
  | { readonly kind: 'in_doubt'; readonly reason: string }
  | { readonly kind: 'failed'; readonly retryable: boolean; readonly errorCode: string }

/** Host-verified inbound event emitted by an `EndpointProviderV1` (spec p.29). */
export interface VerifiedInboundV1 {
  readonly providerId: EndpointProviderId
  readonly address: EndpointAddressV1
  readonly externalMessageId: string
  readonly receivedAt: number
  readonly content: readonly ContentPartV1[]
  readonly replyToMessageId?: MessageId
}

/** Transport SPI implemented by channels and agent bridges (spec p.29). */
export interface EndpointProviderV1 {
  readonly id: EndpointProviderId
  /** True when `deliver` confirms `batchMessages` atomically (or returns `memberReceipts`). */
  readonly supportsAtomicBatch?: boolean
  deliver(address: EndpointAddressV1, msg: OutboundMessageV1): Promise<DeliveryReceiptV1>
  reconcile?(deliveryId: DeliveryId, address: EndpointAddressV1): Promise<DeliveryReceiptV1>
  subscribe(handler: (event: VerifiedInboundV1) => void): Disposer
}

/** Configurable wakeup policy controlling batching, cooldown, hops, and per-participant budgets (spec p.26). */
export interface WakeupPolicyV1 {
  readonly id: WakeupPolicyId
  readonly maxHops: number
  readonly cooldownMs: number
  readonly batchWindowMs: number
  readonly perParticipantBudget: number
  readonly budgetWindowMs: number
  readonly queueWhenRunning: boolean
}

/** Public v1 query/command/registration service contract for messaging (spec pp.17, 26, 29). */
export interface MessagingServiceV1 {
  query(name: 'inbox', params: InboxQueryV1): Promise<readonly InboxItemV1[]>
  query(name: 'deliveryStatus', params: DeliveryStatusQueryV1): Promise<DeliveryRecordV1 | undefined>

  command(name: 'send', sender: AuthenticatedSenderV1, params: SendMessageRequestV1): Promise<SendMessageReceiptV1>
  command(name: 'reply', sender: AuthenticatedSenderV1, params: ReplyMessageRequestV1): Promise<SendMessageReceiptV1>
  command(name: 'ack', sender: AuthenticatedSenderV1, params: AckMessageRequestV1): Promise<AckMessageReceiptV1>

  register(kind: 'endpoint', provider: EndpointProviderV1): Disposer
  register(kind: 'wakeupPolicy', policy: WakeupPolicyV1): Disposer
}
