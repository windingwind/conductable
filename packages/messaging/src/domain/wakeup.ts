/**
 * Pure wakeup policy evaluation for `@conductable/messaging`.
 *
 * Enforces hop limits (anti-loop), per-participant cooldown, first-enqueue-anchored
 * batching window, wakeup budgets, and default queueing when the target is running
 * (spec p.26).
 */
import type { DeliveryMode, WakeupPolicyV1 } from '@conductable/api-v1/messaging'

/** Conservative default wakeup policy used when no custom policy is registered. */
export const DEFAULT_WAKEUP_POLICY: WakeupPolicyV1 = {
  id: 'default',
  maxHops: 4,
  cooldownMs: 5_000,
  batchWindowMs: 2_000,
  perParticipantBudget: 5,
  budgetWindowMs: 60_000,
  queueWhenRunning: true,
}

/** Input to wakeup decision evaluation. */
export interface WakeupDecisionInput {
  readonly policy: WakeupPolicyV1
  readonly deliveryMode: DeliveryMode
  readonly hopCount: number
  readonly targetRunning: boolean
  /** Timestamp when the message was first enqueued; anchors batch window expiry. */
  readonly enqueuedAt: number
  readonly lastWakeAt?: number
  readonly recentWakeCount: number
  /** Timestamp of the earliest wake inside `[now - budgetWindowMs, now]`; used to compute `retryAfterMs`. */
  readonly earliestWakeInWindow?: number
  readonly now: number
}

/** Discriminated wakeup decision returned by `decideWakeup`. */
export type WakeupDecision =
  | { readonly kind: 'wake' }
  | { readonly kind: 'queue_inbox'; readonly reason: string; readonly retryAfterMs?: number }
  | { readonly kind: 'batch'; readonly deferUntil: number; readonly reason: string }
  | { readonly kind: 'suppress_loop'; readonly reason: string }

/** Evaluate whether a delivery should wake, batch, queue to inbox, or suppress an auto-wake loop. */
export function decideWakeup(input: WakeupDecisionInput): WakeupDecision {
  const { policy } = input
  if (input.hopCount >= policy.maxHops) {
    return { kind: 'suppress_loop', reason: `hop-limit-exceeded:${input.hopCount}>=${policy.maxHops}` }
  }
  if (input.deliveryMode === 'inbox') {
    return { kind: 'queue_inbox', reason: 'delivery-mode-inbox' }
  }
  if (input.targetRunning && policy.queueWhenRunning) {
    return { kind: 'queue_inbox', reason: 'target-running' }
  }
  if (input.recentWakeCount >= policy.perParticipantBudget) {
    const retryAfterMs =
      policy.perParticipantBudget > 0 && input.earliestWakeInWindow !== undefined
        ? Math.max(0, input.earliestWakeInWindow + policy.budgetWindowMs - input.now)
        : undefined
    return {
      kind: 'queue_inbox',
      reason: 'wakeup-budget-exhausted',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    }
  }
  if (input.lastWakeAt !== undefined && input.now - input.lastWakeAt < policy.cooldownMs) {
    return { kind: 'batch', deferUntil: input.lastWakeAt + policy.cooldownMs, reason: 'cooldown-active' }
  }
  if (input.deliveryMode === 'batch') {
    const batchReadyAt = input.enqueuedAt + policy.batchWindowMs
    if (input.now < batchReadyAt) {
      return { kind: 'batch', deferUntil: batchReadyAt, reason: 'batch-window' }
    }
  }
  return { kind: 'wake' }
}
