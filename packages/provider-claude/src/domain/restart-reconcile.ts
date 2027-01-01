/**
 * Spec p.32 restart reconciliation for `@conductable/provider-claude` (R08).
 *
 * Enforces the strict recovery sequence after a host/provider process restart:
 *   1. `fence` — advance generation, close owned handles, expire in-memory volatile callbacks,
 *      and emit `provider.resyncRequired`.
 *   2. `transcript-snapshot` — discover persisted sessions and read native transcript snapshots
 *      without waking cold agents, emitting authoritative `session.observed` snapshots.
 *   3. `pending-request-reconcile` — reconcile prior volatile `canUseTool` requests: continue ONLY
 *      with live same-generation evidence; close as `resolved` or `expired` only with positive
 *      transcript proof; otherwise classify as `in-doubt` and never replay stale approvals.
 */
import { nowIsoTimestamp, type IsoTimestamp } from '@conductable/api-v1/common'
import type {
  HistoryEntryV1,
  PendingRequest,
  SessionLifecycle,
  SessionOwnership,
  SessionRef,
} from '@conductable/api-v1/session'
import type { ClaudeSessionRecord } from './session-store.js'

/** Ordered spec p.32 restart reconciliation phases. */
export const CLAUDE_RECONCILE_PHASES = [
  'fence',
  'transcript-snapshot',
  'pending-request-reconcile',
] as const

/** Union of spec p.32 restart reconciliation phases. */
export type ClaudeReconcilePhase = (typeof CLAUDE_RECONCILE_PHASES)[number]

/** Outcome assigned to a prior pending `canUseTool` request during restart reconcile. */
export type ClaudePendingRequestResolution = 'continued' | 'resolved' | 'expired' | 'in-doubt'

/** Authoritative post-restart transcript snapshot for one Claude session. */
export interface ClaudeTranscriptSnapshot {
  /** Canonical session reference. */
  readonly sessionRef: SessionRef
  /** Ownership mode observed after restart. */
  readonly ownership: SessionOwnership
  /** Lifecycle state after restart (cold/idle). */
  readonly lifecycle: SessionLifecycle
  /** False when native transcript storage could not be read cleanly. */
  readonly transcriptReadable: boolean
  /** Number of entries read from the native transcript (0 when unreadable or empty). */
  readonly messageCount: number
  /** Identifier of the last persisted transcript entry, if any. */
  readonly lastMessageId: string | null
}

/** Reconciled outcome for one prior volatile `canUseTool` pending request. */
export interface ClaudeReconciledPendingRequest {
  /** Harness-native request ID from before restart. */
  readonly nativeRequestId: string
  /** Session that owned the pending request. */
  readonly sessionRef: SessionRef
  /** Provider generation in which the request was originally opened. */
  readonly priorGeneration: number
  /** Reconciled status (`continued`, `resolved`, `expired`, or `in-doubt`). */
  readonly resolution: ClaudePendingRequestResolution
  /** Short machine/human-readable reason explaining the evidence used. */
  readonly reason: string
}

/** Input passed to `ClaudeRuntimeProvider.reconcileAfterRestart`. */
export interface ClaudeRestartReconcileInput {
  /** Optional diagnostic reason recorded on `provider.resyncRequired`. */
  readonly reason?: string
  /** Optional workspace filter forwarded to cold session discovery. */
  readonly workspaceRoot?: string
  /** Volatile `canUseTool` pending requests known open prior to the restart. */
  readonly priorPendingRequests?: readonly PendingRequest[]
}

/** Structured report returned by `ClaudeRuntimeProvider.reconcileAfterRestart`. */
export interface ClaudeRestartReconcileReport {
  /** Monotonic provider generation active after Phase 1 (`fence`). */
  readonly fencedGeneration: number
  /** Ordered phases executed during this reconcile pass. */
  readonly phases: readonly ClaudeReconcilePhase[]
  /** Native transcript snapshots captured during Phase 2. */
  readonly transcripts: readonly ClaudeTranscriptSnapshot[]
  /** Per-request reconciliation decisions produced during Phase 3. */
  readonly pendingRequests: readonly ClaudeReconciledPendingRequest[]
  /** ISO timestamp when reconciliation completed. */
  readonly reconciledAt: IsoTimestamp
}

/** Internal transcript read result used between Phase 2 and Phase 3. */
export interface SessionTranscriptEvidence {
  readonly snapshot: ClaudeTranscriptSnapshot
  readonly entries: readonly HistoryEntryV1[]
}

/** Injected host callbacks decouple `runRestartReconcile` from `ClaudeRuntimeProvider` internals. */
export interface RestartReconcileHost {
  fence(reason: string): number
  discoverRecords(workspaceRoot?: string): Promise<readonly ClaudeSessionRecord[]>
  readNativeTranscript(record: ClaudeSessionRecord): Promise<{
    readonly readable: boolean
    readonly entries: readonly HistoryEntryV1[]
  }>
  emitSnapshotObservation(record: ClaudeSessionRecord): void
  findLivePending(nativeRequestId: string): PendingRequest | undefined
  emitRequestClosed(
    sessionRef: SessionRef,
    nativeRequestId: string,
    requestGeneration: number,
    status: 'resolved' | 'expired' | 'in-doubt',
  ): void
}

/**
 * Pure spec p.32 decision for one prior pending `canUseTool` request.
 * Continues ONLY with live same-generation evidence; otherwise closes as `resolved`/`expired`
 * only when the native transcript proves the outcome, or `in-doubt` when unprovable.
 */
export function reconcilePendingRequest(
  req: PendingRequest,
  evidence: SessionTranscriptEvidence | undefined,
  liveMatch: PendingRequest | undefined,
  fencedGeneration: number,
): ClaudeReconciledPendingRequest {
  if (
    liveMatch &&
    liveMatch.status === 'pending' &&
    liveMatch.generation === fencedGeneration &&
    req.generation === fencedGeneration &&
    liveMatch.sessionRef.id === req.sessionRef.id &&
    liveMatch.actionDigest === req.actionDigest
  ) {
    return {
      nativeRequestId: req.nativeRequestId,
      sessionRef: req.sessionRef,
      priorGeneration: req.generation,
      resolution: 'continued',
      reason: 'live_same_generation_match',
    }
  }

  if (!evidence) {
    return {
      nativeRequestId: req.nativeRequestId,
      sessionRef: req.sessionRef,
      priorGeneration: req.generation,
      resolution: 'in-doubt',
      reason: 'session_missing_after_restart',
    }
  }

  if (!evidence.snapshot.transcriptReadable) {
    return {
      nativeRequestId: req.nativeRequestId,
      sessionRef: req.sessionRef,
      priorGeneration: req.generation,
      resolution: 'in-doubt',
      reason: 'transcript_unreadable',
    }
  }

  if (evidence.entries.length === 0) {
    return {
      nativeRequestId: req.nativeRequestId,
      sessionRef: req.sessionRef,
      priorGeneration: req.generation,
      resolution: 'expired',
      reason: 'empty_transcript_no_execution',
    }
  }

  if (hasTranscriptCompletionEvidence(req, evidence.entries)) {
    return {
      nativeRequestId: req.nativeRequestId,
      sessionRef: req.sessionRef,
      priorGeneration: req.generation,
      resolution: 'resolved',
      reason: 'transcript_completion_confirmed',
    }
  }

  return {
    nativeRequestId: req.nativeRequestId,
    sessionRef: req.sessionRef,
    priorGeneration: req.generation,
    resolution: 'in-doubt',
    reason: 'no_conclusive_transcript_evidence',
  }
}

/** Runs the strict 3-phase spec p.32 restart reconcile (`fence` -> `transcript-snapshot` -> `pending-request-reconcile`). */
export async function runRestartReconcile(
  host: RestartReconcileHost,
  input?: ClaudeRestartReconcileInput,
): Promise<ClaudeRestartReconcileReport> {
  // Phase 1: fence generation, close owned handles, expire in-memory volatile callbacks.
  const fencedGeneration = host.fence(input?.reason ?? 'host restart reconcile')

  // Phase 2: discover persisted sessions and snapshot native transcripts without waking cold agents.
  const records = await host.discoverRecords(input?.workspaceRoot)
  const evidenceBySessionId = new Map<string, SessionTranscriptEvidence>()
  const transcripts: ClaudeTranscriptSnapshot[] = []
  for (const record of records) {
    const read = await host.readNativeTranscript(record)
    const last = read.entries.at(-1)
    const snapshot: ClaudeTranscriptSnapshot = {
      sessionRef: record.ref,
      ownership: record.ownership,
      lifecycle: record.lifecycle,
      transcriptReadable: read.readable,
      messageCount: read.entries.length,
      lastMessageId: last?.id ?? null,
    }
    evidenceBySessionId.set(record.ref.id, { snapshot, entries: read.entries })
    transcripts.push(snapshot)
    host.emitSnapshotObservation(record)
  }

  // Phase 3: reconcile prior pending canUseTool requests (continue only with evidence, else in-doubt).
  const pendingRequests: ClaudeReconciledPendingRequest[] = []
  for (const req of input?.priorPendingRequests ?? []) {
    const decision = reconcilePendingRequest(
      req,
      evidenceBySessionId.get(req.sessionRef.id),
      host.findLivePending(req.nativeRequestId),
      fencedGeneration,
    )
    pendingRequests.push(decision)
    if (decision.resolution !== 'continued') {
      host.emitRequestClosed(req.sessionRef, req.nativeRequestId, req.generation, decision.resolution)
    }
  }

  return {
    fencedGeneration,
    phases: [...CLAUDE_RECONCILE_PHASES],
    transcripts,
    pendingRequests,
    reconciledAt: nowIsoTimestamp(),
  }
}

function hasTranscriptCompletionEvidence(req: PendingRequest, entries: readonly HistoryEntryV1[]): boolean {
  const toolUseId = typeof req.detail?.['toolUseId'] === 'string' ? req.detail['toolUseId'] : null
  return entries.some((entry) => {
    if (toolUseId && entry.id === toolUseId) return true
    if (entry.id === req.nativeRequestId) return true
    const metaToolUseId = entry.metadata?.['toolUseId']
    const metaReqId = entry.metadata?.['nativeRequestId']
    const metaCompleted = entry.metadata?.['completed'] === true
    if (metaCompleted && ((toolUseId && metaToolUseId === toolUseId) || metaReqId === req.nativeRequestId)) {
      return true
    }
    return false
  })
}
