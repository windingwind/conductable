/**
 * Volatile in-memory pending native request tracker for DSH approvals and user questions.
 *
 * Assigns a fresh cryptographic UUID to every volatile request so a decision from before a
 * provider reload/recreate can never settle a new request (AGENTS.md). Multi-question batches
 * expose one `PendingRequest` per question with its choices and settle only once all items answer.
 */
import { randomUUID } from 'node:crypto'
import { conductableError, nowIsoTimestamp, type ConductableErrorV1 } from '@conductable/api-v1/common'
import type { PendingRequest, RequestDecisionV1, SessionRef } from '@conductable/api-v1/session'
import type {
  DshApprovalOutcome,
  DshApprovalRequest,
  DshUserQuestionAnswer,
  DshUserQuestionRequest,
} from '../infra/dsh-host-port.js'
import { computeActionDigest, extractToolCallArguments } from './action-digest.js'

interface QuestionBatchState {
  readonly itemIds: readonly string[]
  readonly requestIds: readonly string[]
  readonly answers: Map<string, { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }>
  readonly resolve: (answer: DshUserQuestionAnswer) => void
  settled: boolean
}

type TrackedEntry =
  | {
      readonly kind: 'approval'
      readonly request: PendingRequest
      readonly resolve: (outcome: DshApprovalOutcome) => void
    }
  | {
      readonly kind: 'question-item'
      readonly request: PendingRequest
      readonly questionId: string
      readonly choices: readonly string[]
      readonly batch: QuestionBatchState
    }

/** Result of attempting to resolve a tracked volatile native request. */
export type ResolveRequestResult =
  | { readonly ok: true; readonly request: PendingRequest }
  | { readonly ok: false; readonly error: ConductableErrorV1 }

/** Tracks live DSH approval and user-question waterfall promises with UUID + digest/generation fencing. */
export class PendingRequestTracker {
  private readonly entries = new Map<string, TrackedEntry>()

  /** Registers an incoming DSH approval waterfall and returns its `PendingRequest` + promise. */
  async openApproval(
    sessionRef: SessionRef,
    generation: number,
    req: DshApprovalRequest,
    onExpired: (closed: PendingRequest) => void,
  ): Promise<{ readonly pending: PendingRequest; readonly promise: Promise<DshApprovalOutcome> }> {
    const nativeRequestId = `dsh-appr-${randomUUID()}`
    const toolArguments =
      req.arguments !== undefined
        ? req.arguments
        : extractToolCallArguments(req.agent.session.snapshotEvents(), req.callId)
    const detail = {
      toolName: req.toolName,
      ...(req.callId !== undefined ? { callId: req.callId } : {}),
      ...(toolArguments !== undefined ? { arguments: toolArguments } : {}),
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
    }
    const actionDigest = await computeActionDigest('approval', detail)
    const pending: PendingRequest = {
      nativeRequestId,
      sessionRef,
      kind: 'approval',
      status: 'pending',
      actionDigest,
      summary: req.reason ?? `Approve tool "${req.toolName}"`,
      generation,
      createdAt: nowIsoTimestamp(),
      detail,
    }
    if (req.signal?.aborted) {
      const expired: PendingRequest = { ...pending, status: 'expired' }
      onExpired(expired)
      return { pending: expired, promise: Promise.resolve('cancelled') }
    }
    const promise = new Promise<DshApprovalOutcome>((resolve) => {
      this.entries.set(nativeRequestId, { kind: 'approval', request: pending, resolve })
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

  /** Registers a DSH user-question batch as one `PendingRequest` per question, preserving all choices. */
  async openQuestion(
    sessionRef: SessionRef,
    generation: number,
    req: DshUserQuestionRequest,
    onExpired: (closed: PendingRequest) => void,
  ): Promise<{ readonly pending: readonly PendingRequest[]; readonly promise: Promise<DshUserQuestionAnswer> }> {
    const prepared: {
      readonly nativeRequestId: string
      readonly questionId: string
      readonly choices: readonly string[]
      readonly pending: PendingRequest
    }[] = []
    for (const item of req.questions) {
      const nativeRequestId = `dsh-q-${randomUUID()}`
      const choices = (item.options ?? []).map((o) => o.label)
      const detail = { questionId: item.id, question: item.question, choices }
      const actionDigest = await computeActionDigest('question', detail)
      prepared.push({
        nativeRequestId,
        questionId: item.id,
        choices,
        pending: {
          nativeRequestId,
          sessionRef,
          kind: 'question',
          status: 'pending',
          actionDigest,
          summary: item.question,
          generation,
          createdAt: nowIsoTimestamp(),
          detail,
        },
      })
    }
    if (req.signal?.aborted) {
      const expiredList = prepared.map((p) => ({ ...p.pending, status: 'expired' as const }))
      for (const expired of expiredList) onExpired(expired)
      return { pending: expiredList, promise: Promise.resolve({ answers: [] }) }
    }
    const pendingList: PendingRequest[] = []
    const itemIds = req.questions.map((q) => q.id)
    const requestIds: string[] = []
    const promise = new Promise<DshUserQuestionAnswer>((resolve) => {
      const batch: QuestionBatchState = {
        itemIds,
        requestIds,
        answers: new Map(),
        resolve,
        settled: false,
      }
      for (const entry of prepared) {
        requestIds.push(entry.nativeRequestId)
        pendingList.push(entry.pending)
        this.entries.set(entry.nativeRequestId, {
          kind: 'question-item',
          request: entry.pending,
          questionId: entry.questionId,
          choices: entry.choices,
          batch,
        })
      }
      if (req.questions.length === 0) {
        batch.settled = true
        resolve({ answers: [] })
        return
      }
      req.signal?.addEventListener(
        'abort',
        () => {
          this.expireBatch(batch, onExpired)
        },
        { once: true },
      )
    })
    return { pending: pendingList, promise }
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
    if (tracked.kind === 'approval') {
      tracked.resolve(decision.action === 'approve' ? 'allowed-once' : 'rejected')
    } else {
      this.recordQuestionAnswer(tracked, decision)
    }
    return { ok: true, request: { ...tracked.request, status: 'resolved' } }
  }

  /** Expires a single tracked native request (or its question batch) without disturbing sibling requests in the same session. */
  expire(nativeRequestId: string): PendingRequest | undefined {
    const tracked = this.entries.get(nativeRequestId)
    if (!tracked) return undefined
    if (tracked.kind === 'approval') {
      this.entries.delete(nativeRequestId)
      tracked.resolve('cancelled')
      return { ...tracked.request, status: 'expired' }
    }
    for (const id of tracked.batch.requestIds) {
      this.entries.delete(id)
    }
    if (!tracked.batch.settled) {
      tracked.batch.settled = true
      tracked.batch.resolve({ answers: [] })
    }
    return { ...tracked.request, status: 'expired' }
  }

  /** Expires all pending requests matching `sessionId` (or every pending request if omitted). */
  expireAll(sessionId?: string): PendingRequest[] {
    const expired: PendingRequest[] = []
    const settledBatches = new Set<QuestionBatchState>()
    for (const [id, tracked] of Array.from(this.entries.entries())) {
      if (sessionId !== undefined && tracked.request.sessionRef.id !== sessionId) continue
      this.entries.delete(id)
      if (tracked.kind === 'approval') {
        tracked.resolve('cancelled')
      } else if (!tracked.batch.settled && !settledBatches.has(tracked.batch)) {
        tracked.batch.settled = true
        settledBatches.add(tracked.batch)
        tracked.batch.resolve({ answers: [] })
      }
      expired.push({ ...tracked.request, status: 'expired' })
    }
    return expired
  }

  private recordQuestionAnswer(
    entry: Extract<TrackedEntry, { kind: 'question-item' }>,
    decision: RequestDecisionV1,
  ): void {
    const answerText = decision.answer ?? ''
    const matchedChoice = entry.choices.includes(answerText)
    entry.batch.answers.set(entry.questionId, {
      id: entry.questionId,
      selected: matchedChoice ? [answerText] : [],
      ...(!matchedChoice && answerText.length > 0 ? { custom: answerText } : {}),
    })
    if (entry.batch.settled || entry.batch.answers.size < entry.batch.itemIds.length) return
    entry.batch.settled = true
    const ordered = entry.batch.itemIds.map(
      (id) => entry.batch.answers.get(id) ?? { id, selected: [] },
    )
    entry.batch.resolve({ answers: ordered })
  }

  private expireBatch(batch: QuestionBatchState, onExpired: (closed: PendingRequest) => void): void {
    if (batch.settled) return
    batch.settled = true
    const expiredItems: PendingRequest[] = []
    for (const reqId of batch.requestIds) {
      const entry = this.entries.get(reqId)
      if (!entry) continue
      this.entries.delete(reqId)
      expiredItems.push({ ...entry.request, status: 'expired' })
    }
    batch.resolve({ answers: [] })
    for (const closed of expiredItems) onExpired(closed)
  }
}
