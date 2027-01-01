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

/** Stable deduplication key for a pending native request across restart passes. */
export function reconcileRequestKey(req: PendingRequest): string {
  return `${req.sessionRef.id}:${req.generation}:${req.nativeRequestId}`
}

/** Injected host callbacks decouple `runRestartReconcile` from `ClaudeRuntimeProvider` internals. */
export interface RestartReconcileHost {
  fenceForRestart(reason: string): number
  isCurrentGeneration(generation: number): boolean
  discoverRecords(fencedGeneration: number, workspaceRoot?: string): Promise<readonly ClaudeSessionRecord[]>
  readNativeTranscript(record: ClaudeSessionRecord): Promise<{
    readonly readable: boolean
    readonly entries: readonly HistoryEntryV1[]
  }>
  emitSnapshotObservation(record: ClaudeSessionRecord): void
  getPendingInvalidatedRequests(): readonly PendingRequest[]
  markReconciled(req: PendingRequest): void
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
 * Continues ONLY with live same-generation + matching-ID/digest evidence; closes as `resolved`
 * only when the native transcript contains a correlated `tool_result`; otherwise `in-doubt`.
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
    liveMatch.nativeRequestId === req.nativeRequestId &&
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

  if (hasTranscriptCompletionEvidence(req, evidence.entries)) {
    return {
      nativeRequestId: req.nativeRequestId,
      sessionRef: req.sessionRef,
      priorGeneration: req.generation,
      resolution: 'resolved',
      reason: 'transcript_tool_result_confirmed',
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
  // Phase 1: fence generation, close owned handles, park invalidated live callbacks at provider level.
  const fencedGeneration = host.fenceForRestart(input?.reason ?? 'host restart reconcile')
  if (!host.isCurrentGeneration(fencedGeneration)) {
    return {
      fencedGeneration,
      phases: [...CLAUDE_RECONCILE_PHASES],
      transcripts: [],
      pendingRequests: [],
      reconciledAt: nowIsoTimestamp(),
    }
  }

  // Phase 2: discover persisted sessions (generation-checked before store mutation) and snapshot transcripts.
  const records = await host.discoverRecords(fencedGeneration, input?.workspaceRoot)
  if (!host.isCurrentGeneration(fencedGeneration)) {
    return {
      fencedGeneration,
      phases: [...CLAUDE_RECONCILE_PHASES],
      transcripts: [],
      pendingRequests: [],
      reconciledAt: nowIsoTimestamp(),
    }
  }

  const evidenceBySessionId = new Map<string, SessionTranscriptEvidence>()
  const transcripts: ClaudeTranscriptSnapshot[] = []
  for (const record of records) {
    const read = await host.readNativeTranscript(record)
    if (!host.isCurrentGeneration(fencedGeneration)) {
      return {
        fencedGeneration,
        phases: [...CLAUDE_RECONCILE_PHASES],
        transcripts,
        pendingRequests: [],
        reconciledAt: nowIsoTimestamp(),
      }
    }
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

  // Phase 3: merge all unclosed provider-level invalidated live callbacks + caller-supplied priors.
  const mergedPrior = mergeUniquePendingRequests(
    host.getPendingInvalidatedRequests(),
    input?.priorPendingRequests ?? [],
  )
  const pendingRequests: ClaudeReconciledPendingRequest[] = []
  for (const req of mergedPrior) {
    if (!host.isCurrentGeneration(fencedGeneration)) break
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
    host.markReconciled(req)
  }

  return {
    fencedGeneration,
    phases: [...CLAUDE_RECONCILE_PHASES],
    transcripts,
    pendingRequests,
    reconciledAt: nowIsoTimestamp(),
  }
}

function mergeUniquePendingRequests(
  invalidatedLive: readonly PendingRequest[],
  suppliedPrior: readonly PendingRequest[],
): readonly PendingRequest[] {
  const seen = new Set<string>()
  const merged: PendingRequest[] = []
  for (const req of [...invalidatedLive, ...suppliedPrior]) {
    const key = reconcileRequestKey(req)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(req)
  }
  return merged
}

function hasTranscriptCompletionEvidence(req: PendingRequest, entries: readonly HistoryEntryV1[]): boolean {
  const toolUseId = typeof req.detail?.['toolUseId'] === 'string' ? req.detail['toolUseId'] : null
  if (!toolUseId) return false
  return entries.some((entry) => {
    const completedIds = entry.metadata?.['completedToolUseIds']
    return Array.isArray(completedIds) && completedIds.includes(toolUseId)
  })
}
