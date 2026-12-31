/**
 * Host-derived hop accounting (ADR-0007 §8, M7, directive §6). The hop context of a principal is the
 * wake delivery that started its current turn, held by messaging for that turn only; every send or
 * reply during the turn derives causation and hop count from it. The host clears it when the turn ends,
 * so a later independent (human-initiated) turn has no trigger and starts at hop 0. Requests never
 * carry these values, and `replyTo` never affects them.
 */
import type { DeliveryId } from './types.js'

/** The wake delivery that started the sender's current turn; retained by messaging for that turn only. */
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

/** Derives the hop context of an outgoing send or reply; pass `undefined` outside a delivery-started turn. */
export function nextHop(trigger: HopTriggerV1 | undefined): HopContextV1 {
  if (trigger === undefined) return { hopCount: 0 }
  return { causationId: trigger.deliveryId, hopCount: trigger.hopCount + 1 }
}
