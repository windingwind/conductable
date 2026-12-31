/**
 * Pure observation projection, receipt construction, and query-filtering helpers for DSH sessions.
 *
 * Extracted from `dsh-runtime-provider.ts` to keep every source module well below 500 lines
 * (CODE_STYLE §2) and isolate pure DTO mapping from live runtime orchestration.
 */
import {
  asCursor,
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type PageQueryV1,
  type PageV1,
  type RequestId,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  makeSessionRef,
  type DiscoverQueryV1,
  type NativeSessionState,
  type PendingRequest,
  type ProviderInstanceId,
  type SessionObservation,
  type SessionOwnership,
} from '@conductable/api-v1/session'
import type { DshAgent, DshPersistedSnapshot, DshUserMessage } from '../infra/dsh-host-port.js'

/** Builds a DSH `UserMessage` payload for `agent.followup` or `agent.steer`. */
export function makeDshUserMessage(requestId: string, content: string): DshUserMessage {
  return {
    id: `cond-${requestId}`,
    role: 'user',
    content: [{ type: 'text', text: content }],
    source: { kind: 'user' },
    timestamp: Date.now(),
  }
}

/** Constructs a rejected `CommandReceiptV1` with a structured `ConductableErrorV1`. */
export function makeRejectedReceipt(
  requestId: RequestId,
  code: Parameters<typeof conductableError>[0],
  message: string,
): CommandReceiptV1<never> {
  return { requestId, status: 'rejected', error: conductableError(code, message) }
}

/** Constructs an accepted `CommandReceiptV1`, omitting `data` when absent. */
export function makeAcceptedReceipt<TData = Readonly<Record<string, unknown>>>(
  requestId: RequestId,
  data?: TData,
): CommandReceiptV1<TData> {
  return data !== undefined ? { requestId, status: 'accepted', data } : { requestId, status: 'accepted' }
}

/** Projects a live DSH `Agent` into a normalized, JSON-serializable `SessionObservation`. */
export function projectLiveObservation(params: {
  readonly providerId: ProviderInstanceId
  readonly generation: number
  readonly disposed: boolean
  readonly agent: DshAgent
  readonly ownership: SessionOwnership
  readonly pendingRequests: readonly PendingRequest[]
  readonly cwd?: string
  readonly title?: string
}): SessionObservation {
  const ref = makeSessionRef(params.providerId, asNativeSessionId(params.agent.id))
  return {
    ref,
    lifecycle: 'live',
    ownership: params.ownership,
    activity: params.agent.status,
    connectivity: params.disposed ? 'disconnected' : 'connected',
    nativeState: 'created',
    ...(params.cwd ? { workspace: { rootPath: params.cwd } } : {}),
    ...(params.title ? { title: params.title } : {}),
    pendingRequests: [...params.pendingRequests],
    observedAt: nowIsoTimestamp(),
    source: 'native-event',
    confidence: 'authoritative',
    generation: params.generation,
  }
}

/** Projects a cold persisted (or reserved) DSH snapshot into a `SessionObservation`. */
export function projectColdObservation(params: {
  readonly providerId: ProviderInstanceId
  readonly generation: number
  readonly disposed: boolean
  readonly snapshot: DshPersistedSnapshot
  readonly ownership?: SessionOwnership
  readonly nativeState?: NativeSessionState
}): SessionObservation {
  const ref = makeSessionRef(params.providerId, asNativeSessionId(params.snapshot.id))
  return {
    ref,
    lifecycle: 'cold',
    ownership: params.ownership ?? 'observed',
    activity: 'idle',
    connectivity: params.disposed ? 'disconnected' : 'connected',
    nativeState: params.nativeState ?? 'created',
    ...(params.snapshot.cwd ? { workspace: { rootPath: params.snapshot.cwd } } : {}),
    pendingRequests: [],
    observedAt: nowIsoTimestamp(),
    source: 'snapshot',
    confidence: 'high',
    generation: params.generation,
  }
}

/** Evaluates whether `observation` satisfies all filters in `query`. */
export function matchesDiscoverQuery(
  observation: SessionObservation,
  query?: DiscoverQueryV1,
): boolean {
  if (!query) return true
  if (query.lifecycle && !query.lifecycle.includes(observation.lifecycle)) return false
  if (query.ownership && !query.ownership.includes(observation.ownership)) return false
  if (query.workspaceRoot && observation.workspace?.rootPath !== query.workspaceRoot) return false
  return true
}

/** Slices `items` according to `PageQueryV1` (`cursor` + `limit`), emitting `nextCursor` when more remain. */
export function paginateItems<T>(items: readonly T[], query?: PageQueryV1): PageV1<T> {
  let offset = 0
  if (query?.cursor !== undefined) {
    const parsed = Number(query.cursor)
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw conductableError('INVALID', `Invalid pagination cursor: "${query.cursor}"`)
    }
    offset = parsed
  }
  if (query?.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1)) {
    throw conductableError('INVALID', `Invalid pagination limit: ${String(query.limit)}`)
  }
  const limit = query?.limit ?? items.length
  const slice = items.slice(offset, offset + limit)
  const nextOffset = offset + slice.length
  return {
    items: slice,
    total: items.length,
    ...(nextOffset < items.length ? { nextCursor: asCursor(String(nextOffset)) } : {}),
  }
}
