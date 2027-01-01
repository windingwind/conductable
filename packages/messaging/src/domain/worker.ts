/**
 * Outbox delivery worker and IN_DOUBT reconciler for `@conductable/messaging`.
 *
 * Persists target endpoint + IN_DOUBT BEFORE external transport I/O so lost
 * receipts or exceptions never cause blind resends (spec p.26). Settles batched
 * `EndpointTransportV1` deliveries per member atomically (missing member receipts
 * remain `IN_DOUBT`) and reconciles each `IN_DOUBT` member independently with
 * bounded timeout and per-item failure isolation.
 */
import { randomUUID } from 'node:crypto'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointCandidateV1,
  EndpointProviderId,
  EndpointTransportV1,
  MemberReceiptV1,
  MessageRecordV1,
  WakeupPolicyV1,
} from '@conductable/api-v1/messaging'
import type { BatchSettlementEntry, ClaimedOutboxItem, MessagingRepository } from './repository.js'
import { DEFAULT_WAKEUP_POLICY, decideWakeup } from './wakeup.js'

/** Resolves a participant ID to its target endpoint address for outbound delivery. */
export type EndpointAddressResolver = (
  participantId: string,
) => EndpointAddressV1 | undefined | Promise<EndpointAddressV1 | undefined>

/** Resolves ordered primary/backup endpoint candidates for a message (ADR-0013 §1). */
export type EndpointCandidateResolver = (
  message: MessageRecordV1,
) => readonly EndpointCandidateV1[] | undefined | Promise<readonly EndpointCandidateV1[] | undefined>

/** Point-of-use sender authority revalidation immediately before external dispatch (ADR-0012 §1). */
export type SenderRevalidator = (message: MessageRecordV1) => boolean | Promise<boolean>

/** Reports whether a recipient participant currently has an active running execution. */
export type TargetRunningProbe = (participantId: string) => boolean

/** Options for constructing `DeliveryWorker`. */
export interface DeliveryWorkerOptions {
  readonly repository: MessagingRepository
  readonly getTransport: (providerId: EndpointProviderId) => EndpointTransportV1 | undefined
  readonly getWakeupPolicy: () => WakeupPolicyV1
  readonly resolveAddress?: EndpointAddressResolver
  readonly resolveCandidates?: EndpointCandidateResolver
  readonly revalidateSender?: SenderRevalidator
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
    return undefined
  }
}

function routeKeyOf(candidates: readonly EndpointCandidateV1[]): string {
  return JSON.stringify(candidates.map(c => c.address))
}

function indexMemberReceipts(receipts: readonly MemberReceiptV1[]): Map<DeliveryId, DeliveryReceiptV1> {
  const byId = new Map<DeliveryId, DeliveryReceiptV1>()
  for (const r of receipts) {
    if (byId.has(r.deliveryId)) {
      byId.set(r.deliveryId, { kind: 'in_doubt', reason: 'conflicting-member-receipts' })
    } else {
      byId.set(r.deliveryId, r.receipt)
    }
  }
  return byId
}

/** Optional post-commit cleanup hook implemented by stateful transports (e.g. `@conductable/agent-tools`). */
interface PostCommitCleanupTransport extends EndpointTransportV1 {
  confirmSettled?(deliveryIds: readonly DeliveryId[]): void
}

/** Outbox delivery worker that persists uncertain state before external I/O. */
export class DeliveryWorker {
  private readonly repository: MessagingRepository
  private readonly getTransport: (providerId: EndpointProviderId) => EndpointTransportV1 | undefined
  private readonly getWakeupPolicy: () => WakeupPolicyV1
  private readonly resolveAddress: EndpointAddressResolver
  private readonly resolveCandidates?: EndpointCandidateResolver
  private readonly revalidateSender?: SenderRevalidator
  private readonly isTargetRunning: TargetRunningProbe
  private readonly now: () => number
  private readonly leaseMs: number
  private readonly maxAttempts: number
  private readonly retryDelayMs: number
  private readonly reconcileTimeoutMs: number
  private readonly onBeforeBatchPeerSettle?: () => void

  constructor(options: DeliveryWorkerOptions) {
    this.repository = options.repository
    this.getTransport = options.getTransport
    this.getWakeupPolicy = options.getWakeupPolicy
    this.resolveAddress = options.resolveAddress ?? (() => undefined)
    if (options.resolveCandidates !== undefined) this.resolveCandidates = options.resolveCandidates
    if (options.revalidateSender !== undefined) this.revalidateSender = options.revalidateSender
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
      enqueuedAt: Date.parse(claimed.message.createdAt),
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

  private async resolveOrderedCandidates(message: MessageRecordV1): Promise<readonly EndpointCandidateV1[]> {
    const policyCandidates = this.resolveCandidates ? await this.resolveCandidates(message) : undefined
    if (policyCandidates !== undefined) return policyCandidates
    const single = await this.resolveAddress(message.to)
    return single ? [{ endpointRef: encodeEndpointKey(single), address: single }] : []
  }

  private async dispatchClaimed(
    primary: ClaimedOutboxItem,
    peers: readonly ClaimedOutboxItem[],
    shouldWake: boolean,
    ts: number,
  ): Promise<ProcessOutcome> {
    const candidates = await this.resolveOrderedCandidates(primary.message)
    const primaryRouteKey = routeKeyOf(candidates)

    // Resolve routes per batch peer and coalesce only peers with an identical ordered route;
    // peers with a different route (or empty route) release their lease immediately for their own turn.
    const compatiblePeers: ClaimedOutboxItem[] = []
    for (const peer of peers) {
      const peerCandidates = await this.resolveOrderedCandidates(peer.message)
      if (peerCandidates.length > 0 && routeKeyOf(peerCandidates) === primaryRouteKey) {
        compatiblePeers.push(peer)
      } else {
        this.repository.deferOutbox(peer.delivery.id, peer.outboxId, ts, ts)
      }
    }

    if (candidates.length === 0) {
      // M6: unresolved non-inbox deliveries (wake/batch) defer until a transport registers,
      // independently of shouldWake (e.g. even when targetRunning downgrades wake to false).
      if (primary.message.delivery !== 'inbox') {
        const deferUntil = ts + this.retryDelayMs
        this.repository.deferOutbox(primary.delivery.id, primary.outboxId, deferUntil, ts, 'endpoint-provider-missing')
        for (const peer of compatiblePeers) this.repository.deferOutbox(peer.delivery.id, peer.outboxId, deferUntil, ts, 'endpoint-provider-missing')
        return { kind: 'deferred', deliveryId: primary.delivery.id, reason: 'endpoint-provider-missing' }
      }
      if (!this.repository.markDeliveredIfClaimed(primary.delivery.id, primary.outboxId, primary.claimedUntil, `inbox:${primary.delivery.recipientId}`, undefined, ts)) {
        return { kind: 'idle' }
      }
      for (const peer of compatiblePeers) {
        this.repository.markDeliveredIfClaimed(peer.delivery.id, peer.outboxId, peer.claimedUntil, `inbox:${peer.delivery.recipientId}`, undefined, ts)
      }
      return { kind: 'delivered', deliveryId: primary.delivery.id, wake: false }
    }

    const available = candidates
      .map(candidate => ({ candidate, transport: this.getTransport(candidate.address.providerId) }))
      .filter((entry): entry is { candidate: EndpointCandidateV1; transport: EndpointTransportV1 } => entry.transport !== undefined)
    const first = available[0]
    if (!first) {
      const deferUntil = ts + this.retryDelayMs
      this.repository.deferOutbox(primary.delivery.id, primary.outboxId, deferUntil, ts, 'endpoint-provider-missing')
      for (const peer of compatiblePeers) this.repository.deferOutbox(peer.delivery.id, peer.outboxId, deferUntil, ts, 'endpoint-provider-missing')
      return { kind: 'deferred', deliveryId: primary.delivery.id, reason: 'endpoint-provider-missing' }
    }

    // ADR-0012 §1: revalidate sender authority AFTER routing and immediately before external dispatch.
    let eligiblePeers = compatiblePeers
    if (this.revalidateSender) {
      const revalTs = this.now()
      if (!(await this.revalidateSender(primary.message))) {
        this.repository.failOrDeadLetter(primary.delivery.id, primary.outboxId, false, 'sender-authority-revoked', primary.delivery.attempts, this.maxAttempts, this.retryDelayMs, revalTs)
        for (const peer of compatiblePeers) this.repository.deferOutbox(peer.delivery.id, peer.outboxId, revalTs, revalTs)
        return { kind: 'dead_letter', deliveryId: primary.delivery.id, errorCode: 'sender-authority-revoked' }
      }
      const checked: ClaimedOutboxItem[] = []
      for (const peer of compatiblePeers) {
        if (await this.revalidateSender(peer.message)) {
          checked.push(peer)
        } else {
          this.repository.failOrDeadLetter(peer.delivery.id, peer.outboxId, false, 'sender-authority-revoked', peer.delivery.attempts, this.maxAttempts, this.retryDelayMs, revalTs)
        }
      }
      eligiblePeers = checked
    }

    const initialEpKey = encodeEndpointKey(first.candidate.address)
    if (this.repository.hasSentToEndpoint(primary.delivery.id, initialEpKey)) {
      if (!this.repository.markDeliveredIfClaimed(primary.delivery.id, primary.outboxId, primary.claimedUntil, initialEpKey, undefined, ts)) {
        return { kind: 'idle' }
      }
      for (const peer of eligiblePeers) {
        this.repository.markDeliveredIfClaimed(peer.delivery.id, peer.outboxId, peer.claimedUntil, initialEpKey, undefined, ts)
      }
      return { kind: 'delivered', deliveryId: primary.delivery.id, wake: false }
    }

    // Persist every member's IN_DOUBT state + wake batch metadata BEFORE external I/O,
    // so every member is independently reconcilable and a confirmed wake counts once per batch.
    const wakeBatchId = shouldWake ? `wkb_${randomUUID()}` : undefined
    if (!this.repository.beginExternalAttempt(primary.delivery.id, primary.outboxId, primary.claimedUntil, initialEpKey, ts, undefined, shouldWake, wakeBatchId)) {
      return { kind: 'idle' }
    }
    const activePeers = eligiblePeers.filter(p =>
      this.repository.beginExternalAttempt(p.delivery.id, p.outboxId, p.claimedUntil, initialEpKey, ts, undefined, shouldWake, wakeBatchId),
    )
    let activeItems: ClaimedOutboxItem[] = [primary, ...activePeers]

    let chosen = first
    let chosenEpKey = initialEpKey
    let memberReceipts: readonly MemberReceiptV1[] = []
    for (let i = 0; i < available.length; i += 1) {
      const entry = available[i]
      if (!entry) break
      if (i > 0) {
        const failoverTs = this.now()
        if (this.revalidateSender) {
          const stillAuthorized: ClaimedOutboxItem[] = []
          for (const item of activeItems) {
            if (await this.revalidateSender(item.message)) {
              stillAuthorized.push(item)
            } else {
              this.repository.failOrDeadLetter(item.delivery.id, item.outboxId, false, 'sender-authority-revoked', item.delivery.attempts, this.maxAttempts, this.retryDelayMs, failoverTs)
            }
          }
          activeItems = stillAuthorized
          if (activeItems.length === 0) {
            return { kind: 'dead_letter', deliveryId: primary.delivery.id, errorCode: 'sender-authority-revoked' }
          }
        }
        chosen = entry
        chosenEpKey = encodeEndpointKey(entry.candidate.address)
        for (const item of activeItems) {
          this.repository.updateInDoubtEndpoint(item.delivery.id, chosenEpKey, failoverTs)
        }
      }
      try {
        memberReceipts = await entry.transport.deliver(entry.candidate.address, {
          members: activeItems.map(item => ({ deliveryId: item.delivery.id, message: item.message })),
          wake: shouldWake,
        })
      } catch {
        return { kind: 'in_doubt', deliveryId: primary.delivery.id, reason: 'transport-exception' }
      }
      // Fail over to the next backup endpoint ONLY on unambiguous confirmed non-retryable failure for every member;
      // duplicate/conflicting receipts or IN_DOUBT never trigger failover (R03).
      const byId = indexMemberReceipts(memberReceipts)
      const allNonRetryableFailed = activeItems.every(item => {
        const r = byId.get(item.delivery.id)
        return r !== undefined && r.kind === 'failed' && !r.retryable
      })
      if (!allNonRetryableFailed || i === available.length - 1) break
    }

    return this.settleMemberReceipts(activeItems, chosen.transport, chosenEpKey, shouldWake, wakeBatchId, memberReceipts)
  }

  private settleMemberReceipts(
    items: readonly ClaimedOutboxItem[],
    transport: EndpointTransportV1,
    epKey: string,
    shouldWake: boolean,
    wakeBatchId: string | undefined,
    receipts: readonly MemberReceiptV1[],
  ): ProcessOutcome {
    const primary = items[0]
    if (!primary) return { kind: 'idle' }
    const afterTs = this.now()
    const byId = indexMemberReceipts(receipts)

    const entries: BatchSettlementEntry[] = items.map(item => {
      const receipt = byId.get(item.delivery.id) ?? { kind: 'in_doubt', reason: 'missing-member-receipt' }
      if (receipt.kind === 'delivered') {
        return {
          kind: 'delivered',
          deliveryId: item.delivery.id,
          outboxId: item.outboxId,
          endpointRef: epKey,
          ...(receipt.externalReceiptId !== undefined ? { externalReceiptId: receipt.externalReceiptId } : {}),
        }
      }
      if (receipt.kind === 'in_doubt') {
        return {
          kind: 'in_doubt',
          deliveryId: item.delivery.id,
          outboxId: item.outboxId,
          endpointRef: epKey,
          reason: receipt.reason,
          detachFromBatchParent: true,
        }
      }
      return {
        kind: 'failed',
        deliveryId: item.delivery.id,
        outboxId: item.outboxId,
        retryable: receipt.retryable,
        errorCode: receipt.errorCode,
        attempts: item.delivery.attempts,
        maxAttempts: this.maxAttempts,
        retryDelayMs: this.retryDelayMs,
      }
    })

    const anyDelivered = entries.some(e => e.kind === 'delivered')
    const wakeRecord =
      shouldWake && anyDelivered
        ? { participantId: primary.delivery.recipientId, ts: afterTs, ...(wakeBatchId !== undefined ? { batchId: wakeBatchId } : {}) }
        : undefined
    this.repository.settleBatch(entries, wakeRecord, afterTs, this.onBeforeBatchPeerSettle)

    // Notify transport ONLY after SQLite COMMIT so crash/rollback before commit preserves correlation rows.
    const settledIds = entries
      .filter(
        e =>
          e.kind === 'delivered'
          || (e.kind === 'failed' && (!e.retryable || e.attempts >= e.maxAttempts)),
      )
      .map(e => e.deliveryId)
    if (settledIds.length > 0) {
      ;(transport as PostCommitCleanupTransport).confirmSettled?.(settledIds)
    }

    const primaryReceipt = byId.get(primary.delivery.id) ?? { kind: 'in_doubt', reason: 'missing-member-receipt' }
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

  /** Reconcile `IN_DOUBT` deliveries independently with bounded per-item timeout and failure isolation. */
  async reconcileInDoubt(): Promise<number> {
    let resolved = 0
    for (const delivery of this.repository.listInDoubt()) {
      try {
        const address = parseEndpointKey(delivery.endpointRef) ?? (await this.resolveAddress(delivery.recipientId))
        const transport = address ? this.getTransport(address.providerId) : undefined
        if (!address || !transport?.reconcile) continue
        const outcome = await this.runBoundedReconcile(transport.reconcile(delivery.id, address))
        if (!outcome) continue
        const ts = this.now()
        if (this.repository.resolveInDoubtOutcome(delivery.id, outcome, ts)) {
          ;(transport as PostCommitCleanupTransport).confirmSettled?.([delivery.id])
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
