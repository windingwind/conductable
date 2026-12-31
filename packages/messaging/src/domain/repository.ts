/**
 * SQLite-backed repository for `@conductable/messaging` (ADR-0005).
 *
 * Commits message + delivery + outbox + idempotency key in one SQLite transaction,
 * enforces explicit-ack-only `processed` transitions, and provides lease-based
 * outbox claiming and IN_DOUBT tracking.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AckMessageReceiptV1,
  AckMessageRequestV1,
  AuthenticatedSenderV1,
  ContentPartV1,
  DeliveryId,
  DeliveryReceiptV1,
  DeliveryRecordV1,
  DeliveryState,
  InboxItemV1,
  InboxQueryV1,
  MessageId,
  MessageV1,
  ReplyMessageRequestV1,
  SendMessageReceiptV1,
  SendMessageRequestV1,
} from '@conductable/api-v1/messaging'
import { withTransaction } from '../infra/sqlite.js'
import { MessagingError } from './errors.js'

/** Claimed outbox work item handed to the delivery worker. */
export interface ClaimedOutboxItem {
  readonly outboxId: string
  readonly claimedUntil: number
  readonly delivery: DeliveryRecordV1
  readonly message: MessageV1
}

interface MessageRow {
  id: string; from_id: string; from_binding_epoch: number; to_id: string; scope_id: string
  task_id: string | null; reply_to: string | null; correlation_id: string; causation_id: string | null
  kind: MessageV1['kind']; content_json: string; delivery_mode: MessageV1['delivery']
  priority: number; hop_count: number; created_at: number
}

interface DeliveryRow {
  id: string; message_id: string; recipient_id: string; endpoint_ref: string | null
  state: DeliveryState; attempts: number; next_attempt_at: number | null; claimed_until: number | null
  external_receipt_id: string | null; last_error_code: string | null; created_at: number; updated_at: number
}

function rowToMessage(r: MessageRow): MessageV1 {
  return {
    id: r.id,
    from: r.from_id,
    fromBindingEpoch: r.from_binding_epoch,
    to: r.to_id,
    scopeId: r.scope_id,
    ...(r.task_id !== null ? { taskId: r.task_id } : {}),
    ...(r.reply_to !== null ? { replyTo: r.reply_to } : {}),
    correlationId: r.correlation_id,
    ...(r.causation_id !== null ? { causationId: r.causation_id } : {}),
    kind: r.kind,
    content: JSON.parse(r.content_json) as ContentPartV1[],
    delivery: r.delivery_mode,
    priority: r.priority,
    hopCount: r.hop_count,
    createdAt: r.created_at,
  }
}

function rowToDelivery(r: DeliveryRow): DeliveryRecordV1 {
  return {
    id: r.id,
    messageId: r.message_id,
    recipientId: r.recipient_id,
    ...(r.endpoint_ref !== null ? { endpointRef: r.endpoint_ref } : {}),
    state: r.state,
    attempts: r.attempts,
    ...(r.next_attempt_at !== null ? { nextAttemptAt: r.next_attempt_at } : {}),
    ...(r.claimed_until !== null ? { claimedUntil: r.claimed_until } : {}),
    ...(r.external_receipt_id !== null ? { externalReceiptId: r.external_receipt_id } : {}),
    ...(r.last_error_code !== null ? { lastErrorCode: r.last_error_code } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

const VALID_MESSAGE_KINDS = new Set(['direct', 'reply', 'report', 'request', 'system'])
const VALID_DELIVERY_MODES = new Set(['inbox', 'wake', 'batch'])

function serializeValidatedContent(content: readonly ContentPartV1[]): string {
  if (!Array.isArray(content) || content.length === 0) {
    throw new MessagingError('INVALID', 'content must be a non-empty array')
  }
  for (const part of content) {
    if (!part || typeof part !== 'object') throw new MessagingError('INVALID', 'content part must be an object')
    if (part.kind === 'text') {
      if (typeof part.text !== 'string') throw new MessagingError('INVALID', 'text content part requires string text')
    } else if (part.kind === 'json') {
      if (!part.value || typeof part.value !== 'object' || Array.isArray(part.value)) {
        throw new MessagingError('INVALID', 'json content part requires an object value')
      }
    } else {
      throw new MessagingError('INVALID', `unknown content part kind: ${String((part as { kind?: unknown }).kind)}`)
    }
  }
  try {
    return JSON.stringify(content)
  } catch {
    throw new MessagingError('INVALID', 'content must be JSON-serializable')
  }
}

/** Per-member settlement descriptor committed atomically inside `settleBatch`. */
export type BatchSettlementEntry =
  | { readonly kind: 'delivered'; readonly deliveryId: DeliveryId; readonly outboxId: string; readonly endpointRef: string; readonly externalReceiptId?: string }
  | { readonly kind: 'in_doubt'; readonly deliveryId: DeliveryId; readonly outboxId: string; readonly endpointRef: string; readonly reason: string; readonly detachFromBatchParent?: boolean }
  | { readonly kind: 'failed'; readonly deliveryId: DeliveryId; readonly outboxId: string; readonly retryable: boolean; readonly errorCode: string; readonly attempts: number; readonly maxAttempts: number; readonly retryDelayMs: number }

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) sorted[key] = canonicalizeJson(entry)
    }
    return sorted
  }
  return value
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalizeJson(payload))).digest('hex')
}

/** SQLite repository owning durable messages, deliveries, outbox, and wakeup telemetry. */
export class MessagingRepository {
  private readonly db: DatabaseSync
  private readonly now: () => number

  constructor(db: DatabaseSync, clock: () => number = () => Date.now()) {
    this.db = db
    this.now = clock
  }

  /** Atomically persist message + delivery (`accepted`) + outbox with transactional `requestId` dedupe. */
  send(sender: AuthenticatedSenderV1, req: SendMessageRequestV1, hookBeforeCommit?: () => void): SendMessageReceiptV1 {
    if ('from' in req) {
      throw new MessagingError('FORBIDDEN', 'payload must not supply sender identity; sender is host-bound')
    }
    if ('hopCount' in req) {
      throw new MessagingError('INVALID', 'payload must not supply hopCount; hopCount is derived by host from causation chain')
    }
    if (!req.requestId.trim() || !req.to.trim() || !req.scopeId.trim()) {
      throw new MessagingError('INVALID', 'requestId, to, and scopeId are required')
    }
    if (!VALID_MESSAGE_KINDS.has(req.kind)) throw new MessagingError('INVALID', `unknown message kind: ${String(req.kind)}`)
    if (!VALID_DELIVERY_MODES.has(req.delivery)) throw new MessagingError('INVALID', `unknown delivery mode: ${String(req.delivery)}`)
    const contentJson = serializeValidatedContent(req.content)
    const triggerMsg = this.resolveTriggeringMessage(sender)
    const parent = req.causationId ? this.getMessage(req.causationId) : undefined
    const effectiveCausationId = parent ? req.causationId : triggerMsg?.id
    const hopCount = Math.max(parent ? parent.hopCount + 1 : 0, triggerMsg ? triggerMsg.hopCount + 1 : 0)
    return this.insertMessageAndOutbox(sender, 'send', {
      requestId: req.requestId,
      to: req.to,
      scopeId: req.scopeId,
      ...(req.taskId !== undefined ? { taskId: req.taskId } : {}),
      correlationId: req.correlationId ?? `cor_${randomUUID()}`,
      requestedCorrelationId: req.correlationId ?? null,
      ...(effectiveCausationId !== undefined ? { causationId: effectiveCausationId } : {}),
      kind: req.kind,
      contentJson,
      canonicalContent: canonicalizeJson(req.content),
      delivery: req.delivery,
      priority: req.priority ?? 0,
      hopCount,
    }, hookBeforeCommit)
  }

  /** Reply to an existing message, inheriting scope/correlation and incrementing hop count. */
  reply(sender: AuthenticatedSenderV1, req: ReplyMessageRequestV1): SendMessageReceiptV1 {
    if ('from' in req) {
      throw new MessagingError('FORBIDDEN', 'payload must not supply sender identity; sender is host-bound')
    }
    if (!req.requestId.trim() || !req.replyTo.trim()) {
      throw new MessagingError('INVALID', 'requestId and replyTo are required')
    }
    if (req.delivery !== undefined && !VALID_DELIVERY_MODES.has(req.delivery)) {
      throw new MessagingError('INVALID', `unknown delivery mode: ${String(req.delivery)}`)
    }
    const contentJson = serializeValidatedContent(req.content)
    const triggerMsg = this.resolveTriggeringMessage(sender)
    const target = this.getMessage(req.replyTo)
    if (!target) throw new MessagingError('NOT_FOUND', `reply target message not found: ${req.replyTo}`)
    const hopCount = Math.max(target.hopCount + 1, triggerMsg ? triggerMsg.hopCount + 1 : 0)
    return this.insertMessageAndOutbox(sender, 'reply', {
      requestId: req.requestId,
      to: target.from,
      scopeId: target.scopeId,
      ...(target.taskId !== undefined ? { taskId: target.taskId } : {}),
      replyTo: target.id,
      correlationId: target.correlationId,
      requestedCorrelationId: null,
      causationId: target.id,
      kind: 'reply',
      contentJson,
      canonicalContent: canonicalizeJson(req.content),
      delivery: req.delivery ?? target.delivery,
      priority: req.priority ?? target.priority,
      hopCount,
    })
  }

  /** Explicitly acknowledge a `delivered` delivery, transitioning it to `processed`. */
  ack(sender: AuthenticatedSenderV1, req: AckMessageRequestV1): AckMessageReceiptV1 {
    if (!req.requestId.trim() || !req.deliveryId.trim()) {
      throw new MessagingError('INVALID', 'requestId and deliveryId are required')
    }
    const payloadHash = hashPayload({ deliveryId: req.deliveryId })

    return withTransaction(this.db, () => {
      const cached = this.checkIdempotency<AckMessageReceiptV1>(sender.participantId, 'ack', req.requestId, payloadHash)
      if (cached) return { ...cached, deduplicated: true }

      const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.deliveryId) as DeliveryRow | undefined
      if (!row) throw new MessagingError('NOT_FOUND', `delivery not found: ${req.deliveryId}`)
      if (row.recipient_id !== sender.participantId) {
        throw new MessagingError('FORBIDDEN', `caller ${sender.participantId} cannot ack delivery for ${row.recipient_id}`)
      }
      if (row.state !== 'delivered') {
        throw new MessagingError('CONFLICT', `cannot ack delivery in state ${row.state}; must be delivered`, { state: row.state })
      }
      const ts = this.now()
      this.db.prepare("UPDATE deliveries SET state = 'processed', updated_at = ? WHERE id = ?").run(ts, req.deliveryId)
      const receipt: AckMessageReceiptV1 = { deliveryId: req.deliveryId, state: 'processed', deduplicated: false }
      this.saveIdempotency(sender.participantId, 'ack', req.requestId, payloadHash, receipt, ts)
      return receipt
    })
  }

  /** Query durable inbox items for a participant (authorization enforced by service facade). */
  inbox(query: Omit<InboxQueryV1, 'reader'>): InboxItemV1[] {
    const rows = this.db
      .prepare('SELECT * FROM deliveries WHERE recipient_id = ? ORDER BY created_at ASC, id ASC')
      .all(query.participantId) as unknown as DeliveryRow[]
    const items: InboxItemV1[] = []
    for (const dRow of rows) {
      if (query.states && !query.states.includes(dRow.state)) continue
      const msg = this.getMessage(dRow.message_id)
      if (!msg) continue
      if (query.scopeId && msg.scopeId !== query.scopeId) continue
      items.push({ message: msg, delivery: rowToDelivery(dRow) })
    }
    return query.limit !== undefined ? items.slice(0, query.limit) : items
  }

  /** Lookup a single delivery record by ID. */
  deliveryStatus(deliveryId: DeliveryId): DeliveryRecordV1 | undefined {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId) as DeliveryRow | undefined
    return row ? rowToDelivery(row) : undefined
  }

  /** Lookup a single message by ID. */
  getMessage(messageId: MessageId): MessageV1 | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow | undefined
    return row ? rowToMessage(row) : undefined
  }

  /** Claim the next highest-priority due outbox row under a time-bounded lease. */
  claimNextOutbox(nowTs: number, leaseMs: number): ClaimedOutboxItem | undefined {
    return withTransaction(this.db, () => {
      const row = this.db
        .prepare(
          "SELECT id, delivery_id FROM outbox WHERE status = 'pending' AND next_attempt_at <= ? AND (claimed_until IS NULL OR claimed_until <= ?) ORDER BY priority DESC, next_attempt_at ASC, id ASC LIMIT 1",
        )
        .get(nowTs, nowTs) as { id: string; delivery_id: string } | undefined
      if (!row) return undefined
      const claimedUntil = nowTs + leaseMs
      this.db.prepare('UPDATE outbox SET claimed_until = ? WHERE id = ?').run(claimedUntil, row.id)
      this.db
        .prepare('UPDATE deliveries SET attempts = attempts + 1, claimed_until = ?, updated_at = ? WHERE id = ?')
        .run(claimedUntil, nowTs, row.delivery_id)
      const delivery = this.deliveryStatus(row.delivery_id)
      if (!delivery) return undefined
      const message = this.getMessage(delivery.messageId)
      if (!message) return undefined
      return { outboxId: row.id, claimedUntil, delivery, message }
    })
  }

  /** Check whether this delivery was already dispatched to a given endpoint key (dedupe). */
  hasSentToEndpoint(deliveryId: DeliveryId, endpointKey: string): boolean {
    const row = this.db
      .prepare('SELECT delivery_id FROM delivery_endpoints_sent WHERE delivery_id = ? AND endpoint_key = ?')
      .get(deliveryId, endpointKey)
    return row !== undefined
  }

  /** Record endpoint dispatch for per-delivery deduplication. */
  recordEndpointSent(deliveryId: DeliveryId, endpointKey: string, ts: number): void {
    this.db
      .prepare('INSERT OR IGNORE INTO delivery_endpoints_sent (delivery_id, endpoint_key, sent_at) VALUES (?, ?, ?)')
      .run(deliveryId, endpointKey, ts)
  }

  /**
   * Conditionally persist uncertain IN_DOUBT state and target endpoint BEFORE external I/O.
   * Returns `false` (without mutating state) if the outbox row is no longer `pending` with
   * the caller's exact `expectedClaimedUntil` lease, preventing stale-claim double sends.
   */
  beginExternalAttempt(
    deliveryId: DeliveryId,
    outboxId: string,
    expectedClaimedUntil: number,
    endpointRef: string,
    ts: number,
    batchParentId?: DeliveryId,
  ): boolean {
    return withTransaction(this.db, () => {
      const outboxRes = this.db
        .prepare("UPDATE outbox SET status = 'in_doubt', claimed_until = NULL WHERE id = ? AND status = 'pending' AND claimed_until = ?")
        .run(outboxId, expectedClaimedUntil)
      if (Number(outboxRes.changes) === 0) return false
      this.db
        .prepare(
          "UPDATE deliveries SET state = 'IN_DOUBT', endpoint_ref = ?, batch_parent_id = ?, last_error_code = 'DISPATCH_IN_FLIGHT', claimed_until = NULL, updated_at = ? WHERE id = ?",
        )
        .run(endpointRef, batchParentId ?? null, ts, deliveryId)
      return true
    })
  }

  /** Claim additional due `batch` outbox items below `maxHops` for the same recipient. */
  claimDueBatchForRecipient(
    recipientId: string,
    excludeOutboxId: string,
    maxHops: number,
    nowTs: number,
    leaseMs: number,
  ): ClaimedOutboxItem[] {
    return withTransaction(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT o.id AS outbox_id, o.delivery_id AS delivery_id
           FROM outbox o
           JOIN deliveries d ON d.id = o.delivery_id
           JOIN messages m ON m.id = d.message_id
           WHERE o.status = 'pending' AND o.id != ? AND d.recipient_id = ? AND m.delivery_mode = 'batch'
             AND m.hop_count < ?
             AND o.next_attempt_at <= ? AND (o.claimed_until IS NULL OR o.claimed_until <= ?)
           ORDER BY o.priority DESC, o.next_attempt_at ASC, o.id ASC`,
        )
        .all(excludeOutboxId, recipientId, maxHops, nowTs, nowTs) as Array<{ outbox_id: string; delivery_id: string }>
      const claimed: ClaimedOutboxItem[] = []
      const claimedUntil = nowTs + leaseMs
      for (const row of rows) {
        this.db.prepare('UPDATE outbox SET claimed_until = ? WHERE id = ?').run(claimedUntil, row.outbox_id)
        this.db.prepare('UPDATE deliveries SET attempts = attempts + 1, claimed_until = ?, updated_at = ? WHERE id = ?').run(claimedUntil, nowTs, row.delivery_id)
        const delivery = this.deliveryStatus(row.delivery_id)
        const message = delivery ? this.getMessage(delivery.messageId) : undefined
        if (delivery && message) claimed.push({ outboxId: row.outbox_id, claimedUntil, delivery, message })
      }
      return claimed
    })
  }

  /**
   * Conditionally mark a delivery `delivered` ONLY if the outbox row is still `pending`
   * with the caller's exact `expectedClaimedUntil` lease (prevents stale inbox/dedupe
   * settlements from overwriting a newer worker's `IN_DOUBT` or `delivered` row).
   */
  markDeliveredIfClaimed(
    deliveryId: DeliveryId,
    outboxId: string,
    expectedClaimedUntil: number,
    endpointRef: string,
    externalReceiptId: string | undefined,
    ts: number,
  ): boolean {
    return withTransaction(this.db, () => {
      const outboxRes = this.db
        .prepare("UPDATE outbox SET status = 'done', claimed_until = NULL WHERE id = ? AND status = 'pending' AND claimed_until = ?")
        .run(outboxId, expectedClaimedUntil)
      if (Number(outboxRes.changes) === 0) return false
      this.db
        .prepare("UPDATE deliveries SET state = 'delivered', endpoint_ref = ?, external_receipt_id = ?, last_error_code = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?")
        .run(endpointRef, externalReceiptId ?? null, ts, deliveryId)
      return true
    })
  }

  /**
   * Atomically settle all members of a dispatched batch (including mixed/partial outcomes
   * and wake telemetry) in one SQLite transaction so a crash between members never leaves
   * an orphaned `IN_DOUBT` peer under a terminal primary.
   */
  settleBatch(
    entries: readonly BatchSettlementEntry[],
    wakeRecord: { readonly participantId: string; readonly ts: number } | undefined,
    ts: number,
    hookBetweenMembers?: () => void,
  ): void {
    withTransaction(this.db, () => {
      if (wakeRecord) {
        this.db
          .prepare('INSERT INTO wakeup_events (id, participant_id, woken_at) VALUES (?, ?, ?)')
          .run(`wk_${randomUUID()}`, wakeRecord.participantId, wakeRecord.ts)
      }
      for (let i = 0; i < entries.length; i++) {
        if (i > 0 && hookBetweenMembers) hookBetweenMembers()
        const entry = entries[i]
        if (!entry) continue
        if (entry.kind === 'delivered') {
          this.db
            .prepare('INSERT OR IGNORE INTO delivery_endpoints_sent (delivery_id, endpoint_key, sent_at) VALUES (?, ?, ?)')
            .run(entry.deliveryId, entry.endpointRef, ts)
          this.db
            .prepare("UPDATE deliveries SET state = 'delivered', endpoint_ref = ?, external_receipt_id = ?, last_error_code = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?")
            .run(entry.endpointRef, entry.externalReceiptId ?? null, ts, entry.deliveryId)
          this.db.prepare("UPDATE outbox SET status = 'done', claimed_until = NULL WHERE id = ?").run(entry.outboxId)
        } else if (entry.kind === 'in_doubt') {
          if (entry.detachFromBatchParent) {
            this.db
              .prepare("UPDATE deliveries SET state = 'IN_DOUBT', endpoint_ref = ?, batch_parent_id = NULL, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
              .run(entry.endpointRef, entry.reason, ts, entry.deliveryId)
          } else {
            this.db
              .prepare("UPDATE deliveries SET state = 'IN_DOUBT', endpoint_ref = ?, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
              .run(entry.endpointRef, entry.reason, ts, entry.deliveryId)
          }
          this.db.prepare("UPDATE outbox SET status = 'in_doubt', claimed_until = NULL WHERE id = ?").run(entry.outboxId)
        } else if (entry.retryable && entry.attempts < entry.maxAttempts) {
          const nextAt = ts + entry.retryDelayMs
          this.db
            .prepare("UPDATE deliveries SET state = 'accepted', batch_parent_id = NULL, last_error_code = ?, next_attempt_at = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
            .run(entry.errorCode, nextAt, ts, entry.deliveryId)
          this.db.prepare("UPDATE outbox SET status = 'pending', next_attempt_at = ?, claimed_until = NULL WHERE id = ?").run(nextAt, entry.outboxId)
        } else {
          this.db
            .prepare("UPDATE deliveries SET state = 'dead_letter', batch_parent_id = NULL, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
            .run(entry.errorCode, ts, entry.deliveryId)
          this.db.prepare("UPDATE outbox SET status = 'dead_letter', claimed_until = NULL WHERE id = ?").run(entry.outboxId)
        }
      }
    })
  }

  /** Mark delivery as `delivered` and retire its outbox entry. */
  markDelivered(deliveryId: DeliveryId, outboxId: string, endpointRef: string, externalReceiptId: string | undefined, ts: number): void {
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE deliveries SET state = 'delivered', endpoint_ref = ?, external_receipt_id = ?, last_error_code = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?")
        .run(endpointRef, externalReceiptId ?? null, ts, deliveryId)
      this.db.prepare("UPDATE outbox SET status = 'done', claimed_until = NULL WHERE id = ?").run(outboxId)
    })
  }

  /** Mark delivery as `IN_DOUBT` and park outbox so worker never blindly retries. */
  markInDoubt(deliveryId: DeliveryId, outboxId: string, endpointRef: string, reason: string, ts: number): void {
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE deliveries SET state = 'IN_DOUBT', endpoint_ref = ?, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
        .run(endpointRef, reason, ts, deliveryId)
      this.db.prepare("UPDATE outbox SET status = 'in_doubt', claimed_until = NULL WHERE id = ?").run(outboxId)
    })
  }

  /** Defer an outbox row for batching/cooldown without consuming retry budget. */
  deferOutbox(deliveryId: DeliveryId, outboxId: string, nextAttemptAt: number, ts: number): void {
    withTransaction(this.db, () => {
      this.db
        .prepare('UPDATE deliveries SET attempts = MAX(0, attempts - 1), next_attempt_at = ?, claimed_until = NULL, updated_at = ? WHERE id = ?')
        .run(nextAttemptAt, ts, deliveryId)
      this.db.prepare('UPDATE outbox SET next_attempt_at = ?, claimed_until = NULL WHERE id = ?').run(nextAttemptAt, outboxId)
    })
  }

  /** Schedule retry with backoff ONLY on confirmed retryable failure, or move to `dead_letter`. */
  failOrDeadLetter(
    deliveryId: DeliveryId,
    outboxId: string,
    retryable: boolean,
    errorCode: string,
    attempts: number,
    maxAttempts: number,
    retryDelayMs: number,
    ts: number,
  ): void {
    withTransaction(this.db, () => {
      if (retryable && attempts < maxAttempts) {
        const nextAt = ts + retryDelayMs
        this.db
          .prepare("UPDATE deliveries SET state = 'accepted', last_error_code = ?, next_attempt_at = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
          .run(errorCode, nextAt, ts, deliveryId)
        this.db.prepare("UPDATE outbox SET status = 'pending', next_attempt_at = ?, claimed_until = NULL WHERE id = ?").run(nextAt, outboxId)
      } else {
        this.db
          .prepare("UPDATE deliveries SET state = 'dead_letter', last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
          .run(errorCode, ts, deliveryId)
        this.db.prepare("UPDATE outbox SET status = 'dead_letter', claimed_until = NULL WHERE id = ?").run(outboxId)
      }
    })
  }

  /** List top-level deliveries currently in `IN_DOUBT` state for reconciliation (batch peers settle with primary). */
  listInDoubt(): DeliveryRecordV1[] {
    const rows = this.db
      .prepare("SELECT * FROM deliveries WHERE state = 'IN_DOUBT' AND batch_parent_id IS NULL ORDER BY updated_at ASC")
      .all() as unknown as DeliveryRow[]
    return rows.map(rowToDelivery)
  }

  /** Resolve an `IN_DOUBT` delivery AND all of its batch peers atomically after reconciliation evidence arrives. */
  resolveInDoubt(deliveryId: DeliveryId, nextState: 'delivered' | 'dead_letter', detail: string | undefined, ts: number): void {
    const outcome: DeliveryReceiptV1 =
      nextState === 'delivered'
        ? { kind: 'delivered', ...(detail !== undefined ? { externalReceiptId: detail } : {}) }
        : { kind: 'failed', retryable: false, errorCode: detail ?? 'reconcile-failed' }
    this.resolveInDoubtOutcome(deliveryId, outcome, ts)
  }

  /**
   * Apply a reconciliation `DeliveryReceiptV1` (including per-member `memberReceipts`)
   * transactionally across an `IN_DOUBT` primary and its linked batch peers.
   * Any peer whose outcome remains uncertain is detached (`batch_parent_id = NULL`) if
   * the primary becomes terminal, keeping it independently reconcilable by `listInDoubt()`.
   */
  resolveInDoubtOutcome(deliveryId: DeliveryId, outcome: DeliveryReceiptV1, ts: number): boolean {
    return withTransaction(this.db, () => {
      const groupRows = this.db
        .prepare("SELECT id FROM deliveries WHERE state = 'IN_DOUBT' AND (id = ? OR batch_parent_id = ?)")
        .all(deliveryId, deliveryId) as Array<{ id: string }>
      const memberReceipts = outcome.kind === 'delivered' ? outcome.memberReceipts : undefined
      const primaryOutcome = memberReceipts?.[deliveryId] ?? outcome
      const primaryIsTerminal =
        primaryOutcome.kind === 'delivered' || (primaryOutcome.kind === 'failed' && !primaryOutcome.retryable)

      let settledAny = false
      for (const row of groupRows) {
        const itemOutcome = memberReceipts?.[row.id] ?? outcome
        if (itemOutcome.kind === 'delivered') {
          this.db
            .prepare("UPDATE deliveries SET state = 'delivered', batch_parent_id = NULL, external_receipt_id = ?, last_error_code = NULL, updated_at = ? WHERE id = ?")
            .run(itemOutcome.externalReceiptId ?? null, ts, row.id)
          this.db.prepare("UPDATE outbox SET status = 'done' WHERE delivery_id = ?").run(row.id)
          settledAny = true
        } else if (itemOutcome.kind === 'failed' && !itemOutcome.retryable) {
          this.db
            .prepare("UPDATE deliveries SET state = 'dead_letter', batch_parent_id = NULL, last_error_code = ?, updated_at = ? WHERE id = ?")
            .run(itemOutcome.errorCode, ts, row.id)
          this.db.prepare("UPDATE outbox SET status = 'dead_letter' WHERE delivery_id = ?").run(row.id)
          settledAny = true
        } else if (primaryIsTerminal && row.id !== deliveryId) {
          const reason = itemOutcome.kind === 'in_doubt' ? itemOutcome.reason : itemOutcome.errorCode
          this.db
            .prepare("UPDATE deliveries SET batch_parent_id = NULL, last_error_code = ?, updated_at = ? WHERE id = ?")
            .run(reason, ts, row.id)
        }
      }
      return settledAny
    })
  }

  /** Count recent wakeups for `participantId` since `sinceTs`. */
  countRecentWakes(participantId: string, sinceTs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM wakeup_events WHERE participant_id = ? AND woken_at >= ?')
      .get(participantId, sinceTs) as { cnt: number }
    return row.cnt
  }

  /** Return timestamp of most recent wakeup for `participantId`, if any. */
  lastWakeTime(participantId: string): number | undefined {
    const row = this.db
      .prepare('SELECT woken_at FROM wakeup_events WHERE participant_id = ? ORDER BY woken_at DESC LIMIT 1')
      .get(participantId) as { woken_at: number } | undefined
    return row?.woken_at
  }

  /** Record a wakeup event for cooldown and budget enforcement. */
  recordWake(participantId: string, ts: number): void {
    this.db.prepare('INSERT INTO wakeup_events (id, participant_id, woken_at) VALUES (?, ?, ?)').run(`wk_${randomUUID()}`, participantId, ts)
  }

  private resolveTriggeringMessage(sender: AuthenticatedSenderV1): MessageV1 | undefined {
    if (sender.triggeringDeliveryId === undefined) return undefined
    const triggerDelivery = this.deliveryStatus(sender.triggeringDeliveryId)
    if (!triggerDelivery) {
      throw new MessagingError('NOT_FOUND', `triggering delivery not found: ${sender.triggeringDeliveryId}`)
    }
    const triggerMsg = this.getMessage(triggerDelivery.messageId)
    if (!triggerMsg) {
      throw new MessagingError('NOT_FOUND', `triggering message not found: ${triggerDelivery.messageId}`)
    }
    return triggerMsg
  }

  private insertMessageAndOutbox(
    sender: AuthenticatedSenderV1,
    operation: 'send' | 'reply',
    fields: {
      requestId: string; to: string; scopeId: string; taskId?: string; replyTo?: string
      correlationId: string; requestedCorrelationId: string | null; causationId?: string
      kind: MessageV1['kind']; contentJson: string; canonicalContent: unknown
      delivery: MessageV1['delivery']; priority: number; hopCount: number
    },
    hookBeforeCommit?: () => void,
  ): SendMessageReceiptV1 {
    const payloadHash = hashPayload({
      to: fields.to,
      scopeId: fields.scopeId,
      taskId: fields.taskId ?? null,
      replyTo: fields.replyTo ?? null,
      correlationId: fields.requestedCorrelationId,
      causationId: fields.causationId ?? null,
      kind: fields.kind,
      content: fields.canonicalContent,
      delivery: fields.delivery,
      priority: fields.priority,
    })

    return withTransaction(this.db, () => {
      const cached = this.checkIdempotency<SendMessageReceiptV1>(sender.participantId, operation, fields.requestId, payloadHash)
      if (cached) return { ...cached, deduplicated: true }

      const ts = this.now()
      const messageId = `msg_${randomUUID()}`
      const deliveryId = `del_${randomUUID()}`
      this.db
        .prepare(
          'INSERT INTO messages (id, from_id, from_binding_epoch, to_id, scope_id, task_id, reply_to, correlation_id, causation_id, kind, content_json, delivery_mode, priority, hop_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          messageId,
          sender.participantId,
          sender.epoch,
          fields.to,
          fields.scopeId,
          fields.taskId ?? null,
          fields.replyTo ?? null,
          fields.correlationId,
          fields.causationId ?? null,
          fields.kind,
          fields.contentJson,
          fields.delivery,
          fields.priority,
          fields.hopCount,
          ts,
        )
      this.db
        .prepare(
          "INSERT INTO deliveries (id, message_id, recipient_id, endpoint_ref, batch_parent_id, state, attempts, next_attempt_at, claimed_until, external_receipt_id, last_error_code, created_at, updated_at) VALUES (?, ?, ?, NULL, NULL, 'accepted', 0, ?, NULL, NULL, NULL, ?, ?)",
        )
        .run(deliveryId, messageId, fields.to, ts, ts, ts)
      this.db
        .prepare("INSERT INTO outbox (id, delivery_id, status, priority, next_attempt_at, claimed_until, created_at) VALUES (?, ?, 'pending', ?, ?, NULL, ?)")
        .run(`out_${randomUUID()}`, deliveryId, fields.priority, ts, ts)
      const receipt: SendMessageReceiptV1 = { messageId, deliveryId, state: 'accepted', deduplicated: false }
      this.saveIdempotency(sender.participantId, operation, fields.requestId, payloadHash, receipt, ts)
      if (hookBeforeCommit) hookBeforeCommit()
      return receipt
    })
  }

  private checkIdempotency<T>(callerId: string, operation: string, requestId: string, payloadHash: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_hash, receipt_json FROM idempotency_keys WHERE caller_id = ? AND operation = ? AND request_id = ?')
      .get(callerId, operation, requestId) as { payload_hash: string; receipt_json: string } | undefined
    if (!row) return undefined
    if (row.payload_hash !== payloadHash) {
      throw new MessagingError('CONFLICT', `requestId ${requestId} reused with different payload`, { requestId, operation })
    }
    return JSON.parse(row.receipt_json) as T
  }

  private saveIdempotency(
    callerId: string,
    operation: string,
    requestId: string,
    payloadHash: string,
    receipt: unknown,
    ts: number,
  ): void {
    this.db
      .prepare('INSERT INTO idempotency_keys (caller_id, operation, request_id, payload_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(callerId, operation, requestId, payloadHash, JSON.stringify(receipt), ts)
  }
}
