/**
 * In-memory session state store and pagination helpers for `@conductable/provider-claude`.
 *
 * Separates session state transitions, ownership checks, and idempotency ledgers from transport
 * execution so `ClaudeRuntimeProvider` stays focused and under 300 lines.
 */
import {
  asCursor,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type Page,
  type PageQueryV1,
  type RequestId,
} from '@conductable/api-v1/common'
import type {
  CreateSessionReceiptDataV1,
  ExecutionRef,
  HistoryEntryV1,
  ObservationConfidence,
  ObservationSource,
  PendingRequest,
  SessionActivity,
  SessionConnectivity,
  SessionLifecycle,
  SessionObservation,
  SessionOwnership,
  SessionRef,
  WorkspaceRef,
} from '@conductable/api-v1/session'
import type { ClaudeTurnHandle } from './types.js'

/** Mutable internal session record tracked by `@conductable/provider-claude`. */
export interface ClaudeSessionRecord {
  /** Canonical session reference (`id`, `providerInstanceId`, `nativeId` — pinned as SDK `sessionId`). */
  readonly ref: SessionRef
  /** True once Claude Code has persisted `ref.nativeId` on disk (subsequent turns use `resume`). */
  hasInitializedSdk: boolean
  /** Current lifecycle state (`cold`, `live`, `archived`, `unknown`). */
  lifecycle: SessionLifecycle
  /** Ownership mode (`managed`, `adopted`, `observed`). */
  ownership: SessionOwnership
  /** Current execution activity (`idle`, `running`, `unknown`). */
  activity: SessionActivity
  /** Current transport connectivity. */
  connectivity: SessionConnectivity
  /** Workspace bound to this session. */
  readonly workspace: WorkspaceRef
  /** Optional human-readable title. */
  title: string | null
  /** Active execution reference when a turn is in flight. */
  execution: ExecutionRef | null
  /** RequestId of the in-flight `send`/`create` turn so mid-turn detach can settle it. */
  activeRequestId: RequestId | null
  /** Active transport handle when a turn is in flight (never exposed in DTOs). */
  activeTurn: ClaudeTurnHandle | null
  /** Monotonic local turn counter for execution IDs. */
  turnCounter: number
  /** Local fallback transcript entries captured during managed turns. */
  readonly localHistory: HistoryEntryV1[]
}

/** Stores session records and per-requestId idempotency receipts. */
export class ClaudeSessionStore {
  private readonly sessions = new Map<string, ClaudeSessionRecord>()
  private readonly createReceipts = new Map<RequestId, CommandReceiptV1<CreateSessionReceiptDataV1>>()
  private readonly commandReceipts = new Map<RequestId, CommandReceiptV1>()

  /** Inserts or replaces a session record keyed by `ref.nativeId`. */
  set(record: ClaudeSessionRecord): void {
    this.sessions.set(record.ref.nativeId, record)
  }

  /** Looks up a session record by `nativeId`. */
  get(nativeId: string): ClaudeSessionRecord | undefined {
    return this.sessions.get(nativeId)
  }

  /** Returns all tracked session records in insertion order. */
  values(): readonly ClaudeSessionRecord[] {
    return [...this.sessions.values()]
  }

  /** Returns a cached `create` receipt for `requestId`, if already recorded. */
  getCreateReceipt(requestId: RequestId): CommandReceiptV1<CreateSessionReceiptDataV1> | undefined {
    return this.createReceipts.get(requestId)
  }

  /** Caches a `create` receipt for idempotency. */
  setCreateReceipt(requestId: RequestId, receipt: CommandReceiptV1<CreateSessionReceiptDataV1>): void {
    this.createReceipts.set(requestId, receipt)
  }

  /** Returns a cached `execute` receipt for `requestId`, if already recorded. */
  getCommandReceipt(requestId: RequestId): CommandReceiptV1 | undefined {
    return this.commandReceipts.get(requestId)
  }

  /** Caches an `execute` receipt for idempotency. */
  setCommandReceipt(requestId: RequestId, receipt: CommandReceiptV1): void {
    this.commandReceipts.set(requestId, receipt)
  }
}

/** Projects an internal session record into a JSON-serializable `SessionObservation`. */
export function toSessionObservation(
  record: ClaudeSessionRecord,
  pendingRequests: readonly PendingRequest[],
  generation: number,
  sequence: number | undefined,
  source: ObservationSource = 'snapshot',
  confidence: ObservationConfidence = 'authoritative',
): SessionObservation {
  return {
    ref: record.ref,
    lifecycle: record.lifecycle,
    ownership: record.ownership,
    activity: record.activity,
    connectivity: record.connectivity,
    workspace: record.workspace,
    ...(record.execution ? { execution: record.execution } : {}),
    pendingRequests,
    ...(record.title !== null ? { title: record.title } : {}),
    observedAt: nowIsoTimestamp(),
    source,
    confidence,
    generation,
    ...(sequence !== undefined ? { sequence } : {}),
    ...(!record.hasInitializedSdk ? { metadata: { nativeSessionState: 'pending' } } : {}),
  }
}

/** Slices an array into a cursor-paginated `Page<T>` using numeric offset cursors. */
export function paginateItems<T>(items: readonly T[], query?: PageQueryV1): Page<T> {
  const offset = query?.cursor ? parseCursorOffset(query.cursor) : 0
  const limit = query?.limit && query.limit > 0 ? Math.floor(query.limit) : items.length || 50
  const slice = items.slice(offset, offset + limit)
  const nextOffset = offset + slice.length
  return {
    items: slice,
    total: items.length,
    ...(nextOffset < items.length ? { nextCursor: asCursor(String(nextOffset)) } : {}),
  }
}

function parseCursorOffset(cursor: string): number {
  const parsed = Number.parseInt(cursor, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}
