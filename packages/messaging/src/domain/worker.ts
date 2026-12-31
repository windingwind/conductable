/**
 * Outbox delivery worker and IN_DOUBT reconciler for `@conductable/messaging`.
 *
 * Persists target endpoint + IN_DOUBT BEFORE external transport I/O so lost
 * receipts or exceptions never cause blind resends (spec p.26). Releases batched
 * messages anchored to first enqueue and reconciles IN_DOUBT against the recorded
 * endpoint before any further action.
 */
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointProviderId,
  EndpointProviderV1,
  WakeupPolicyV1,
} from '@conductable/api-v1/messaging'
import type { BatchSettlementEntry, ClaimedOutboxItem, MessagingRepository } from './repository.js'
import { DEFAULT_WAKEUP_POLICY, decideWakeup } from './wakeup.js'

/** Resolves a participant ID to its target endpoint address for outbound delivery. */
export type EndpointAddressResolver = (
  participantId: string,
) => EndpointAddressV1 | undefined | Promise<EndpointAddressV1 | undefined>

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
  readonly reconcileTimeoutMs?: number
  readonly onBeforeBatchPeerSettle?: () => void
}

/** Result of processing one outbox item. */
export type ProcessOutcome =
  | { readonly kind: 'idle' }
  | { readonly kind: 'delivered'; readonly deliveryId: DeliveryId; readonly wake: boolean }
  | { readonly kind: 'deferred'; readonly deliveryId: DeliveryId; readonly reason: string }
  | { readonly kind: 'in_doubt'; readonly deliveryId: DeliveryId; readonly reason: string }
  | { readonly kind: 'retried'; readonly deliveryId: DeliveryId; readonly errorCode: string }
  | { readonly kind: 'dead_letter'; readonly deliveryId: DeliveryId; readonly errorCode: string }

/** Serialize an `EndpointAddressV1` into a stable key persisted in `deliveries.endpoint_ref`. */
export function encodeEndpointKey(address: EndpointAddressV1): string {
  return JSON.stringify(address)
}

/** Parse a persisted `endpoint_ref` back into an `EndpointAddressV1`, if valid. */
export function parseEndpointKey(raw: string | undefined): EndpointAddressV1 | undefined {
  if (!raw || !raw.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<EndpointAddressV1>
    if (typeof parsed.providerId === 'string' && typeof parsed.accountId === 'string') {
      return {
        providerId: parsed.providerId,
        accountId: parsed.accountId,
        ...(typeof parsed.conversationId === 'string' ? { conversationId: parsed.conversationId } : {}),
        ...(typeof parsed.threadId === 'string' ? { threadId: parsed.threadId } : {}),
      }
    }
    return undefined
  } catch {
    // Non-JSON endpointRef (e.g. inbox:participant) is not a transport address.
    return undefined
  }
}

/** Outbox delivery worker that persists uncertain state before external I/O. */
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
  private readonly reconcileTimeoutMs: number
  private readonly onBeforeBatchPeerSettle?: () => void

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
    this.reconcileTimeoutMs = options.reconcileTimeoutMs ?? 5_000
    if (options.onBeforeBatchPeerSettle !== undefined) {
      this.onBeforeBatchPeerSettle = options.onBeforeBatchPeerSettle
    }
  }

  /** Claim and process at most one due outbox item (plus any due batch peers). */
  async processOnce(): Promise<ProcessOutcome> {
    const ts = this.now()
    const claimed = this.repository.claimNextOutbox(ts, this.leaseMs)
    if (!claimed) return { kind: 'idle' }

    const policy = this.getWakeupPolicy() ?? DEFAULT_WAKEUP_POLICY
    const lastWakeAt = this.repository.lastWakeTime(claimed.delivery.recipientId)
    const decision = decideWakeup({
      policy,
      deliveryMode: claimed.message.delivery,
      hopCount: claimed.message.hopCount,
      targetRunning: this.isTargetRunning(claimed.delivery.recipientId),
      enqueuedAt: claimed.message.createdAt,
      ...(lastWakeAt !== undefined ? { lastWakeAt } : {}),
      recentWakeCount: this.repository.countRecentWakes(claimed.delivery.recipientId, ts - policy.budgetWindowMs),
      now: ts,
    })

    if (decision.kind === 'suppress_loop') {
      this.repository.failOrDeadLetter(claimed.delivery.id, claimed.outboxId, false, decision.reason, claimed.delivery.attempts, this.maxAttempts, this.retryDelayMs, ts)
      return { kind: 'dead_letter', deliveryId: claimed.delivery.id, errorCode: decision.reason }
    }
    if (decision.kind === 'batch') {
      this.repository.deferOutbox(claimed.delivery.id, claimed.outboxId, decision.deferUntil, ts)
      return { kind: 'deferred', deliveryId: claimed.delivery.id, reason: decision.reason }
    }

    const batchPeers =
      claimed.message.delivery === 'batch'
        ? this.repository.claimDueBatchForRecipient(claimed.delivery.recipientId, claimed.outboxId, policy.maxHops, ts, this.leaseMs)
        : []
    return this.dispatchClaimed(claimed, batchPeers, decision.kind === 'wake', ts)
  }

  private async dispatchClaimed(
    primary: ClaimedOutboxItem,
    peers: readonly ClaimedOutboxItem[],
    shouldWake: boolean,
    ts: number,
  ): Promise<ProcessOutcome> {
    const address = await this.resolveAddress(primary.delivery.recipientId)
    if (!address) {
      if (!this.repository.markDeliveredIfClaimed(primary.delivery.id, primary.outboxId, primary.claimedUntil, `inbox:${primary.delivery.recipientId}`, undefined, ts)) {
        return { kind: 'idle' }
      }
      for (const peer of peers) {
        this.repository.markDeliveredIfClaimed(peer.delivery.id, peer.outboxId, peer.claimedUntil, `inbox:${peer.delivery.recipientId}`, undefined, ts)
      }
      return { kind: 'delivered', deliveryId: primary.delivery.id, wake: false }
    }

    const provider = this.getProvider(address.providerId)
    if (!provider) {
      // M6: missing endpoint provider leaves delivery pending (accepted) instead of falsely marking delivered.
      const deferUntil = ts + this.retryDelayMs
      this.repository.deferOutbox(primary.delivery.id, primary.outboxId, deferUntil, ts)
      for (const peer of peers) this.repository.deferOutbox(peer.delivery.id, peer.outboxId, deferUntil, ts)
      return { kind: 'deferred', deliveryId: primary.delivery.id, reason: 'endpoint-provider-missing' }
    }

    const epKey = encodeEndpointKey(address)
    if (this.repository.hasSentToEndpoint(primary.delivery.id, epKey)) {
      if (!this.repository.markDeliveredIfClaimed(primary.delivery.id, primary.outboxId, primary.claimedUntil, epKey, undefined, ts)) {
        return { kind: 'idle' }
      }
      for (const peer of peers) {
        this.repository.markDeliveredIfClaimed(peer.delivery.id, peer.outboxId, peer.claimedUntil, epKey, undefined, ts)
      }
      return { kind: 'delivered', deliveryId: primary.delivery.id, wake: false }
    }

    // Transports that cannot confirm a batch atomically receive each member separately so a single
    // primary receipt is never applied to peers without member-specific evidence (M5).
    if (peers.length > 0 && !provider.supportsAtomicBatch) {
      const primaryOutcome = await this.dispatchSingle(primary, address, epKey, provider, shouldWake, ts)
      for (const peer of peers) {
        await this.dispatchSingle(peer, address, epKey, provider, false, ts)
      }
      return primaryOutcome
    }

    // Conditionally transition pending -> IN_DOUBT on our exact claim BEFORE external I/O.
    if (!this.repository.beginExternalAttempt(primary.delivery.id, primary.outboxId, primary.claimedUntil, epKey, ts)) {
      return { kind: 'idle' }
    }
    const activePeers = peers.filter(p =>
      this.repository.beginExternalAttempt(p.delivery.id, p.outboxId, p.claimedUntil, epKey, ts, primary.delivery.id),
    )
    const activeItems = [primary, ...activePeers]

    let receipt: DeliveryReceiptV1
    try {
      const outbound = {
        deliveryId: primary.delivery.id,
        message: primary.message,
        wake: shouldWake,
        ...(activePeers.length > 0
          ? {
              batchMessages: activePeers.map(p => p.message),
              batchDeliveryIds: activePeers.map(p => p.delivery.id),
            }
          : {}),
      }
      receipt = await provider.deliver(address, outbound)
    } catch {
      // Transport threw after possible side effect; leave parked in IN_DOUBT for reconciliation.
      return { kind: 'in_doubt', deliveryId: primary.delivery.id, reason: 'transport-exception' }
    }

    return this.settleReceipt(activeItems, epKey, shouldWake, receipt)
  }

  private async dispatchSingle(
    item: ClaimedOutboxItem,
    address: EndpointAddressV1,
    epKey: string,
    provider: EndpointProviderV1,
    shouldWake: boolean,
    ts: number,
  ): Promise<ProcessOutcome> {
    if (this.repository.hasSentToEndpoint(item.delivery.id, epKey)) {
      return this.repository.markDeliveredIfClaimed(item.delivery.id, item.outboxId, item.claimedUntil, epKey, undefined, ts)
        ? { kind: 'delivered', deliveryId: item.delivery.id, wake: false }
        : { kind: 'idle' }
    }
    if (!this.repository.beginExternalAttempt(item.delivery.id, item.outboxId, item.claimedUntil, epKey, ts)) {
      return { kind: 'idle' }
    }
    let receipt: DeliveryReceiptV1
    try {
      receipt = await provider.deliver(address, {
        deliveryId: item.delivery.id,
        message: item.message,
        wake: shouldWake,
      })
    } catch {
      return { kind: 'in_doubt', deliveryId: item.delivery.id, reason: 'transport-exception' }
    }
    return this.settleReceipt([item], epKey, shouldWake, receipt)
  }

  private settleReceipt(
    items: readonly ClaimedOutboxItem[],
    epKey: string,
    shouldWake: boolean,
    receipt: DeliveryReceiptV1,
  ): ProcessOutcome {
    const primary = items[0]
    if (!primary) return { kind: 'idle' }
    const afterTs = this.now()
    const memberReceipts = receipt.kind === 'delivered' ? receipt.memberReceipts : undefined
    const primaryReceipt = memberReceipts?.[primary.delivery.id] ?? receipt
    const primaryIsTerminal = primaryReceipt.kind !== 'in_doubt'

    const entries: BatchSettlementEntry[] = items.map(item => {
      const itemReceipt = memberReceipts?.[item.delivery.id] ?? receipt
      if (itemReceipt.kind === 'delivered') {
        return {
          kind: 'delivered',
          deliveryId: item.delivery.id,
          outboxId: item.outboxId,
          endpointRef: epKey,
          ...(itemReceipt.externalReceiptId !== undefined ? { externalReceiptId: itemReceipt.externalReceiptId } : {}),
        }
      }
      if (itemReceipt.kind === 'in_doubt') {
        return {
          kind: 'in_doubt',
          deliveryId: item.delivery.id,
          outboxId: item.outboxId,
          endpointRef: epKey,
          reason: itemReceipt.reason,
          detachFromBatchParent: primaryIsTerminal && item.delivery.id !== primary.delivery.id,
        }
      }
      return {
        kind: 'failed',
        deliveryId: item.delivery.id,
        outboxId: item.outboxId,
        retryable: itemReceipt.retryable,
        errorCode: itemReceipt.errorCode,
        attempts: item.delivery.attempts,
        maxAttempts: this.maxAttempts,
        retryDelayMs: this.retryDelayMs,
      }
    })

    const anyDelivered = entries.some(e => e.kind === 'delivered')
    const wakeRecord = shouldWake && anyDelivered ? { participantId: primary.delivery.recipientId, ts: afterTs } : undefined
    this.repository.settleBatch(entries, wakeRecord, afterTs, this.onBeforeBatchPeerSettle)

    if (primaryReceipt.kind === 'delivered') {
      return { kind: 'delivered', deliveryId: primary.delivery.id, wake: shouldWake }
    }
    if (primaryReceipt.kind === 'in_doubt') {
      return { kind: 'in_doubt', deliveryId: primary.delivery.id, reason: primaryReceipt.reason }
    }
    const dead = !primaryReceipt.retryable || primary.delivery.attempts >= this.maxAttempts
    return dead
      ? { kind: 'dead_letter', deliveryId: primary.delivery.id, errorCode: primaryReceipt.errorCode }
      : { kind: 'retried', deliveryId: primary.delivery.id, errorCode: primaryReceipt.errorCode }
  }

  /** Reconcile `IN_DOUBT` deliveries with bounded per-item timeout and failure isolation. */
  async reconcileInDoubt(): Promise<number> {
    let resolved = 0
    for (const delivery of this.repository.listInDoubt()) {
      try {
        const address = parseEndpointKey(delivery.endpointRef) ?? (await this.resolveAddress(delivery.recipientId))
        const provider = address ? this.getProvider(address.providerId) : undefined
        if (!address || !provider?.reconcile) continue
        const outcome = await this.runBoundedReconcile(provider.reconcile(delivery.id, address))
        if (!outcome) continue
        const ts = this.now()
        if (outcome.kind === 'delivered') {
          this.repository.resolveInDoubt(delivery.id, 'delivered', outcome.externalReceiptId, ts)
          resolved++
        } else if (outcome.kind === 'failed' && !outcome.retryable) {
          this.repository.resolveInDoubt(delivery.id, 'dead_letter', outcome.errorCode, ts)
          resolved++
        }
      } catch {
        // Isolate per-item reconcile failure: keep item IN_DOUBT and continue scanning.
      }
    }
    return resolved
  }

  private async runBoundedReconcile(pending: Promise<DeliveryReceiptV1>): Promise<DeliveryReceiptV1 | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), this.reconcileTimeoutMs)
        timer.unref?.()
      })
      return await Promise.race([pending, timeout])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
