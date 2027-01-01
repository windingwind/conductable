/**
 * In-memory session state store and pagination helpers for `@conductable/provider-claude`.
 *
 * Separates session state transitions, ownership tracking, and transient correlation dedup from
 * transport execution so `ClaudeRuntimeProvider` stays focused and under 500 lines.
 * The durable business command ledger lives solely in `@conductable/session` (ADR-0007 §7).
 */
import {
  asCursor,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type PageQueryV1,
  type PageV1,
  type RequestId,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  makeSessionRef,
  type CreateSessionReceiptDataV1,
  type ExecutionRef,
  type HistoryEntryV1,
  type ObservationConfidence,
  type ObservationSource,
  type OwnedSessionV1,
  type PendingRequest,
  type ProviderInstanceId,
  type SessionActivity,
  type SessionConnectivity,
  type SessionLifecycle,
  type SessionObservation,
  type SessionOwnership,
  type SessionRef,
  type WorkspaceRef,
} from '@conductable/api-v1/session'
import type { ClaudeTurnHandle, PersistedClaudeSession } from './types.js'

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
  /** True once the active turn has yielded a matching SDK `init` event. */
  activeTurnInitialized: boolean
  /** Resolves `true` on matching SDK `init` or `false` if the turn ends/detaches before init. */
  activeTurnInitPromise: Promise<boolean> | null
  /** Resolver paired with `activeTurnInitPromise` (cleared once settled). */
  resolveActiveTurnInit: ((initialized: boolean) => void) | null
  /** Monotonic local turn counter for execution IDs. */
  turnCounter: number
  /** Local fallback transcript entries captured during managed turns. */
  readonly localHistory: HistoryEntryV1[]
}

/** Stores session records and transient in-memory correlation receipts (never a business ledger). */
export class ClaudeSessionStore {
  private readonly sessions = new Map<string, ClaudeSessionRecord>()
  private readonly createCorrelations = new Map<RequestId, CommandReceiptV1<CreateSessionReceiptDataV1>>()
  private readonly commandCorrelations = new Map<RequestId, CommandReceiptV1>()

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

  /** Returns a transient `create` correlation receipt for `requestId`, if seen in this process. */
  getCreateCorrelation(requestId: RequestId): CommandReceiptV1<CreateSessionReceiptDataV1> | undefined {
    return this.createCorrelations.get(requestId)
  }

  /** Records a transient `create` correlation receipt for in-flight/retry deduplication. */
  setCreateCorrelation(requestId: RequestId, receipt: CommandReceiptV1<CreateSessionReceiptDataV1>): void {
    this.createCorrelations.set(requestId, receipt)
  }

  /** Returns a transient `execute` correlation receipt for `requestId`, if seen in this process. */
  getCommandCorrelation(requestId: RequestId): CommandReceiptV1 | undefined {
    return this.commandCorrelations.get(requestId)
  }

  /** Records a transient `execute` correlation receipt for in-flight/retry deduplication. */
  setCommandCorrelation(requestId: RequestId, receipt: CommandReceiptV1): void {
    this.commandCorrelations.set(requestId, receipt)
  }

  /** Clears transient correlation entries (called on provider dispose). */
  clearCorrelations(): void {
    this.createCorrelations.clear()
    this.commandCorrelations.clear()
  }
}

/** Creates a fresh internal `ClaudeSessionRecord` with idle execution state. */
export function makeSessionRecord(params: {
  readonly providerInstanceId: ProviderInstanceId
  readonly nativeId: string
  readonly workspace: WorkspaceRef
  readonly ownership: SessionOwnership
  readonly lifecycle: SessionLifecycle
  readonly connectivity: SessionConnectivity
  readonly hasInitializedSdk: boolean
  readonly title?: string | null
}): ClaudeSessionRecord {
  return {
    ref: makeSessionRef(params.providerInstanceId, asNativeSessionId(params.nativeId)),
    hasInitializedSdk: params.hasInitializedSdk,
    lifecycle: params.lifecycle,
    ownership: params.ownership,
    activity: 'idle',
    connectivity: params.connectivity,
    workspace: params.workspace,
    title: params.title ?? null,
    execution: null,
    activeRequestId: null,
    activeTurn: null,
    activeTurnInitialized: false,
    activeTurnInitPromise: null,
    resolveActiveTurnInit: null,
    turnCounter: 0,
    localHistory: [],
  }
}

/** Applies persisted `OwnedSessionV1` entries onto `store`, reconciling positive native transcript evidence. */
export function applyRestoredOwnership(
  store: ClaudeSessionStore,
  owned: readonly OwnedSessionV1[],
  persistedById: ReadonlyMap<string, PersistedClaudeSession>,
  providerInstanceId: ProviderInstanceId,
  connectivity: SessionConnectivity,
  fallbackWorkspace: WorkspaceRef,
): void {
  for (const item of owned) {
    const disk = persistedById.get(item.nativeId)
    const hasNativeTranscript = item.nativeState === 'created' || disk?.pending === false
    const existing = store.get(item.nativeId)
    if (existing) {
      existing.ownership = item.ownership
      existing.hasInitializedSdk = existing.hasInitializedSdk || hasNativeTranscript
      continue
    }
    store.set(
      makeSessionRecord({
        providerInstanceId,
        nativeId: item.nativeId,
        workspace: disk ? { rootPath: disk.cwd } : fallbackWorkspace,
        ownership: item.ownership,
        lifecycle: 'cold',
        connectivity,
        hasInitializedSdk: hasNativeTranscript,
        title: disk?.title ?? null,
      }),
    )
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
    nativeState: record.hasInitializedSdk ? 'created' : 'reserved',
    pendingRequests,
    ...(record.title !== null ? { title: record.title } : {}),
    observedAt: nowIsoTimestamp(),
    source,
    confidence,
    generation,
    ...(sequence !== undefined ? { sequence } : {}),
  }
}

/** Slices an array into a cursor-paginated `PageV1<T>` using base-10 `parseInt` prefix offsets (negative or unparseable cursors fall back to 0). */
export function paginateItems<T>(items: readonly T[], query?: PageQueryV1): PageV1<T> {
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
