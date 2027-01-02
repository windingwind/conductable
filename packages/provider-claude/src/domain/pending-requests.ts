/**
 * Volatile in-process `canUseTool` pending-request gate (spec pp.24-25).
 *
 * Live `canUseTool` promises live only in-process and expire safely (`EXPIRED`) on disconnect,
 * process crash, or provider reload/dispose. Stale approvals are never replayed.
 */
import {
  conductableError,
  nowIsoTimestamp,
  type ConductableErrorV1,
} from '@conductable/api-v1/common'
import type {
  PendingRequest,
  RequestDecisionV1,
  SessionRef,
} from '@conductable/api-v1/session'
import {
  computeActionDigest,
  type ClaudePermissionOutcome,
  type ClaudePermissionPrompt,
} from './types.js'

interface LiveEntry {
  readonly request: PendingRequest
  readonly resolve: (outcome: ClaudePermissionOutcome) => void
  settled: boolean
}

/** Closed request summary emitted after expiration or resolution. */
export interface ClosedPendingRequest {
  /** Session owning the closed request. */
  readonly sessionRef: SessionRef
  /** Native request ID. */
  readonly nativeRequestId: string
  /** Provider generation in which the request was opened. */
  readonly requestGeneration: number
  /** Terminal status (`resolved`, `expired`, or `in-doubt`). */
  readonly status: 'resolved' | 'expired' | 'in-doubt'
}

/** Result of attempting to resolve a live pending request. */
export type ResolvePendingResult =
  | { readonly ok: true; readonly closed: ClosedPendingRequest }
  | { readonly ok: false; readonly error: ConductableErrorV1 }

/** Tracks live volatile `canUseTool` callbacks bound by `(sessionRef, nativeRequestId, actionDigest, generation)`. */
export class PendingRequestGate {
  private readonly live = new Map<string, LiveEntry>()

  /** Opens a live pending request and returns both the DTO and the awaited permission promise. */
  async openLive(
    sessionRef: SessionRef,
    prompt: ClaudePermissionPrompt,
    generation: number,
    isStillActive?: () => boolean,
  ): Promise<{ readonly request: PendingRequest; readonly promise: Promise<ClaudePermissionOutcome> } | null> {
    if (prompt.signal.aborted) return null
    const actionDigest = await computeActionDigest(prompt.toolName, prompt.input)
    if (prompt.signal.aborted || (isStillActive && !isStillActive())) return null
    const request: PendingRequest = {
      nativeRequestId: prompt.requestId,
      sessionRef,
      kind: 'approval',
      status: 'pending',
      actionDigest,
      summary: prompt.title ?? `Tool permission requested: ${prompt.toolName}`,
      generation,
      createdAt: nowIsoTimestamp(),
      detail: {
        toolName: prompt.toolName,
        toolUseId: prompt.toolUseId,
        ...(prompt.mcpServer ? { mcpServer: prompt.mcpServer } : {}),
        ...(prompt.decisionReason ? { decisionReason: prompt.decisionReason } : {}),
      },
    }

    const promise = new Promise<ClaudePermissionOutcome>((resolve) => {
      const entry: LiveEntry = { request, resolve, settled: false }
      this.live.set(prompt.requestId, entry)
      if (prompt.signal.aborted) {
        this.settleEntry(entry, { kind: 'deny', message: 'Request aborted before resolution.' })
      } else {
        prompt.signal.addEventListener(
          'abort',
          () => this.settleEntry(entry, { kind: 'deny', message: 'Request aborted.' }),
          { once: true },
        )
      }
    })

    return { request, promise }
  }

  /** Lists all currently open pending requests for a session (or all sessions if omitted). */
  listPending(nativeSessionId?: string): readonly PendingRequest[] {
    const out: PendingRequest[] = []
    for (const entry of this.live.values()) {
      if (!entry.settled && (!nativeSessionId || entry.request.sessionRef.nativeId === nativeSessionId)) {
        out.push(entry.request)
      }
    }
    return out
  }

  /** Resolves a live pending request only if session, digest, and generation all match. */
  resolveLive(
    sessionRef: SessionRef,
    nativeRequestId: string,
    actionDigest: string,
    generation: number,
    decision: RequestDecisionV1,
  ): ResolvePendingResult {
    const entry = this.live.get(nativeRequestId)
    if (!entry || entry.settled || entry.request.sessionRef.id !== sessionRef.id) {
      return {
        ok: false,
        error: conductableError('EXPIRED', 'Pending native request is no longer live.', {
          nativeRequestId,
        }),
      }
    }
    if (entry.request.generation !== generation) {
      return {
        ok: false,
        error: conductableError('EXPIRED', 'Pending native request generation does not match.', {
          nativeRequestId,
          expectedGeneration: entry.request.generation,
          receivedGeneration: generation,
        }),
      }
    }
    if (entry.request.actionDigest !== actionDigest) {
      return {
        ok: false,
        error: conductableError('CONFLICT', 'Pending native request actionDigest mismatch.', {
          nativeRequestId,
        }),
      }
    }

    const outcome: ClaudePermissionOutcome =
      decision.action === 'approve'
        ? { kind: 'allow' }
        : { kind: 'deny', message: decision.reason ?? 'Denied by conductable approval decision.' }
    this.settleEntry(entry, outcome)
    return {
      ok: true,
      closed: {
        sessionRef,
        nativeRequestId,
        requestGeneration: entry.request.generation,
        status: 'resolved',
      },
    }
  }

  /** Expires all live volatile requests for a session (or all sessions on reload/crash). */
  expireLive(nativeSessionId?: string): readonly ClosedPendingRequest[] {
    const closed: ClosedPendingRequest[] = []
    for (const entry of Array.from(this.live.values())) {
      if (entry.settled) continue
      if (nativeSessionId && entry.request.sessionRef.nativeId !== nativeSessionId) continue
      this.settleEntry(entry, { kind: 'deny', message: 'Pending native request expired.' })
      closed.push({
        sessionRef: entry.request.sessionRef,
        nativeRequestId: entry.request.nativeRequestId,
        requestGeneration: entry.request.generation,
        status: 'expired',
      })
    }
    return closed
  }

  private settleEntry(entry: LiveEntry, outcome: ClaudePermissionOutcome): void {
    if (entry.settled) return
    entry.settled = true
    this.live.delete(entry.request.nativeRequestId)
    entry.resolve(outcome)
  }
}
