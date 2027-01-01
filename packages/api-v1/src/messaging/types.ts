/**
 * Public v1 IDs, enums, content parts, endpoint address, delivery receipt, and wakeup policy
 * contracts for `@conductable/api-v1/messaging` (spec pp.26, 29; ADR-0007).
 *
 * Pure types and constants only — no implementation logic.
 */

import type { BindingRecordV1 } from '../organization/records.js'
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

/** Stable registered endpoint routing policy identifier. */
export type EndpointRoutingPolicyId = string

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

/** Endpoint address key = provider instance + platform account + conversation/thread (spec p.29). */
export interface EndpointAddressV1 {
  readonly providerId: EndpointProviderId
  readonly accountId: string
  readonly conversationId?: string
  readonly threadId?: string
}

/** Outcome returned by an `EndpointTransportV1.deliver` or `reconcile` call. */
export type DeliveryReceiptV1 =
  | { readonly kind: 'delivered'; readonly externalReceiptId?: string }
  | { readonly kind: 'in_doubt'; readonly reason: string }
  | { readonly kind: 'failed'; readonly retryable: boolean; readonly errorCode: string }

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

/** One ordered candidate endpoint selected by an `EndpointRoutingPolicyV1` (spec p.29, ADR-0013 §1). */
export interface EndpointCandidateV1 {
  /** Bound endpoint reference for audit/dedupe correlation. */
  readonly endpointRef: EndpointRef
  /** Target transport address to deliver to. */
  readonly address: EndpointAddressV1
}

/** Inputs passed to `EndpointRoutingPolicyV1.select` when choosing primary and backup endpoints. */
export interface EndpointRoutingContextV1 {
  /** Recipient participant being routed to. */
  readonly participantId: ParticipantId
  /** Message scope. */
  readonly scopeId: ScopeId
  /** Currently active bindings for `participantId`. */
  readonly activeBindings: readonly BindingRecordV1[]
  /** Optional report/event category for domain-specific routing. */
  readonly eventCategory?: string
  /** Delivery urgency/batching mode requested on the message. */
  readonly urgency: DeliveryMode
}

/** Pure selector returning ordered primary and backup delivery candidates for a participant (spec p.29, ADR-0013 §1). */
export interface EndpointRoutingPolicyV1 {
  /** Unique policy identifier. */
  readonly id: EndpointRoutingPolicyId
  /** Returns ordered candidates (primary first, then failover backups); empty array defers delivery. */
  select(context: EndpointRoutingContextV1): readonly EndpointCandidateV1[]
}
