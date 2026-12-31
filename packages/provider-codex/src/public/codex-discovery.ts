/**
 * Native Codex `thread/list` discovery and cursor-paginated filtering helpers.
 *
 * Extracted from `codex-provider.ts` to keep provider orchestration concise (CODE_STYLE §2)
 * and ensure all native pages are followed to exhaustion with repeat-cursor protection.
 */
import { asCursor, type PageV1 } from '@conductable/api-v1/common'
import type {
  DiscoverQueryV1,
  ProviderInstanceId,
  RuntimeEventV1,
  SessionObservation,
} from '@conductable/api-v1/session'
import { trackedStateFromThread, type TrackedSessionState } from '../domain/session-mapper.js'
import type { CodexAppServerClient } from '../infra/app-server-client.js'
import type { ThreadListResponse } from '../infra/protocol/v2/ThreadListResponse.js'
import type { TurnStatus } from '../infra/protocol/v2/TurnStatus.js'

/** Maps a Codex `TurnStatus` wire value into a v1 turn outcome. */
export function mapTurnOutcome(status: TurnStatus): 'completed' | 'interrupted' | 'failed' | 'unknown' {
  if (status === 'completed') return 'completed'
  if (status === 'interrupted') return 'interrupted'
  if (status === 'failed') return 'failed'
  return 'unknown'
}

/** Reconciles all tracked sessions via `thread/read` after an App Server reconnect. */
export async function reconcileAllSnapshots(
  client: CodexAppServerClient,
  providerInstanceId: ProviderInstanceId,
  sessions: Map<string, TrackedSessionState>,
  observe: (state: TrackedSessionState) => SessionObservation,
  emit: (partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }) => void,
): Promise<void> {
  for (const session of sessions.values()) {
    try {
      const res = await client.threadRead({ threadId: session.ref.nativeId, includeTurns: false })
      const reconciled = trackedStateFromThread(providerInstanceId, res.thread, session)
      sessions.set(session.ref.nativeId, reconciled)
      emit({ kind: 'session.observed', sessionRef: reconciled.ref, observation: observe(reconciled) })
    } catch {
      // Leave session state marked unknown/cold if thread/read fails during reconcile.
    }
  }
}

/** Reconciles an active session with unknown local execution when `turn/completed` arrives. */
export async function reconcileUnknownActiveCompletion(
  client: CodexAppServerClient | null,
  expectedGeneration: number,
  currentGeneration: () => number,
  providerInstanceId: ProviderInstanceId,
  sessions: Map<string, TrackedSessionState>,
  nativeId: string,
  turnId: string,
  status: TurnStatus,
  observe: (state: TrackedSessionState) => SessionObservation,
  emit: (partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }) => void,
): Promise<void> {
  if (!client || client.isClosed) return
  const expectedState = sessions.get(nativeId)
  if (!expectedState || expectedState.activity !== 'running' || expectedState.execution !== undefined) return
  try {
    const res = await client.threadRead({ threadId: nativeId, includeTurns: false })
    if (expectedGeneration !== currentGeneration()) return
    const current = sessions.get(nativeId)
    // Apply only if the exact same tracked state is still running without a newer execution.
    if (current !== expectedState || current.activity !== 'running' || current.execution !== undefined) return
    const reconciled = trackedStateFromThread(providerInstanceId, res.thread, current)
    sessions.set(nativeId, reconciled)
    if (reconciled.activity === 'idle') {
      emit({
        kind: 'turn.completed',
        sessionRef: reconciled.ref,
        execution: {
          providerInstanceId,
          nativeExecutionId: turnId,
          turnId,
          generation: expectedGeneration,
        },
        outcome: mapTurnOutcome(status),
      })
    }
    emit({ kind: 'session.observed', sessionRef: reconciled.ref, observation: observe(reconciled) })
  } catch {
    // Leave current state untouched if thread/read fails during completion reconcile.
  }
}

/** Follows native `thread/list` cursors to exhaustion (with repeat detection) and merges into `sessions`. */
export async function refreshAllNativeThreads(
  client: CodexAppServerClient | null,
  providerInstanceId: ProviderInstanceId,
  sessions: Map<string, TrackedSessionState>,
): Promise<void> {
  if (!client || client.isClosed) return
  try {
    let cursor: string | null = null
    const seenCursors = new Set<string>()
    while (true) {
      const listed: ThreadListResponse = await client.request<ThreadListResponse>(
        'thread/list',
        cursor ? { cursor } : {},
      )
      for (const thread of listed.data) {
        const existing = sessions.get(thread.id)
        sessions.set(thread.id, trackedStateFromThread(providerInstanceId, thread, existing))
      }
      if (!listed.nextCursor || seenCursors.has(listed.nextCursor)) break
      seenCursors.add(listed.nextCursor)
      cursor = listed.nextCursor
    }
  } catch {
    // Fallback to locally tracked sessions if thread/list is unavailable on the transport.
  }
}

/** Filters and cursor-paginates tracked sessions into a `PageV1<SessionObservation>`. */
export function paginateDiscoveredSessions(
  sessions: Iterable<TrackedSessionState>,
  query: DiscoverQueryV1 | undefined,
  observe: (state: TrackedSessionState) => SessionObservation,
): PageV1<SessionObservation> {
  const items = Array.from(sessions)
    .filter((s) => !query?.lifecycle || query.lifecycle.includes(s.lifecycle))
    .filter((s) => !query?.ownership || query.ownership.includes(s.ownership))
    .filter((s) => !query?.workspaceRoot || s.workspace?.rootPath === query.workspaceRoot)
    .map(observe)

  const offset = query?.cursor ? Number.parseInt(query.cursor, 10) : 0
  const safeOffset = Number.isFinite(offset) && offset >= 0 ? offset : 0
  const limit = query?.limit ?? items.length
  const slice = items.slice(safeOffset, safeOffset + limit)
  const nextOffset = safeOffset + slice.length
  return nextOffset < items.length
    ? { items: slice, nextCursor: asCursor(String(nextOffset)) }
    : { items: slice }
}
