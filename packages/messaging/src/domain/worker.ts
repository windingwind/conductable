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
import { conductableError, type ConductableErrorV1 } from '@conductable/api-v1/common'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointCandidateV1,
  EndpointProviderId,
  EndpointTransportV1,
  MemberReceiptV1,
  MessageId,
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

/** Fallback ordered-candidate resolver used when no `endpointPolicy` is registered. */
export type DefaultEndpointCandidateResolver = (
  participantId: string,
) => readonly EndpointCandidateV1[] | Promise<readonly EndpointCandidateV1[]>

/**
 * Point-of-use synchronous batch sender-authority snapshot immediately before external dispatch (ADR-0012 §1).
 * Evaluates all `messages` in one atomic snapshot and returns the `ReadonlySet<MessageId>` of authorized messages;
 * any non-`Set` return value (e.g. a `Promise` from an untyped JS async callback) fails closed for the whole batch.
 */
export type SenderRevalidator = (messages: readonly MessageRecordV1[]) => ReadonlySet<MessageId>

/** Point-of-use async revalidation decision per message immediately before external dispatch (ADR-0012 §1). */
export type SenderRevalidationDecision = 'allow' | 'revoke' | 'defer'

/** Async point-of-use sender authority revalidator (used for bound principals and restored senders). */
export type AsyncSenderRevalidator = (
  messages: readonly MessageRecordV1[],
) => Promise<ReadonlyMap<MessageId, SenderRevalidationDecision>>

/** Reports whether a recipient participant currently has an active running execution. */
export type TargetRunningProbe = (participantId: string) => boolean

/** Options for constructing `DeliveryWorker`. */
export interface DeliveryWorkerOptions {
  readonly repository: MessagingRepository
  readonly getTransport: (providerId: EndpointProviderId) => EndpointTransportV1 | undefined
  readonly getWakeupPolicy: () => WakeupPolicyV1
  readonly resolveAddress?: EndpointAddressResolver
  readonly resolveDefaultCandidates?: DefaultEndpointCandidateResolver
  readonly resolveCandidates?: EndpointCandidateResolver
  readonly revalidateSender?: SenderRevalidator
  readonly revalidateSenderAsync?: AsyncSenderRevalidator
  readonly getSenderAuthorityKey?: (message: MessageRecordV1) => string
  readonly onMessageSettled?: (messageId: MessageId) => void
  /** Optional structured error observer invoked on wakeup budget exhaustion or hop-limit suppression (MSG-02). */
  readonly onWakeupError?: (deliveryId: DeliveryId, error: ConductableErrorV1) => void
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
  | { readonly kind: 'delivered'; readonly deliveryId: DeliveryId; readonly wake: boolean; readonly error?: ConductableErrorV1 }
  | { readonly kind: 'deferred'; readonly deliveryId: DeliveryId; readonly reason: string; readonly error?: ConductableErrorV1 }
  | { readonly kind: 'in_doubt'; readonly deliveryId: DeliveryId; readonly reason: string }
  | { readonly kind: 'retried'; readonly deliveryId: DeliveryId; readonly errorCode: string }
  | { readonly kind: 'dead_letter'; readonly deliveryId: DeliveryId; readonly errorCode: string; readonly error?: ConductableErrorV1 }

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
  return JSON.stringify(candidates.map(c => ({ endpointRef: c.endpointRef, address: c.address })))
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

interface SuppressedWakeContext {
  readonly budget: number
  readonly recentWakeCount: number
  readonly budgetWindowMs: number
  readonly retryAfterMs?: number
}

function buildSuppressedWakeError(item: ClaimedOutboxItem, ctx: SuppressedWakeContext): ConductableErrorV1 {
  return conductableError('UNAVAILABLE', 'wakeup budget exhausted', {
    reason: 'wakeup-budget-exhausted',
    participantId: item.delivery.recipientId,
    scopeId: item.message.scopeId,
    budget: ctx.budget,
    recentWakeCount: ctx.recentWakeCount,
    budgetWindowMs: ctx.budgetWindowMs,
    ...(ctx.retryAfterMs !== undefined ? { retryAfterMs: ctx.retryAfterMs } : {}),
  })
}

/** Outbox delivery worker that persists uncertain state before external I/O. */
export class DeliveryWorker {
  private readonly repository: MessagingRepository
  private readonly getTransport: (providerId: EndpointProviderId) => EndpointTransportV1 | undefined
  private readonly getWakeupPolicy: () => WakeupPolicyV1
  private readonly resolveAddress: EndpointAddressResolver
  private readonly resolveDefaultCandidates?: DefaultEndpointCandidateResolver
  private readonly resolveCandidates?: EndpointCandidateResolver
  private readonly revalidateSender?: SenderRevalidator
  private readonly revalidateSenderAsync?: AsyncSenderRevalidator
  private readonly getSenderAuthorityKey?: (message: MessageRecordV1) => string
  private readonly onMessageSettled?: (messageId: MessageId) => void
  private readonly onWakeupError?: (deliveryId: DeliveryId, error: ConductableErrorV1) => void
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
    if (options.resolveDefaultCandidates !== undefined) this.resolveDefaultCandidates = options.resolveDefaultCandidates
    if (options.resolveCandidates !== undefined) this.resolveCandidates = options.resolveCandidates
    if (options.revalidateSender !== undefined) this.revalidateSender = options.revalidateSender
    if (options.revalidateSenderAsync !== undefined) this.revalidateSenderAsync = options.revalidateSenderAsync
    if (options.getSenderAuthorityKey !== undefined) this.getSenderAuthorityKey = options.getSenderAuthorityKey
    if (options.onMessageSettled !== undefined) this.onMessageSettled = options.onMessageSettled
    if (options.onWakeupError !== undefined) this.onWakeupError = options.onWakeupError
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
    const windowStart = ts - policy.budgetWindowMs
    const recentWakeCount = this.repository.countRecentWakes(claimed.delivery.recipientId, windowStart)
    const earliestWakeInWindow = this.repository.earliestWakeTime(claimed.delivery.recipientId, windowStart)
    const decision = decideWakeup({
      policy,
      deliveryMode: claimed.message.delivery,
      hopCount: claimed.message.hopCount,
      targetRunning: this.isTargetRunning(claimed.delivery.recipientId),
      enqueuedAt: Date.parse(claimed.message.createdAt),
      ...(lastWakeAt !== undefined ? { lastWakeAt } : {}),
      recentWakeCount,
      ...(earliestWakeInWindow !== undefined ? { earliestWakeInWindow } : {}),
      now: ts,
    })

    if (decision.kind === 'suppress_loop') {
      const hopError = conductableError('FORBIDDEN', decision.reason, {
        reason: 'hop-limit-exceeded',
        participantId: claimed.delivery.recipientId,
        scopeId: claimed.message.scopeId,
        hopCount: claimed.message.hopCount,
        maxHops: policy.maxHops,
      })
      this.repository.failOrDeadLetter(claimed.delivery.id, claimed.outboxId, false, JSON.stringify(hopError), claimed.delivery.attempts, this.maxAttempts, this.retryDelayMs, ts)
      this.onMessageSettled?.(claimed.message.id)
      this.notifyWakeupError(claimed.delivery.id, hopError)
      return { kind: 'dead_letter', deliveryId: claimed.delivery.id, errorCode: decision.reason, error: hopError }
    }
    if (decision.kind === 'batch') {
      this.repository.deferOutbox(claimed.delivery.id, claimed.outboxId, decision.deferUntil, ts)
      return { kind: 'deferred', deliveryId: claimed.delivery.id, reason: decision.reason }
    }

    const suppressedWake: SuppressedWakeContext | undefined =
      decision.kind === 'queue_inbox' && decision.reason === 'wakeup-budget-exhausted'
        ? {
            budget: policy.perParticipantBudget,
            recentWakeCount,
            budgetWindowMs: policy.budgetWindowMs,
            ...(decision.retryAfterMs !== undefined ? { retryAfterMs: decision.retryAfterMs } : {}),
          }
        : undefined

    const batchPeers =
      claimed.message.delivery === 'batch'
        ? this.repository.claimDueBatchForRecipient(claimed.delivery.recipientId, claimed.outboxId, policy.maxHops, ts, this.leaseMs)
        : []
    return this.dispatchClaimed(claimed, batchPeers, decision.kind === 'wake', ts, suppressedWake)
  }

  private notifyWakeupError(deliveryId: DeliveryId, error: ConductableErrorV1): void {
    if (!this.onWakeupError) return
    try {
      void Promise.resolve(this.onWakeupError(deliveryId, error)).catch(() => {})
    } catch {
      // Isolate synchronous and asynchronous observer failures so delivery, settlement, and ProcessOutcome are unaffected.
    }
  }

  private async resolveOrderedCandidates(
    message: MessageRecordV1,
  ): Promise<{ readonly fromPolicy: boolean; readonly candidates: readonly EndpointCandidateV1[] }> {
    const policyCandidates = this.resolveCandidates ? await this.resolveCandidates(message) : undefined
    if (policyCandidates !== undefined) return { fromPolicy: true, candidates: policyCandidates }
    if (this.resolveDefaultCandidates) {
      return { fromPolicy: false, candidates: await this.resolveDefaultCandidates(message.to) }
    }
    const single = await this.resolveAddress(message.to)
    return { fromPolicy: false, candidates: single ? [{ endpointRef: encodeEndpointKey(single), address: single }] : [] }
  }

  private filterAuthorizedItems(items: readonly ClaimedOutboxItem[], ts: number): ClaimedOutboxItem[] {
    if (!this.revalidateSender || items.length === 0) return [...items]
    let allowed: unknown
    try {
      allowed = this.revalidateSender(items.map(item => item.message))
    } catch {
      allowed = undefined
    }
    if (allowed !== null && (typeof allowed === 'object' || typeof allowed === 'function') && typeof (allowed as { then?: unknown }).then === 'function') {
      // Absorb asynchronous rejections from untyped JS async callbacks so they cannot crash the host.
      void Promise.resolve(allowed).catch(() => {})
    }
    const allowedSet = allowed instanceof Set ? allowed : undefined
    const survivors: ClaimedOutboxItem[] = []
    for (const item of items) {
      if (allowedSet?.has(item.message.id) === true) {
        survivors.push(item)
      } else {
        this.repository.failOrDeadLetter(item.delivery.id, item.outboxId, false, 'sender-authority-revoked', item.delivery.attempts, this.maxAttempts, this.retryDelayMs, ts)
        this.onMessageSettled?.(item.message.id)
      }
    }
    return survivors
  }

  private async filterAuthorizedItemsAsync(
    items: readonly ClaimedOutboxItem[],
    ts: number,
    settleDeferAsDeadLetter = false,
  ): Promise<{
    readonly survivors: ClaimedOutboxItem[]
    readonly deferredCount: number
    readonly primaryErrorCode: string
  }> {
    if (!this.revalidateSenderAsync || items.length === 0) {
      return { survivors: [...items], deferredCount: 0, primaryErrorCode: 'sender-authority-revoked' }
    }
    let decisions: ReadonlyMap<MessageId, SenderRevalidationDecision> | undefined
    try {
      decisions = await this.revalidateSenderAsync(items.map(item => item.message))
    } catch {
      decisions = undefined
    }
    const survivors: ClaimedOutboxItem[] = []
    let deferredCount = 0
    let primaryErrorCode = 'sender-authority-revoked'
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (!item) continue
      const decision = decisions?.get(item.message.id) ?? 'revoke'
      if (decision === 'allow') {
        survivors.push(item)
      } else if (decision === 'defer' && !settleDeferAsDeadLetter) {
        deferredCount += 1
        if (i === 0) primaryErrorCode = 'sender-revalidation-unavailable'
        this.repository.deferOutbox(
          item.delivery.id,
          item.outboxId,
          ts + this.retryDelayMs,
          ts,
          'sender-revalidation-unavailable',
        )
      } else {
        const errorCode =
          decision === 'defer' ? 'sender-revalidation-unavailable' : 'sender-authority-revoked'
        if (i === 0) primaryErrorCode = errorCode
        this.repository.failOrDeadLetter(
          item.delivery.id,
          item.outboxId,
          false,
          errorCode,
          item.delivery.attempts,
          this.maxAttempts,
          this.retryDelayMs,
          ts,
        )
        this.onMessageSettled?.(item.message.id)
      }
    }
    return { survivors, deferredCount, primaryErrorCode }
  }

  private async dispatchClaimed(
    primary: ClaimedOutboxItem,
    peers: readonly ClaimedOutboxItem[],
    shouldWake: boolean,
    ts: number,
    suppressedWake?: SuppressedWakeContext,
  ): Promise<ProcessOutcome> {
    const resolved = await this.resolveOrderedCandidates(primary.message)
    const { fromPolicy, candidates } = resolved
    const primaryRouteKey = routeKeyOf(candidates)

    // Resolve routes per batch peer and coalesce only peers with an identical ordered route.
    // When only asynchronous per-member sender revalidation is configured (no synchronous batch
    // snapshot), also require an identical `(from, fromBindingEpoch, scopeId)` authority tuple so
    // distinct-authority peers dispatch independently with zero cross-member revocation window.
    const compatiblePeers: ClaimedOutboxItem[] = []
    const requireSameAuthority = this.revalidateSenderAsync !== undefined && this.revalidateSender === undefined
    const primaryAuthKey = requireSameAuthority
      ? (this.getSenderAuthorityKey?.(primary.message)
          ?? `${primary.message.from}\0${primary.message.fromBindingEpoch}\0${primary.message.scopeId}`)
      : undefined
    for (const peer of peers) {
      const peerAuthKey = requireSameAuthority
        ? (this.getSenderAuthorityKey?.(peer.message)
            ?? `${peer.message.from}\0${peer.message.fromBindingEpoch}\0${peer.message.scopeId}`)
        : undefined
      if (requireSameAuthority && peerAuthKey !== primaryAuthKey) {
        this.repository.deferOutbox(peer.delivery.id, peer.outboxId, ts, ts)
        continue
      }
      const peerResolved = await this.resolveOrderedCandidates(peer.message)
      if (peerResolved.candidates.length > 0 && routeKeyOf(peerResolved.candidates) === primaryRouteKey) {
        compatiblePeers.push(peer)
      } else {
        this.repository.deferOutbox(peer.delivery.id, peer.outboxId, ts, ts)
      }
    }

    // If we awaited batch peer route resolution, refresh the primary route before external I/O so a
    // binding revoked while awaiting peers cannot still receive the initial attempt (ADR-0013).
    if (peers.length > 0) {
      const refreshedPrimary = await this.resolveOrderedCandidates(primary.message)
      if (
        refreshedPrimary.fromPolicy !== fromPolicy ||
        routeKeyOf(refreshedPrimary.candidates) !== primaryRouteKey
      ) {
        this.repository.deferOutbox(primary.delivery.id, primary.outboxId, ts, ts)
        for (const peer of compatiblePeers) {
          this.repository.deferOutbox(peer.delivery.id, peer.outboxId, ts, ts)
        }
        return { kind: 'deferred', deliveryId: primary.delivery.id, reason: 'route-changed' }
      }
    }

    if (candidates.length === 0) {
      // Explicit empty policy selection (`fromPolicy`) ALWAYS defers, even for `inbox` delivery (ADR-0013 §1).
      // Absent policy with no default address defers non-inbox deliveries (M6) and completes `inbox` locally.
      if (fromPolicy || primary.message.delivery !== 'inbox') {
        const deferUntil = ts + this.retryDelayMs
        this.repository.deferOutbox(primary.delivery.id, primary.outboxId, deferUntil, ts, 'endpoint-provider-missing')
        for (const peer of compatiblePeers) this.repository.deferOutbox(peer.delivery.id, peer.outboxId, deferUntil, ts, 'endpoint-provider-missing')
        return { kind: 'deferred', deliveryId: primary.delivery.id, reason: 'endpoint-provider-missing' }
      }
      const primaryErr = suppressedWake ? buildSuppressedWakeError(primary, suppressedWake) : undefined
      if (!this.repository.markDeliveredIfClaimed(primary.delivery.id, primary.outboxId, primary.claimedUntil, `inbox:${primary.delivery.recipientId}`, undefined, ts, primaryErr ? JSON.stringify(primaryErr) : undefined)) {
        return { kind: 'idle' }
      }
      this.onMessageSettled?.(primary.message.id)
      if (primaryErr) this.notifyWakeupError(primary.delivery.id, primaryErr)
      for (const peer of compatiblePeers) {
        const peerErr = suppressedWake ? buildSuppressedWakeError(peer, suppressedWake) : undefined
        if (this.repository.markDeliveredIfClaimed(peer.delivery.id, peer.outboxId, peer.claimedUntil, `inbox:${peer.delivery.recipientId}`, undefined, ts, peerErr ? JSON.stringify(peerErr) : undefined)) {
          this.onMessageSettled?.(peer.message.id)
          if (peerErr) this.notifyWakeupError(peer.delivery.id, peerErr)
        }
      }
      return {
        kind: 'delivered',
        deliveryId: primary.delivery.id,
        wake: false,
        ...(primaryErr !== undefined ? { error: primaryErr } : {}),
      }
    }

    // ADR-0012 §1: revalidate sender authority AFTER routing and BEFORE selecting the live transport.
    const revalTs = this.now()
    const syncAuthorized = this.filterAuthorizedItems([primary, ...compatiblePeers], revalTs)
    if (syncAuthorized.length === 0) {
      return { kind: 'dead_letter', deliveryId: primary.delivery.id, errorCode: 'sender-authority-revoked' }
    }
    const asyncResult = await this.filterAuthorizedItemsAsync(syncAuthorized, revalTs)
    const authorizedBatch = asyncResult.survivors
    if (authorizedBatch.length === 0) {
      return asyncResult.deferredCount > 0
        ? { kind: 'deferred', deliveryId: primary.delivery.id, reason: 'sender-revalidation-unavailable' }
        : { kind: 'dead_letter', deliveryId: primary.delivery.id, errorCode: 'sender-authority-revoked' }
    }
    const primaryItem = authorizedBatch[0]
    if (!primaryItem) return { kind: 'idle' }
    const eligiblePeers = authorizedBatch.slice(1)

    // Select the first currently-live transport AFTER revalidation so beginExternalAttempt records the exact endpoint used.
    const firstIndex = candidates.findIndex(c => this.getTransport(c.address.providerId) !== undefined)
    const firstCandidate = firstIndex >= 0 ? candidates[firstIndex] : undefined
    const firstTransport = firstCandidate ? this.getTransport(firstCandidate.address.providerId) : undefined
    if (!firstCandidate || !firstTransport) {
      const deferUntil = revalTs + this.retryDelayMs
      for (const item of authorizedBatch) {
        this.repository.deferOutbox(item.delivery.id, item.outboxId, deferUntil, revalTs, 'endpoint-provider-missing')
      }
      return { kind: 'deferred', deliveryId: primaryItem.delivery.id, reason: 'endpoint-provider-missing' }
    }

    const initialEpKey = encodeEndpointKey(firstCandidate.address)
    if (this.repository.hasSentToEndpoint(primaryItem.delivery.id, initialEpKey)) {
      const primaryErr = suppressedWake ? buildSuppressedWakeError(primaryItem, suppressedWake) : undefined
      if (!this.repository.markDeliveredIfClaimed(primaryItem.delivery.id, primaryItem.outboxId, primaryItem.claimedUntil, initialEpKey, undefined, ts, primaryErr ? JSON.stringify(primaryErr) : undefined)) {
        return { kind: 'idle' }
      }
      if (primaryErr) this.notifyWakeupError(primaryItem.delivery.id, primaryErr)
      for (const peer of eligiblePeers) {
        const peerErr = suppressedWake ? buildSuppressedWakeError(peer, suppressedWake) : undefined
        if (this.repository.markDeliveredIfClaimed(peer.delivery.id, peer.outboxId, peer.claimedUntil, initialEpKey, undefined, ts, peerErr ? JSON.stringify(peerErr) : undefined)) {
          if (peerErr) this.notifyWakeupError(peer.delivery.id, peerErr)
        }
      }
      return {
        kind: 'delivered',
        deliveryId: primaryItem.delivery.id,
        wake: false,
        ...(primaryErr !== undefined ? { error: primaryErr } : {}),
      }
    }

    // Persist every member's IN_DOUBT state + wake batch metadata + per-member suppression error BEFORE external I/O,
    // so every member is independently reconcilable and a confirmed wake counts once per batch.
    const wakeBatchId = shouldWake ? `wkb_${randomUUID()}` : undefined
    const primarySuppressedJson = suppressedWake ? JSON.stringify(buildSuppressedWakeError(primaryItem, suppressedWake)) : undefined
    if (!this.repository.beginExternalAttempt(primaryItem.delivery.id, primaryItem.outboxId, primaryItem.claimedUntil, initialEpKey, ts, undefined, shouldWake, wakeBatchId, primarySuppressedJson)) {
      return { kind: 'idle' }
    }
    const activePeers = eligiblePeers.filter(p => {
      const peerSuppressedJson = suppressedWake ? JSON.stringify(buildSuppressedWakeError(p, suppressedWake)) : undefined
      return this.repository.beginExternalAttempt(p.delivery.id, p.outboxId, p.claimedUntil, initialEpKey, ts, undefined, shouldWake, wakeBatchId, peerSuppressedJson)
    })
    let activeItems: ClaimedOutboxItem[] = [primaryItem, ...activePeers]

    let chosenTransport = firstTransport
    let chosenEpKey = initialEpKey
    let memberReceipts: readonly MemberReceiptV1[] = []
    let attemptsMade = 0
    for (let i = firstIndex; i < candidates.length; i += 1) {
      const candidate = candidates[i]
      if (!candidate) continue
      let transport: EndpointTransportV1 | undefined
      if (attemptsMade === 0) {
        transport = firstTransport
      } else {
        // Refresh active candidates after the primary returns so a backup revoked mid-flight is never called (ADR-0013).
        let stillActive = false
        try {
          const refreshed = await this.resolveOrderedCandidates(primaryItem.message)
          const candKey = encodeEndpointKey(candidate.address)
          stillActive = refreshed.candidates.some(
            c => c.endpointRef === candidate.endpointRef && encodeEndpointKey(c.address) === candKey,
          )
        } catch {
          stillActive = false
        }
        if (!stillActive) continue

        const failoverTs = this.now()
        // Revalidate sender authority (sync + async) BEFORE reading current backup transport registration.
        // Because the primary already returned a confirmed non-retryable failure (and outbox.status is
        // currently 'in_doubt'), pass settleDeferAsDeadLetter=true so unavailable backup revalidation
        // settles cleanly to 'dead_letter' instead of stranding the row in 'in_doubt' or resending primary.
        activeItems = this.filterAuthorizedItems(activeItems, failoverTs)
        if (activeItems.length === 0) {
          return { kind: 'dead_letter', deliveryId: primaryItem.delivery.id, errorCode: 'sender-authority-revoked' }
        }
        const asyncFailover = await this.filterAuthorizedItemsAsync(activeItems, failoverTs, true)
        activeItems = asyncFailover.survivors
        if (activeItems.length === 0) {
          return { kind: 'dead_letter', deliveryId: primaryItem.delivery.id, errorCode: asyncFailover.primaryErrorCode }
        }
        transport = this.getTransport(candidate.address.providerId)
        if (!transport) continue
        chosenEpKey = encodeEndpointKey(candidate.address)
        for (const item of activeItems) {
          this.repository.updateInDoubtEndpoint(item.delivery.id, chosenEpKey, failoverTs)
        }
      }
      chosenTransport = transport
      attemptsMade += 1
      try {
        memberReceipts = await transport.deliver(candidate.address, {
          members: activeItems.map(item => ({ deliveryId: item.delivery.id, message: item.message })),
          wake: shouldWake,
        })
      } catch {
        return { kind: 'in_doubt', deliveryId: primaryItem.delivery.id, reason: 'transport-exception' }
      }
      // Fail over to the next currently-registered backup ONLY on unambiguous confirmed non-retryable failure for every member;
      // duplicate/conflicting receipts or IN_DOUBT never trigger failover (R03).
      const byId = indexMemberReceipts(memberReceipts)
      const allNonRetryableFailed = activeItems.every(item => {
        const r = byId.get(item.delivery.id)
        return r !== undefined && r.kind === 'failed' && !r.retryable
      })
      if (!allNonRetryableFailed) break
    }

    return this.settleMemberReceipts(activeItems, chosenTransport, chosenEpKey, shouldWake, wakeBatchId, memberReceipts, suppressedWake)
  }

  private settleMemberReceipts(
    items: readonly ClaimedOutboxItem[],
    transport: EndpointTransportV1,
    epKey: string,
    shouldWake: boolean,
    wakeBatchId: string | undefined,
    receipts: readonly MemberReceiptV1[],
    suppressedWake?: SuppressedWakeContext,
  ): ProcessOutcome {
    const primary = items[0]
    if (!primary) return { kind: 'idle' }
    const afterTs = this.now()
    const byId = indexMemberReceipts(receipts)
    const memberErrors = suppressedWake
      ? items.map(item => buildSuppressedWakeError(item, suppressedWake))
      : undefined

    const entries: BatchSettlementEntry[] = items.map((item, idx) => {
      const receipt = byId.get(item.delivery.id) ?? { kind: 'in_doubt', reason: 'missing-member-receipt' }
      const itemErr = memberErrors?.[idx]
      if (receipt.kind === 'delivered') {
        return {
          kind: 'delivered',
          deliveryId: item.delivery.id,
          outboxId: item.outboxId,
          endpointRef: epKey,
          ...(receipt.externalReceiptId !== undefined ? { externalReceiptId: receipt.externalReceiptId } : {}),
          ...(itemErr !== undefined ? { lastErrorJson: JSON.stringify(itemErr) } : {}),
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
          ...(itemErr !== undefined ? { suppressedErrorJson: JSON.stringify(itemErr) } : {}),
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

    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]
      const item = items[i]
      if (!e || !item) continue
      if (e.kind === 'delivered') {
        this.onMessageSettled?.(item.message.id)
        const itemErr = memberErrors?.[i]
        if (itemErr) this.notifyWakeupError(item.delivery.id, itemErr)
      } else if (e.kind === 'failed' && (!e.retryable || e.attempts >= e.maxAttempts)) {
        this.onMessageSettled?.(item.message.id)
      }
    }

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
      const primaryErr = memberErrors?.[0]
      return {
        kind: 'delivered',
        deliveryId: primary.delivery.id,
        wake: shouldWake,
        ...(primaryErr !== undefined ? { error: primaryErr } : {}),
      }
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
          if (outcome.kind === 'delivered') {
            this.onMessageSettled?.(delivery.messageId)
            const restored = this.repository.deliveryStatus(delivery.id)?.lastError
            if (restored) this.notifyWakeupError(delivery.id, restored)
          } else if (outcome.kind === 'failed' && (!outcome.retryable || delivery.attempts >= this.maxAttempts)) {
            this.onMessageSettled?.(delivery.messageId)
          }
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
