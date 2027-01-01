/**
 * Ordered Codex App Server restart reconciliation (R08, spec p.32):
 * 1. Register / fence (completed in `CodexRuntimeProvider.runConnect` before calling here)
 * 2. Native thread snapshot reconcile (`thread/read` with turns; missing threads marked unknown, never deleted)
 * 3. Pending native request reconcile (unconfirmed approvals continue only with native thread evidence,
 *    otherwise settle as `in-doubt`; unanswered pre-crash requests already expired on close).
 */
import { conductableError, type RequestId } from '@conductable/api-v1/common'
import type {
  ProviderInstanceId,
  RequestDecisionV1,
  RuntimeEventV1,
  SessionObservation,
} from '@conductable/api-v1/session'
import type { TrackedServerRequest } from '../domain/pending-requests.js'
import { trackedStateFromThread, type TrackedSessionState } from '../domain/session-mapper.js'
import type { CodexAppServerClient } from '../infra/app-server-client.js'
import type { Thread } from '../infra/protocol/v2/Thread.js'
import type { ThreadItem } from '../infra/protocol/v2/ThreadItem.js'

/** An approval resolution dispatched before an App Server crash without wire confirmation. */
export interface UnconfirmedApprovalResolution {
  /** Correlation requestId of the `resolveRequest` command. */
  readonly requestId: RequestId
  /** Original tracked server request metadata from the prior generation. */
  readonly tracked: TrackedServerRequest
  /** Decision that was dispatched before disconnect. */
  readonly decision: RequestDecisionV1
}

function itemMatchesApprovalEvidence(item: ThreadItem, decision: RequestDecisionV1): boolean {
  if (item.type === 'commandExecution' || item.type === 'fileChange') {
    if (decision.action === 'approve') return item.status === 'completed'
    if (decision.action === 'deny') return item.status === 'declined'
  }
  if (item.type === 'mcpToolCall') {
    if (decision.action === 'approve') return item.status === 'completed'
    if (decision.action === 'deny') return item.status === 'failed'
  }
  return false
}

/**
 * Checks whether a native `Thread` snapshot provides positive evidence that an unconfirmed
 * pre-crash approval actually reached a terminal native state matching `resolution.decision`.
 */
export function hasNativeApprovalEvidence(
  thread: Thread | undefined,
  resolution: UnconfirmedApprovalResolution,
): boolean {
  if (!thread || thread.turns.length === 0) return false
  const { tracked, decision } = resolution
  const candidateTurns = tracked.turnId
    ? thread.turns.filter((t) => t.id === tracked.turnId)
    : thread.turns

  if (tracked.itemId) {
    for (const turn of candidateTurns) {
      const item = turn.items.find((i) => i.id === tracked.itemId)
      if (item) return itemMatchesApprovalEvidence(item, decision)
    }
    return false
  }

  if (tracked.method === 'mcpServer/elicitation/request') {
    const serverName = tracked.pending.detail?.['serverName']
    const toolName = tracked.pending.detail?.['toolName']
    for (const turn of candidateTurns) {
      const matched = turn.items.find(
        (i) =>
          i.type === 'mcpToolCall' &&
          (typeof serverName !== 'string' || i.server === serverName) &&
          (typeof toolName !== 'string' || i.tool === toolName),
      )
      if (matched) return itemMatchesApprovalEvidence(matched, decision)
    }
    return false
  }

  return false
}

/**
 * Executes Steps 2 & 3 of R08 restart reconciliation after the new App Server connection
 * is registered and fenced: native thread snapshot reconcile, then pending approval reconcile.
 */
export async function reconcileAfterRestart(
  client: CodexAppServerClient,
  providerInstanceId: ProviderInstanceId,
  sessions: Map<string, TrackedSessionState>,
  pendingReconcileApprovals: Map<string, UnconfirmedApprovalResolution>,
  observe: (
    state: TrackedSessionState,
    source: SessionObservation['source'],
    confidence: SessionObservation['confidence'],
  ) => SessionObservation,
  emit: (partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }) => void,
): Promise<void> {
  // Step 2: Native thread snapshot reconcile (never silently drop missing sessions).
  const reconciledThreads = new Map<string, Thread>()
  for (const session of Array.from(sessions.values())) {
    try {
      const res = await client.threadRead({ threadId: session.ref.nativeId, includeTurns: true })
      reconciledThreads.set(session.ref.nativeId, res.thread)
      const reconciled = trackedStateFromThread(providerInstanceId, res.thread, session)
      sessions.set(session.ref.nativeId, reconciled)
      emit({
        kind: 'session.observed',
        sessionRef: reconciled.ref,
        observation: observe(reconciled, 'snapshot', 'authoritative'),
      })
    } catch {
      if (session.nativeState === 'reserved') {
        emit({
          kind: 'session.observed',
          sessionRef: session.ref,
          observation: observe(session, 'snapshot', 'high'),
        })
      } else {
        session.lifecycle = 'unknown'
        session.activity = 'unknown'
        delete session.execution
        emit({
          kind: 'session.observed',
          sessionRef: session.ref,
          observation: observe(session, 'snapshot', 'low'),
        })
      }
    }
  }

  // Step 3: Pending native request reconcile (continue only with evidence; otherwise IN_DOUBT).
  for (const [nativeRequestId, resolution] of Array.from(pendingReconcileApprovals.entries())) {
    pendingReconcileApprovals.delete(nativeRequestId)
    const { tracked, requestId } = resolution
    const thread = reconciledThreads.get(tracked.pending.sessionRef.nativeId)
    const evidenced = hasNativeApprovalEvidence(thread, resolution)

    if (evidenced) {
      emit({
        kind: 'request.closed',
        sessionRef: tracked.pending.sessionRef,
        nativeRequestId,
        status: 'resolved',
        requestGeneration: tracked.pending.generation,
      })
      emit({
        kind: 'command.settled',
        sessionRef: tracked.pending.sessionRef,
        requestId,
        outcome: 'completed',
        detail: { reconciled: 'native-evidence' },
      })
    } else {
      const error = conductableError(
        'IN_DOUBT',
        'Pre-restart approval outcome could not be verified from native thread snapshot',
      )
      emit({
        kind: 'request.closed',
        sessionRef: tracked.pending.sessionRef,
        nativeRequestId,
        status: 'in-doubt',
        requestGeneration: tracked.pending.generation,
      })
      emit({
        kind: 'command.settled',
        sessionRef: tracked.pending.sessionRef,
        requestId,
        outcome: 'in-doubt',
        error,
      })
    }
  }
}
