/**
 * Host-derived hop accounting (ADR-0007 §8, M7). The hop context of a principal is the latest wake
 * delivery to its endpoint, held by messaging; every send or reply from that endpoint derives its
 * causation and hop count from it. Requests never carry these values, and `replyTo` never affects them.
 */
import type { DeliveryId } from './types.js'

/** The wake delivery that started the sender's current turn, as recorded by messaging. */
export interface HopTriggerV1 {
  /** Delivery that woke the sender's endpoint. */
  readonly deliveryId: DeliveryId
  /** Hop count of the message carried by that delivery. */
  readonly hopCount: number
}

/** Causation and hop count stamped on an outgoing message. */
export interface HopContextV1 {
  /** Triggering delivery; absent for an independent human-initiated send. */
  readonly causationId?: DeliveryId
  /** Automated causal-chain length: 0 without a trigger, otherwise trigger + 1. */
  readonly hopCount: number
}

/** Derives the hop context of an outgoing send or reply from the sender's latest wake delivery. */
export function nextHop(trigger: HopTriggerV1 | undefined): HopContextV1 {
  if (trigger === undefined) return { hopCount: 0 }
  return { causationId: trigger.deliveryId, hopCount: trigger.hopCount + 1 }
}
