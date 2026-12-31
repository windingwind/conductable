/**
 * Volatile in-memory pending native request tracker for DSH approvals and user questions.
 *
 * P0-E proved DSH native approvals are runtime-only and never survive host restart. This tracker
 * binds each live callback to `(nativeRequestId, actionDigest, generation)`, rejects mismatches,
 * and safely expires all pending entries on session detach or provider reload/dispose.
 */
import { conductableError, type ConductableErrorV1 } from '@conductable/api-v1/common'
import type { PendingRequest, RequestDecisionV1, SessionRef } from '@conductable/api-v1/session'
import type {
  DshApprovalOutcome,
  DshApprovalRequest,
  DshUserQuestionAnswer,
  DshUserQuestionRequest,
} from '../infra/dsh-host-port.js'
import { computeActionDigest, nowIso } from './action-digest.js'

type SettlementCallback =
  | { readonly kind: 'approval'; readonly resolve: (outcome: DshApprovalOutcome) => void }
  | { readonly kind: 'question'; readonly resolve: (answer: DshUserQuestionAnswer) => void }

interface TrackedRequest {
  readonly request: PendingRequest
  readonly callback: SettlementCallback
}

/** Result of attempting to resolve a tracked volatile native request. */
export type ResolveRequestResult =
  | { readonly ok: true; readonly request: PendingRequest }
  | { readonly ok: false; readonly error: ConductableErrorV1 }

/** Tracks live DSH approval and user-question waterfall promises with digest/generation fencing. */
export class PendingRequestTracker {
  private counter = 0
  private readonly entries = new Map<string, TrackedRequest>()

  /** Registers an incoming DSH approval waterfall and returns its `PendingRequest` + promise. */
  openApproval(
    sessionRef: SessionRef,
    generation: number,
    req: DshApprovalRequest,
    onExpired: (closed: PendingRequest) => void,
  ): { readonly pending: PendingRequest; readonly promise: Promise<DshApprovalOutcome> } {
    const nativeRequestId = `dsh-appr-${generation}-${++this.counter}`
    const detail = {
      toolName: req.toolName,
      ...(req.callId !== undefined ? { callId: req.callId } : {}),
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
    }
    const pending: PendingRequest = {
      nativeRequestId,
      sessionRef,
      kind: 'approval',
      status: 'pending',
      actionDigest: computeActionDigest('approval', detail),
      summary: req.reason ?? `Approve tool "${req.toolName}"`,
      generation,
      createdAt: nowIso(),
      detail,
    }
    const promise = new Promise<DshApprovalOutcome>((resolve) => {
      this.entries.set(nativeRequestId, { request: pending, callback: { kind: 'approval', resolve } })
      req.signal?.addEventListener(
        'abort',
        () => {
          if (!this.entries.delete(nativeRequestId)) return
          resolve('cancelled')
          onExpired({ ...pending, status: 'expired' })
        },
        { once: true },
      )
    })
    return { pending, promise }
  }

  /** Registers an incoming DSH user-question waterfall and returns its `PendingRequest` + promise. */
  openQuestion(
    sessionRef: SessionRef,
    generation: number,
    req: DshUserQuestionRequest,
    onExpired: (closed: PendingRequest) => void,
  ): { readonly pending: PendingRequest; readonly promise: Promise<DshUserQuestionAnswer> } {
    const nativeRequestId = `dsh-q-${generation}-${++this.counter}`
    const detail = {
      questions: req.questions.map((q) => ({ id: q.id, question: q.question })),
    }
    const pending: PendingRequest = {
      nativeRequestId,
      sessionRef,
      kind: 'question',
      status: 'pending',
      actionDigest: computeActionDigest('question', detail),
      summary: req.questions[0]?.question ?? 'Answer user question',
      generation,
      createdAt: nowIso(),
      detail,
    }
    const promise = new Promise<DshUserQuestionAnswer>((resolve) => {
      this.entries.set(nativeRequestId, { request: pending, callback: { kind: 'question', resolve } })
      req.signal?.addEventListener(
        'abort',
        () => {
          if (!this.entries.delete(nativeRequestId)) return
          resolve({ answers: [] })
          onExpired({ ...pending, status: 'expired' })
        },
        { once: true },
      )
    })
    return { pending, promise }
  }

  /** Returns all currently pending native requests for `sessionId`. */
  listForSession(sessionId: string): PendingRequest[] {
    const out: PendingRequest[] = []
    for (const entry of this.entries.values()) {
      if (entry.request.sessionRef.id === sessionId) out.push(entry.request)
    }
    return out
  }

  /** Validates `(sessionRef, nativeRequestId, actionDigest, generation)` and settles the live callback. */
  resolve(
    sessionRef: SessionRef,
    nativeRequestId: string,
    actionDigest: string,
    generation: number,
    decision: RequestDecisionV1,
  ): ResolveRequestResult {
    const tracked = this.entries.get(nativeRequestId)
    if (!tracked || tracked.request.sessionRef.id !== sessionRef.id) {
      return { ok: false, error: conductableError('EXPIRED', 'Pending native request not found or already closed') }
    }
    if (tracked.request.generation !== generation) {
      return { ok: false, error: conductableError('EXPIRED', 'Pending native request generation mismatch') }
    }
    if (tracked.request.actionDigest !== actionDigest) {
      return { ok: false, error: conductableError('CONFLICT', 'Pending native request actionDigest mismatch') }
    }
    this.entries.delete(nativeRequestId)
    if (tracked.callback.kind === 'approval') {
      tracked.callback.resolve(decision.action === 'approve' ? 'allowed-once' : 'rejected')
    } else {
      const firstId =
        ((tracked.request.detail?.['questions'] as { id: string }[] | undefined)?.[0]?.id) ?? 'q1'
      tracked.callback.resolve({
        answers: [{ id: firstId, selected: [], ...(decision.answer ? { custom: decision.answer } : {}) }],
      })
    }
    return { ok: true, request: { ...tracked.request, status: 'resolved' } }
  }

  /** Expires all pending requests matching `sessionId` (or every pending request if omitted). */
  expireAll(sessionId?: string): PendingRequest[] {
    const expired: PendingRequest[] = []
    for (const [id, tracked] of Array.from(this.entries.entries())) {
      if (sessionId !== undefined && tracked.request.sessionRef.id !== sessionId) continue
      this.entries.delete(id)
      if (tracked.callback.kind === 'approval') tracked.callback.resolve('cancelled')
      else tracked.callback.resolve({ answers: [] })
      expired.push({ ...tracked.request, status: 'expired' })
    }
    return expired
  }
}
