/**
 * SQLite-backed repository for `@conductable/messaging` (ADR-0005, ADR-0007).
 *
 * Commits message + delivery + outbox + namespace-keyed idempotency in one SQLite
 * transaction, derives hop/causation strictly from host turn context (`nextHop`),
 * records durable inbox events for cursor-resumable subscriptions, and provides
 * atomic per-member batch settlement and IN_DOUBT reconciliation.
 */
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  asCursor,
  canonicalJson,
  conductableError,
  isConductableErrorV1,
  toIsoTimestamp,
  type ConductableErrorV1,
  type IdentityNamespace,
  type JsonValue,
} from '@conductable/api-v1/common'
import {
  nextHop,
  type AckReceiptV1,
  type AckRequestV1,
  type ContentPartV1,
  type DeliveryId,
  type DeliveryReceiptV1,
  type DeliveryState,
  type DeliveryV1,
  type HopTriggerV1,
  type InboxEntryV1,
  type InboxEventV1,
  type InboxPageQueryV1,
  type MessageId,
  type MessageRecordV1,
  type ReplyRequestV1,
  type SendReceiptV1,
  type SendRequestV1,
} from '@conductable/api-v1/messaging'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { withTransaction } from '../infra/sqlite.js'
import { MessagingError } from './errors.js'

/** Claimed outbox work item handed to the delivery worker. */
export interface ClaimedOutboxItem {
  readonly outboxId: string
  readonly claimedUntil: number
  readonly delivery: DeliveryV1
  readonly message: MessageRecordV1
}

/** Per-member settlement descriptor committed atomically inside `settleBatch`. */
export type BatchSettlementEntry =
  | { readonly kind: 'delivered'; readonly deliveryId: DeliveryId; readonly outboxId: string; readonly endpointRef: string; readonly externalReceiptId?: string; readonly lastErrorJson?: string }
  | { readonly kind: 'in_doubt'; readonly deliveryId: DeliveryId; readonly outboxId: string; readonly endpointRef: string; readonly reason: string; readonly detachFromBatchParent?: boolean; readonly suppressedErrorJson?: string }
  | { readonly kind: 'failed'; readonly deliveryId: DeliveryId; readonly outboxId: string; readonly retryable: boolean; readonly errorCode: string; readonly attempts: number; readonly maxAttempts: number; readonly retryDelayMs: number }

/** Durable inbox event enriched with target participant and scope for live routing. */
export interface RecordedInboxEvent {
  readonly seq: number
  readonly participantId: ParticipantId
  readonly scopeId: ScopeId
  readonly event: InboxEventV1
}

interface MessageRow {
  id: string; from_id: string; from_binding_epoch: number; to_id: string; scope_id: string
  task_id: string | null; reply_to: string | null; correlation_id: string; causation_id: string | null
  kind: MessageRecordV1['kind']; content_json: string; delivery_mode: MessageRecordV1['delivery']
  priority: number; hop_count: number; created_at: number
}

interface DeliveryRow {
  id: string; message_id: string; recipient_id: string; endpoint_ref: string | null
  wake_requested: number; wake_batch_id: string | null
  state: DeliveryState; attempts: number; next_attempt_at: number | null; claimed_until: number | null
  external_receipt_id: string | null; last_error_code: string | null
  created_at: number; updated_at: number
}

interface InboxEventRow {
  seq: number; participant_id: string; scope_id: string; kind: 'delivered' | 'stateChanged'
  delivery_id: string; state: DeliveryState; occurred_at: number
}

function rowToMessage(r: MessageRow): MessageRecordV1 {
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
    createdAt: toIsoTimestamp(r.created_at),
  }
}

interface InDoubtErrorEnvelope {
  readonly __inDoubt: true
  readonly reason: string
  readonly suppressedError?: ConductableErrorV1
}

function isInDoubtErrorEnvelope(value: unknown): value is InDoubtErrorEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (rec['__inDoubt'] !== true || typeof rec['reason'] !== 'string') return false
  return rec['suppressedError'] === undefined || isConductableErrorV1(rec['suppressedError'])
}

function encodeInDoubtError(reason: string, suppressedErrorJson?: string): string {
  let suppressedError: ConductableErrorV1 | undefined
  if (suppressedErrorJson) {
    try {
      const parsed = JSON.parse(suppressedErrorJson) as unknown
      if (isConductableErrorV1(parsed)) suppressedError = parsed
    } catch {
      // Ignore malformed suppression JSON.
    }
  }
  if (suppressedError !== undefined) {
    return JSON.stringify({ __inDoubt: true, reason, suppressedError } satisfies InDoubtErrorEnvelope)
  }
  // Wrap JSON-object-shaped transport reasons in an outer envelope with no suppressedError
  // so an unsuppressed transport cannot spoof a persisted suppression envelope.
  if (reason.startsWith('{')) {
    return JSON.stringify({ __inDoubt: true, reason } satisfies InDoubtErrorEnvelope)
  }
  return reason
}

function extractInDoubtSuppressedErrorJson(raw: string | null): string | null {
  if (raw === null || !raw.startsWith('{')) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (isInDoubtErrorEnvelope(parsed) && parsed.suppressedError !== undefined) {
      return JSON.stringify(parsed.suppressedError)
    }
  } catch {
    // Ignore non-JSON rows.
  }
  return null
}

function parseLastError(raw: string | null): ConductableErrorV1 | undefined {
  if (raw === null) return undefined
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (isInDoubtErrorEnvelope(parsed)) return conductableError('UNAVAILABLE', parsed.reason)
      if (isConductableErrorV1(parsed)) return parsed
    } catch {
      // Fall back to plain string error code for legacy rows.
    }
  }
  return conductableError('UNAVAILABLE', raw)
}

function rowToDelivery(r: DeliveryRow): DeliveryV1 {
  const lastError = parseLastError(r.last_error_code)
  return {
    id: r.id,
    messageId: r.message_id,
    recipientId: r.recipient_id,
    ...(r.endpoint_ref !== null ? { endpointRef: r.endpoint_ref } : {}),
    state: r.state,
    attempts: r.attempts,
    ...(r.next_attempt_at !== null ? { nextAttemptAt: toIsoTimestamp(r.next_attempt_at) } : {}),
    ...(r.external_receipt_id !== null ? { externalReceiptId: r.external_receipt_id } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    createdAt: toIsoTimestamp(r.created_at),
    updatedAt: toIsoTimestamp(r.updated_at),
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

function stripUndefined(value: unknown): JsonValue {
  if (Array.isArray(value)) return value.map(stripUndefined)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) out[key] = stripUndefined(entry)
    }
    return out
  }
  return value as JsonValue
}

function hashPayload(payload: unknown): string {
  try {
    return `sha256:${createHash('sha256').update(canonicalJson(stripUndefined(payload))).digest('hex')}`
  } catch {
    throw new MessagingError('INVALID', 'request payload must be canonicalizable JSON')
  }
}

/** SQLite repository owning durable messages, deliveries, outbox, inbox events, and wakeup telemetry. */
export class MessagingRepository {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private readonly onInboxEvents?: (events: readonly RecordedInboxEvent[]) => void
  private readonly onBeforeOutboxInsert?: () => void

  constructor(
    db: DatabaseSync,
    clock: () => number = () => Date.now(),
    onInboxEvents?: (events: readonly RecordedInboxEvent[]) => void,
    onBeforeOutboxInsert?: () => void,
  ) {
    this.db = db
    this.now = clock
    if (onInboxEvents !== undefined) this.onInboxEvents = onInboxEvents
    if (onBeforeOutboxInsert !== undefined) this.onBeforeOutboxInsert = onBeforeOutboxInsert
  }

  /** Atomically persist message + delivery (`accepted`) + outbox with namespace-keyed `requestId` dedupe. */
  send(
    namespace: IdentityNamespace,
    senderId: ParticipantId,
    senderEpoch: number,
    trigger: HopTriggerV1 | undefined,
    req: SendRequestV1,
    hookBeforeCommit?: () => void,
  ): SendReceiptV1 {
    if ('from' in req) {
      throw new MessagingError('FORBIDDEN', 'payload must not supply sender identity; sender is host-bound')
    }
    if ('hopCount' in req || 'causationId' in req) {
      throw new MessagingError('INVALID', 'payload must not supply hopCount or causationId; both are host-derived')
    }
    if (!req.requestId.trim() || !req.to.trim() || !req.scopeId.trim()) {
      throw new MessagingError('INVALID', 'requestId, to, and scopeId are required')
    }
    if (!VALID_MESSAGE_KINDS.has(req.kind)) throw new MessagingError('INVALID', `unknown message kind: ${String(req.kind)}`)
    if (!VALID_DELIVERY_MODES.has(req.delivery)) throw new MessagingError('INVALID', `unknown delivery mode: ${String(req.delivery)}`)
    const contentJson = serializeValidatedContent(req.content)
    const hop = nextHop(trigger)
    return this.insertMessageAndOutbox(namespace, senderId, senderEpoch, 'send', {
      requestId: req.requestId,
      to: req.to,
      scopeId: req.scopeId,
      ...(req.taskId !== undefined ? { taskId: req.taskId } : {}),
      correlationId: req.correlationId ?? `cor_${randomUUID()}`,
      requestedCorrelationId: req.correlationId ?? null,
      ...(hop.causationId !== undefined ? { causationId: hop.causationId } : {}),
      kind: req.kind,
      contentJson,
      content: req.content,
      delivery: req.delivery,
      priority: req.priority ?? 0,
      hopCount: hop.hopCount,
    }, hookBeforeCommit)
  }

  /** Reply to an existing message, inheriting scope/correlation while deriving hop/causation strictly from host turn context. */
  reply(
    namespace: IdentityNamespace,
    senderId: ParticipantId,
    senderEpoch: number,
    trigger: HopTriggerV1 | undefined,
    req: ReplyRequestV1,
  ): SendReceiptV1 {
    if ('from' in req) {
      throw new MessagingError('FORBIDDEN', 'payload must not supply sender identity; sender is host-bound')
    }
    if ('hopCount' in req || 'causationId' in req) {
      throw new MessagingError('INVALID', 'payload must not supply hopCount or causationId; both are host-derived')
    }
    if (!req.requestId.trim() || !req.replyTo.trim()) {
      throw new MessagingError('INVALID', 'requestId and replyTo are required')
    }
    if (req.delivery !== undefined && !VALID_DELIVERY_MODES.has(req.delivery)) {
      throw new MessagingError('INVALID', `unknown delivery mode: ${String(req.delivery)}`)
    }
    const contentJson = serializeValidatedContent(req.content)
    const target = this.getMessage(req.replyTo)
    if (!target) throw new MessagingError('NOT_FOUND', `reply target message not found: ${req.replyTo}`)
    const hop = nextHop(trigger)
    return this.insertMessageAndOutbox(namespace, senderId, senderEpoch, 'reply', {
      requestId: req.requestId,
      to: target.from,
      scopeId: target.scopeId,
      ...(target.taskId !== undefined ? { taskId: target.taskId } : {}),
      replyTo: target.id,
      correlationId: target.correlationId,
      requestedCorrelationId: null,
      ...(hop.causationId !== undefined ? { causationId: hop.causationId } : {}),
      kind: 'reply',
      contentJson,
      content: req.content,
      delivery: req.delivery ?? target.delivery,
      priority: req.priority ?? target.priority,
      hopCount: hop.hopCount,
    })
  }

  /** Explicitly acknowledge a `delivered` delivery, transitioning it to `processed` and recording inbox events. */
  ack(namespace: IdentityNamespace, actorId: ParticipantId, req: AckRequestV1): AckReceiptV1 {
    if (!req.requestId.trim() || !req.deliveryId.trim()) {
      throw new MessagingError('INVALID', 'requestId and deliveryId are required')
    }
    const payloadHash = hashPayload({ deliveryId: req.deliveryId })
    const emitted: RecordedInboxEvent[] = []

    const receipt = withTransaction(this.db, () => {
      const cached = this.checkIdempotency<AckReceiptV1>(namespace, 'ack', req.requestId, payloadHash)
      if (cached) return { ...cached, replayed: true }

      const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(req.deliveryId) as DeliveryRow | undefined
      if (!row) throw new MessagingError('NOT_FOUND', `delivery not found: ${req.deliveryId}`)
      if (row.recipient_id !== actorId) {
        throw new MessagingError('FORBIDDEN', `caller ${actorId} cannot ack delivery for ${row.recipient_id}`)
      }
      if (row.state !== 'delivered') {
        throw new MessagingError('CONFLICT', `cannot ack delivery in state ${row.state}; must be delivered`, { state: row.state })
      }
      const ts = this.now()
      this.db.prepare("UPDATE deliveries SET state = 'processed', updated_at = ? WHERE id = ?").run(ts, req.deliveryId)
      const msg = this.getMessage(row.message_id)
      if (msg) {
        emitted.push(...this.recordStateEvents(row.id, msg, row.recipient_id, 'processed', ts))
      }
      const out: AckReceiptV1 = { requestId: req.requestId, deliveryId: req.deliveryId, state: 'processed', replayed: false }
      this.saveIdempotency(namespace, 'ack', req.requestId, payloadHash, out, ts)
      return out
    })
    if (emitted.length > 0) this.onInboxEvents?.(emitted)
    return receipt
  }

  /** Query durable inbox entries for a participant. */
  inbox(participantId: ParticipantId, query?: InboxPageQueryV1): InboxEntryV1[] {
    const rows = this.db
      .prepare('SELECT * FROM deliveries WHERE recipient_id = ? ORDER BY created_at ASC, id ASC')
      .all(participantId) as unknown as DeliveryRow[]
    const items: InboxEntryV1[] = []
    for (const dRow of rows) {
      if (query?.states && !query.states.includes(dRow.state)) continue
      const msg = this.getMessage(dRow.message_id)
      if (!msg) continue
      if (query?.scopeId && msg.scopeId !== query.scopeId) continue
      items.push({ message: msg, delivery: rowToDelivery(dRow) })
    }
    return items
  }

  /** Replay durable inbox events for `participantId` strictly after `afterSeq`. */
  listInboxEventsAfter(participantId: ParticipantId, afterSeq: number, scopeId?: ScopeId): RecordedInboxEvent[] {
    const rows = scopeId
      ? (this.db
          .prepare('SELECT * FROM inbox_events WHERE participant_id = ? AND scope_id = ? AND seq > ? ORDER BY seq ASC')
          .all(participantId, scopeId, afterSeq) as unknown as InboxEventRow[])
      : (this.db
          .prepare('SELECT * FROM inbox_events WHERE participant_id = ? AND seq > ? ORDER BY seq ASC')
          .all(participantId, afterSeq) as unknown as InboxEventRow[])
    const result: RecordedInboxEvent[] = []
    for (const row of rows) {
      const event = this.hydrateInboxEvent(row)
      if (event) result.push({ seq: row.seq, participantId: row.participant_id, scopeId: row.scope_id, event })
    }
    return result
  }

  /** Lookup a single delivery record by ID. */
  deliveryStatus(deliveryId: DeliveryId): DeliveryV1 | undefined {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(deliveryId) as DeliveryRow | undefined
    return row ? rowToDelivery(row) : undefined
  }

  /** Lookup a single message by ID. */
  getMessage(messageId: MessageId): MessageRecordV1 | undefined {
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

  /** Conditionally persist uncertain IN_DOUBT state, target endpoint, wake metadata, and optional suppressed-wake error BEFORE external I/O. */
  beginExternalAttempt(
    deliveryId: DeliveryId,
    outboxId: string,
    expectedClaimedUntil: number,
    endpointRef: string,
    ts: number,
    batchParentId?: DeliveryId,
    wakeRequested = false,
    wakeBatchId?: string,
    suppressedErrorJson?: string,
  ): boolean {
    return withTransaction(this.db, () => {
      const outboxRes = this.db
        .prepare("UPDATE outbox SET status = 'in_doubt', claimed_until = NULL WHERE id = ? AND status = 'pending' AND claimed_until = ?")
        .run(outboxId, expectedClaimedUntil)
      if (Number(outboxRes.changes) === 0) return false
      this.db
        .prepare(
          "UPDATE deliveries SET state = 'IN_DOUBT', endpoint_ref = ?, batch_parent_id = ?, wake_requested = ?, wake_batch_id = ?, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?",
        )
        .run(endpointRef, batchParentId ?? null, wakeRequested ? 1 : 0, wakeBatchId ?? null, encodeInDoubtError('DISPATCH_IN_FLIGHT', suppressedErrorJson), ts, deliveryId)
      return true
    })
  }

  /**
   * Claim additional pending `batch` outbox items below `maxHops` for the same recipient.
   * Includes peers waiting in their initial batch window (`last_error_code IS NULL AND attempts = 0`),
   * while honoring `next_attempt_at <= nowTs` for retry-backed-off failures and missing-endpoint deferrals.
   */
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
             AND (o.next_attempt_at <= ? OR (d.last_error_code IS NULL AND d.attempts = 0))
             AND (o.claimed_until IS NULL OR o.claimed_until <= ?)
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

  /** Conditionally mark a delivery `delivered` ONLY if the outbox row is still `pending` with the caller's exact lease. */
  markDeliveredIfClaimed(
    deliveryId: DeliveryId,
    outboxId: string,
    expectedClaimedUntil: number,
    endpointRef: string,
    externalReceiptId: string | undefined,
    ts: number,
    lastErrorJson?: string,
  ): boolean {
    const emitted: RecordedInboxEvent[] = []
    const ok = withTransaction(this.db, () => {
      const outboxRes = this.db
        .prepare("UPDATE outbox SET status = 'done', claimed_until = NULL WHERE id = ? AND status = 'pending' AND claimed_until = ?")
        .run(outboxId, expectedClaimedUntil)
      if (Number(outboxRes.changes) === 0) return false
      this.db
        .prepare("UPDATE deliveries SET state = 'delivered', endpoint_ref = ?, external_receipt_id = ?, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
        .run(endpointRef, externalReceiptId ?? null, lastErrorJson ?? null, ts, deliveryId)
      const delivery = this.deliveryStatus(deliveryId)
      const msg = delivery ? this.getMessage(delivery.messageId) : undefined
      if (delivery && msg) emitted.push(...this.recordDeliveredEvents(delivery, msg, ts))
      return true
    })
    if (ok && emitted.length > 0) this.onInboxEvents?.(emitted)
    return ok
  }

  /** Atomically settle all members of a dispatched batch in one SQLite transaction. */
  settleBatch(
    entries: readonly BatchSettlementEntry[],
    wakeRecord: { readonly participantId: string; readonly ts: number; readonly batchId?: string } | undefined,
    ts: number,
    hookBetweenMembers?: () => void,
  ): void {
    const emitted: RecordedInboxEvent[] = []
    withTransaction(this.db, () => {
      if (wakeRecord) {
        this.db
          .prepare('INSERT OR IGNORE INTO wakeup_events (id, participant_id, woken_at, batch_id) VALUES (?, ?, ?, ?)')
          .run(`wk_${randomUUID()}`, wakeRecord.participantId, wakeRecord.ts, wakeRecord.batchId ?? null)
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
            .prepare("UPDATE deliveries SET state = 'delivered', endpoint_ref = ?, external_receipt_id = ?, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
            .run(entry.endpointRef, entry.externalReceiptId ?? null, entry.lastErrorJson ?? null, ts, entry.deliveryId)
          this.db.prepare("UPDATE outbox SET status = 'done', claimed_until = NULL WHERE id = ?").run(entry.outboxId)
          const delivery = this.deliveryStatus(entry.deliveryId)
          const msg = delivery ? this.getMessage(delivery.messageId) : undefined
          if (delivery && msg) emitted.push(...this.recordDeliveredEvents(delivery, msg, ts))
        } else if (entry.kind === 'in_doubt') {
          const inDoubtCode = encodeInDoubtError(entry.reason, entry.suppressedErrorJson)
          if (entry.detachFromBatchParent) {
            this.db
              .prepare("UPDATE deliveries SET state = 'IN_DOUBT', endpoint_ref = ?, batch_parent_id = NULL, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
              .run(entry.endpointRef, inDoubtCode, ts, entry.deliveryId)
          } else {
            this.db
              .prepare("UPDATE deliveries SET state = 'IN_DOUBT', endpoint_ref = ?, last_error_code = ?, claimed_until = NULL, updated_at = ? WHERE id = ?")
              .run(entry.endpointRef, inDoubtCode, ts, entry.deliveryId)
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
          const delivery = this.deliveryStatus(entry.deliveryId)
          const msg = delivery ? this.getMessage(delivery.messageId) : undefined
          if (delivery && msg) emitted.push(...this.recordStateEvents(delivery.id, msg, delivery.recipientId, 'dead_letter', ts))
        }
      }
    })
    if (emitted.length > 0) this.onInboxEvents?.(emitted)
  }

  /** Defer an outbox row for batching/cooldown/missing-endpoint without consuming retry budget. */
  deferOutbox(
    deliveryId: DeliveryId,
    outboxId: string,
    nextAttemptAt: number,
    ts: number,
    deferCode?: string,
  ): void {
    withTransaction(this.db, () => {
      if (deferCode !== undefined) {
        this.db
          .prepare('UPDATE deliveries SET attempts = MAX(0, attempts - 1), last_error_code = ?, next_attempt_at = ?, claimed_until = NULL, updated_at = ? WHERE id = ?')
          .run(deferCode, nextAttemptAt, ts, deliveryId)
      } else {
        this.db
          .prepare('UPDATE deliveries SET attempts = MAX(0, attempts - 1), next_attempt_at = ?, claimed_until = NULL, updated_at = ? WHERE id = ?')
          .run(nextAttemptAt, ts, deliveryId)
      }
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
    const emitted: RecordedInboxEvent[] = []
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
        const delivery = this.deliveryStatus(deliveryId)
        const msg = delivery ? this.getMessage(delivery.messageId) : undefined
        if (delivery && msg) emitted.push(...this.recordStateEvents(delivery.id, msg, delivery.recipientId, 'dead_letter', ts))
      }
    })
    if (emitted.length > 0) this.onInboxEvents?.(emitted)
  }

  /** Update the target endpoint key of an `IN_DOUBT` delivery before attempting a backup transport failover. */
  updateInDoubtEndpoint(deliveryId: DeliveryId, endpointRef: string, ts: number): void {
    this.db
      .prepare("UPDATE deliveries SET endpoint_ref = ?, updated_at = ? WHERE id = ? AND state = 'IN_DOUBT'")
      .run(endpointRef, ts, deliveryId)
  }

  /** List all deliveries currently in `IN_DOUBT` state for independent per-member reconciliation. */
  listInDoubt(): DeliveryV1[] {
    const rows = this.db
      .prepare("SELECT * FROM deliveries WHERE state = 'IN_DOUBT' AND batch_parent_id IS NULL ORDER BY updated_at ASC")
      .all() as unknown as DeliveryRow[]
    return rows.map(rowToDelivery)
  }

  /** Resolve an `IN_DOUBT` delivery transactionally after reconciliation evidence arrives. */
  resolveInDoubtOutcome(deliveryId: DeliveryId, outcome: DeliveryReceiptV1, ts: number): boolean {
    const emitted: RecordedInboxEvent[] = []
    const settled = withTransaction(this.db, () => {
      const row = this.db
        .prepare("SELECT * FROM deliveries WHERE id = ? AND state = 'IN_DOUBT'")
        .get(deliveryId) as DeliveryRow | undefined
      if (!row) return false
      if (outcome.kind === 'delivered') {
        const restoredErrorJson = extractInDoubtSuppressedErrorJson(row.last_error_code)
        this.db
          .prepare("UPDATE deliveries SET state = 'delivered', batch_parent_id = NULL, external_receipt_id = ?, last_error_code = ?, updated_at = ? WHERE id = ?")
          .run(outcome.externalReceiptId ?? null, restoredErrorJson, ts, deliveryId)
        this.db.prepare("UPDATE outbox SET status = 'done' WHERE delivery_id = ?").run(deliveryId)
        if (row.wake_requested === 1) {
          this.db
            .prepare('INSERT OR IGNORE INTO wakeup_events (id, participant_id, woken_at, batch_id) VALUES (?, ?, ?, ?)')
            .run(`wk_${randomUUID()}`, row.recipient_id, ts, row.wake_batch_id ?? row.id)
        }
        const delivery = this.deliveryStatus(deliveryId)
        const msg = delivery ? this.getMessage(delivery.messageId) : undefined
        if (delivery && msg) emitted.push(...this.recordDeliveredEvents(delivery, msg, ts))
        return true
      }
      if (outcome.kind === 'failed' && !outcome.retryable) {
        this.db
          .prepare("UPDATE deliveries SET state = 'dead_letter', batch_parent_id = NULL, last_error_code = ?, updated_at = ? WHERE id = ?")
          .run(outcome.errorCode, ts, deliveryId)
        this.db.prepare("UPDATE outbox SET status = 'dead_letter' WHERE delivery_id = ?").run(deliveryId)
        const msg = this.getMessage(row.message_id)
        if (msg) emitted.push(...this.recordStateEvents(deliveryId, msg, row.recipient_id, 'dead_letter', ts))
        return true
      }
      return false
    })
    if (emitted.length > 0) this.onInboxEvents?.(emitted)
    return settled
  }

  /** Count recent wakeups for `participantId` strictly after `sinceTs` (half-open window `(sinceTs, now]`). */
  countRecentWakes(participantId: string, sinceTs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM wakeup_events WHERE participant_id = ? AND woken_at > ?')
      .get(participantId, sinceTs) as { cnt: number }
    return row.cnt
  }

  /** Return earliest wakeup timestamp for `participantId` inside `(sinceTs, +inf)`, if any. */
  earliestWakeTime(participantId: string, sinceTs: number): number | undefined {
    const row = this.db
      .prepare('SELECT MIN(woken_at) AS earliest FROM wakeup_events WHERE participant_id = ? AND woken_at > ?')
      .get(participantId, sinceTs) as { earliest: number | null }
    return row.earliest ?? undefined
  }

  /** Return timestamp of most recent wakeup for `participantId`, if any. */
  lastWakeTime(participantId: string): number | undefined {
    const row = this.db
      .prepare('SELECT woken_at FROM wakeup_events WHERE participant_id = ? ORDER BY woken_at DESC LIMIT 1')
      .get(participantId) as { woken_at: number } | undefined
    return row?.woken_at
  }

  private recordDeliveredEvents(delivery: DeliveryV1, msg: MessageRecordV1, ts: number): RecordedInboxEvent[] {
    const out: RecordedInboxEvent[] = []
    const seq = Number(
      this.db
        .prepare("INSERT INTO inbox_events (participant_id, scope_id, kind, delivery_id, state, occurred_at) VALUES (?, ?, 'delivered', ?, 'delivered', ?)")
        .run(delivery.recipientId, msg.scopeId, delivery.id, ts).lastInsertRowid,
    )
    out.push({
      seq,
      participantId: delivery.recipientId,
      scopeId: msg.scopeId,
      event: { kind: 'delivered', cursor: asCursor(`seq:${seq}`), entry: { message: msg, delivery } },
    })
    if (msg.from !== delivery.recipientId) {
      const senderSeq = Number(
        this.db
          .prepare("INSERT INTO inbox_events (participant_id, scope_id, kind, delivery_id, state, occurred_at) VALUES (?, ?, 'stateChanged', ?, 'delivered', ?)")
          .run(msg.from, msg.scopeId, delivery.id, ts).lastInsertRowid,
      )
      out.push({
        seq: senderSeq,
        participantId: msg.from,
        scopeId: msg.scopeId,
        event: {
          kind: 'stateChanged',
          cursor: asCursor(`seq:${senderSeq}`),
          deliveryId: delivery.id,
          state: 'delivered',
          occurredAt: toIsoTimestamp(ts),
        },
      })
    }
    return out
  }

  private recordStateEvents(
    deliveryId: DeliveryId,
    msg: MessageRecordV1,
    recipientId: ParticipantId,
    state: DeliveryState,
    ts: number,
  ): RecordedInboxEvent[] {
    const participants = msg.from === recipientId ? [recipientId] : [recipientId, msg.from]
    const out: RecordedInboxEvent[] = []
    for (const pid of participants) {
      const seq = Number(
        this.db
          .prepare("INSERT INTO inbox_events (participant_id, scope_id, kind, delivery_id, state, occurred_at) VALUES (?, ?, 'stateChanged', ?, ?, ?)")
          .run(pid, msg.scopeId, deliveryId, state, ts).lastInsertRowid,
      )
      out.push({
        seq,
        participantId: pid,
        scopeId: msg.scopeId,
        event: {
          kind: 'stateChanged',
          cursor: asCursor(`seq:${seq}`),
          deliveryId,
          state,
          occurredAt: toIsoTimestamp(ts),
        },
      })
    }
    return out
  }

  private hydrateInboxEvent(row: InboxEventRow): InboxEventV1 | undefined {
    const cursor = asCursor(`seq:${row.seq}`)
    if (row.kind === 'delivered') {
      const delivery = this.deliveryStatus(row.delivery_id)
      const message = delivery ? this.getMessage(delivery.messageId) : undefined
      if (!delivery || !message) return undefined
      return { kind: 'delivered', cursor, entry: { message, delivery } }
    }
    return {
      kind: 'stateChanged',
      cursor,
      deliveryId: row.delivery_id,
      state: row.state,
      occurredAt: toIsoTimestamp(row.occurred_at),
    }
  }

  private insertMessageAndOutbox(
    namespace: IdentityNamespace,
    senderId: ParticipantId,
    senderEpoch: number,
    operation: 'send' | 'reply',
    fields: {
      requestId: SendReceiptV1['requestId']; to: string; scopeId: string; taskId?: string; replyTo?: string
      correlationId: string; requestedCorrelationId: string | null; causationId?: string
      kind: MessageRecordV1['kind']; contentJson: string; content: readonly ContentPartV1[]
      delivery: MessageRecordV1['delivery']; priority: number; hopCount: number
    },
    hookBeforeCommit?: () => void,
  ): SendReceiptV1 {
    const payloadHash = hashPayload({
      to: fields.to,
      scopeId: fields.scopeId,
      taskId: fields.taskId ?? null,
      replyTo: fields.replyTo ?? null,
      correlationId: fields.requestedCorrelationId,
      kind: fields.kind,
      content: fields.content,
      delivery: fields.delivery,
      priority: fields.priority,
    })

    return withTransaction(this.db, () => {
      const cached = this.checkIdempotency<SendReceiptV1>(namespace, operation, fields.requestId, payloadHash)
      if (cached) return { ...cached, replayed: true }

      const ts = this.now()
      const messageId = `msg_${randomUUID()}`
      const deliveryId = `del_${randomUUID()}`
      this.db
        .prepare(
          'INSERT INTO messages (id, from_id, from_binding_epoch, to_id, scope_id, task_id, reply_to, correlation_id, causation_id, kind, content_json, delivery_mode, priority, hop_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          messageId,
          senderId,
          senderEpoch,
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
      this.onBeforeOutboxInsert?.()
      this.db
        .prepare("INSERT INTO outbox (id, delivery_id, status, priority, next_attempt_at, claimed_until, created_at) VALUES (?, ?, 'pending', ?, ?, NULL, ?)")
        .run(`out_${randomUUID()}`, deliveryId, fields.priority, ts, ts)
      const receipt: SendReceiptV1 = {
        requestId: fields.requestId,
        messageId,
        deliveryId,
        state: 'accepted',
        replayed: false,
      }
      this.saveIdempotency(namespace, operation, fields.requestId, payloadHash, receipt, ts)
      if (hookBeforeCommit) hookBeforeCommit()
      return receipt
    })
  }

  private checkIdempotency<T>(namespace: IdentityNamespace, operation: string, requestId: string, payloadHash: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_hash, receipt_json FROM idempotency_keys WHERE caller_id = ? AND operation = ? AND request_id = ?')
      .get(namespace, operation, requestId) as { payload_hash: string; receipt_json: string } | undefined
    if (!row) return undefined
    if (row.payload_hash !== payloadHash) {
      throw new MessagingError('CONFLICT', `requestId ${requestId} reused with different payload`, { requestId, operation })
    }
    return JSON.parse(row.receipt_json) as T
  }

  private saveIdempotency(
    namespace: IdentityNamespace,
    operation: string,
    requestId: string,
    payloadHash: string,
    receipt: unknown,
    ts: number,
  ): void {
    this.db
      .prepare('INSERT INTO idempotency_keys (caller_id, operation, request_id, payload_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(namespace, operation, requestId, payloadHash, JSON.stringify(receipt), ts)
  }
}
