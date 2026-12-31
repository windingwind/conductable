/**
 * Outbox delivery worker and IN_DOUBT reconciler for `@conductable/messaging`.
 *
 * Claims due outbox rows under a lease, applies wakeup policies (batching,
 * cooldown, hop limit, budget, running-target queueing), deduplicates per
 * `(deliveryId, endpointKey)`, and invokes `EndpointProviderV1` strictly outside
 * any database transaction (spec pp.26, 29, 32).
 */
import type {
  DeliveryId,
  EndpointAddressV1,
  EndpointProviderId,
  EndpointProviderV1,
  WakeupPolicyV1,
} from '@conductable/api-v1/messaging'
import type { MessagingRepository } from './repository.js'
import { DEFAULT_WAKEUP_POLICY, decideWakeup } from './wakeup.js'

/** Resolves a participant ID to its target endpoint address for outbound delivery. */
export type EndpointAddressResolver = (participantId: string) => EndpointAddressV1 | undefined

/** Reports whether a recipient participant currently has an active running execution. */
export type TargetRunningProbe = (participantId: string) => boolean

/** Options for constructing `DeliveryWorker`. */
export interface DeliveryWorkerOptions {
  readonly repository: MessagingRepository
  readonly getProvider: (providerId: EndpointProviderId) => EndpointProviderV1 | undefined
  readonly getWakeupPolicy: () => WakeupPolicyV1
  readonly resolveAddress?: EndpointAddressResolver
  readonly isTargetRunning?: TargetRunningProbe
  readonly clock?: () => number
  readonly leaseMs?: number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
}

/** Result of processing one outbox item. */
export type ProcessOutcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'delivered'; readonly deliveryId: DeliveryId; readonly wake: boolean }
  | { readonly kind: 'deferred'; readonly deliveryId: DeliveryId; readonly reason: string }
  | { readonly kind: 'in_doubt'; readonly deliveryId: DeliveryId; readonly reason: string }
  | { readonly kind: 'retried'; readonly deliveryId: DeliveryId; readonly errorCode: string }
  | { readonly kind: 'dead_letter'; readonly deliveryId: DeliveryId; readonly errorCode: string }

function endpointKeyOf(address: EndpointAddressV1): string {
  return `${address.providerId}:${address.accountId}:${address.conversationId ?? ''}:${address.threadId ?? ''}`
}

/** Outbox delivery worker that never executes transport I/O inside a DB transaction. */
export class DeliveryWorker {
  private readonly repository: MessagingRepository
  private readonly getProvider: (providerId: EndpointProviderId) => EndpointProviderV1 | undefined
  private readonly getWakeupPolicy: () => WakeupPolicyV1
  private readonly resolveAddress: EndpointAddressResolver
  private readonly isTargetRunning: TargetRunningProbe
  private readonly now: () => number
  private readonly leaseMs: number
  private readonly maxAttempts: number
  private readonly retryDelayMs: number

  constructor(options: DeliveryWorkerOptions) {
    this.repository = options.repository
    this.getProvider = options.getProvider
    this.getWakeupPolicy = options.getWakeupPolicy
    this.resolveAddress = options.resolveAddress ?? (() => undefined)
    this.isTargetRunning = options.isTargetRunning ?? (() => false)
    this.now = options.clock ?? (() => Date.now())
    this.leaseMs = options.leaseMs ?? 10_000
    this.maxAttempts = options.maxAttempts ?? 3
    this.retryDelayMs = options.retryDelayMs ?? 1_000
  }

  /** Claim and process at most one due outbox item. */
  async processOnce(): Promise<ProcessOutcome> {
    const ts = this.now()
    const claimed = this.repository.claimNextOutbox(ts, this.leaseMs)
    if (!claimed) return { kind: 'idle' }

    const { outboxId, delivery, message } = claimed
    const policy = this.getWakeupPolicy() ?? DEFAULT_WAKEUP_POLICY
    const lastWakeAt = this.repository.lastWakeTime(delivery.recipientId)
    const decision = decideWakeup({
      policy,
      deliveryMode: message.delivery,
      hopCount: message.hopCount,
      targetRunning: this.isTargetRunning(delivery.recipientId),
      ...(lastWakeAt !== undefined ? { lastWakeAt } : {}),
      recentWakeCount: this.repository.countRecentWakes(delivery.recipientId, ts - policy.budgetWindowMs),
      now: ts,
    })

    if (decision.kind === 'suppress_loop') {
      this.repository.failOrDeadLetter(delivery.id, outboxId, false, decision.reason, delivery.attempts, this.maxAttempts, this.retryDelayMs, ts)
      return { kind: 'dead_letter', deliveryId: delivery.id, errorCode: decision.reason }
    }
    if (decision.kind === 'batch' && delivery.attempts === 1) {
      this.repository.deferOutbox(delivery.id, outboxId, decision.deferUntil, ts)
      return { kind: 'deferred', deliveryId: delivery.id, reason: decision.reason }
    }

    const address = this.resolveAddress(delivery.recipientId)
    const provider = address ? this.getProvider(address.providerId) : undefined
    if (!address || !provider) {
      // Durable inbox delivery succeeds even without an active external transport (inbox-only).
      this.repository.markDelivered(delivery.id, outboxId, `inbox:${delivery.recipientId}`, undefined, ts)
      return { kind: 'delivered', deliveryId: delivery.id, wake: false }
    }

    const epKey = endpointKeyOf(address)
    if (this.repository.hasSentToEndpoint(delivery.id, epKey)) {
      this.repository.markDelivered(delivery.id, outboxId, epKey, undefined, ts)
      return { kind: 'delivered', deliveryId: delivery.id, wake: false }
    }

    const shouldWake = decision.kind === 'wake'
    // External side effect executes strictly OUTSIDE any SQLite transaction.
    const receipt = await provider.deliver(address, { deliveryId: delivery.id, message, wake: shouldWake })
    const afterTs = this.now()

    if (receipt.kind === 'delivered') {
      this.repository.recordEndpointSent(delivery.id, epKey, afterTs)
      if (shouldWake) this.repository.recordWake(delivery.recipientId, afterTs)
      this.repository.markDelivered(delivery.id, outboxId, epKey, receipt.externalReceiptId, afterTs)
      return { kind: 'delivered', deliveryId: delivery.id, wake: shouldWake }
    }
    if (receipt.kind === 'in_doubt') {
      this.repository.markInDoubt(delivery.id, outboxId, epKey, receipt.reason, afterTs)
      return { kind: 'in_doubt', deliveryId: delivery.id, reason: receipt.reason }
    }
    this.repository.failOrDeadLetter(
      delivery.id,
      outboxId,
      receipt.retryable,
      receipt.errorCode,
      delivery.attempts,
      this.maxAttempts,
      this.retryDelayMs,
      afterTs,
    )
    const dead = !receipt.retryable || delivery.attempts >= this.maxAttempts
    return dead
      ? { kind: 'dead_letter', deliveryId: delivery.id, errorCode: receipt.errorCode }
      : { kind: 'retried', deliveryId: delivery.id, errorCode: receipt.errorCode }
  }

  /** Reconcile `IN_DOUBT` deliveries via provider evidence without blindly resending. */
  async reconcileInDoubt(): Promise<number> {
    let resolved = 0
    for (const delivery of this.repository.listInDoubt()) {
      const address = this.resolveAddress(delivery.recipientId)
      const provider = address ? this.getProvider(address.providerId) : undefined
      if (!address || !provider?.reconcile) continue
      const outcome = await provider.reconcile(delivery.id, address)
      const ts = this.now()
      if (outcome.kind === 'delivered') {
        this.repository.resolveInDoubt(delivery.id, 'delivered', outcome.externalReceiptId, ts)
        resolved++
      } else if (outcome.kind === 'failed' && !outcome.retryable) {
        this.repository.resolveInDoubt(delivery.id, 'dead_letter', outcome.errorCode, ts)
        resolved++
      }
    }
    return resolved
  }
}
