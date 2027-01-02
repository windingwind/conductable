/**
 * Pure mapping, validation, fingerprinting, and `SessionClientV1` adapter helpers for the
 * DSH ADR-0011 Decision bridge (`dsh-decision-bridge.ts`, R05 `DEC-03`).
 */
import {
  asRequestId,
  canonicalJson,
  conductableError,
  fail,
  isIsoTimestamp,
  ok,
  toIsoTimestamp,
  type CommandReceiptV1,
  type Disposer,
  type IsoTimestamp,
  type JsonValue,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import type {
  CoordinationClientV1,
  DecisionId,
  DecisionV1,
  RequestDecisionInputV1,
} from '@conductable/api-v1/coordination'
import type { ScopeId } from '@conductable/api-v1/organization'
import type {
  PendingRequest,
  ProviderInstanceId,
  RequestDecisionV1,
  RuntimeEventV1,
  SessionClientV1,
  SessionCommandReceiptV1,
  SessionRef,
} from '@conductable/api-v1/session'

/** Result of dispatching a bound `resolveRequest` through `SessionClientV1` or a test adapter. */
export interface DshApplyDispatchResult {
  /** Settlement state reported by the session ledger (`completed`, `reserved`/`dispatched`, `in-doubt`, or `failed`). */
  readonly state: SessionCommandReceiptV1['state']
  /** Optional underlying provider/session command receipt. */
  readonly receipt?: CommandReceiptV1
}

/** Narrow session port for subscribing to DSH session events and dispatching bound `resolveRequest`. */
export interface DshDecisionSessionPort {
  /** Subscribes to runtime session events (`request.opened`, `request.closed`, `provider.connectivity`). */
  subscribe(listener: (event: RuntimeEventV1) => void): Disposer
  /** Dispatches a bound `resolveRequest` back to the target DSH session. */
  resolveRequest(input: {
    readonly sessionRef: SessionRef
    readonly requestId: RequestId
    readonly nativeRequestId: string
    readonly actionDigest: string
    readonly generation: number
    readonly decision: RequestDecisionV1
  }): Promise<ResultV1<DshApplyDispatchResult>>
}

/** Narrow apply-only port bound to the approving participant's authority (`BoundClientV1.session`). */
export type DshApproverApplyPort = Pick<DshDecisionSessionPort, 'resolveRequest'>

/** Narrow coordination client port consumed by the DSH decision bridge. */
export type DshDecisionCoordinationPort = Pick<
  CoordinationClientV1,
  'query' | 'command' | 'subscribeDecisions'
>

/** Outcome returned when applying a durable `DecisionV1` back to a pending DSH approval/question. */
export interface DshDecisionApplyOutcome {
  /** Confirmed completion (`applied`), unconfirmed dispatch (`pending`), uncertain (`in-doubt`), duplicate (`replayed`), or refused (`skipped`). */
  readonly kind: 'applied' | 'pending' | 'in-doubt' | 'replayed' | 'skipped'
  /** Optional human-readable reason when skipped or pending/in-doubt. */
  readonly reason?: string
  /** Underlying command receipt when available. */
  readonly receipt?: CommandReceiptV1
}

/** Options for mapping a DSH `PendingRequest` into `RequestDecisionInputV1`. */
export interface MapDshRequestOptions {
  /** Organization scope governing authorization and escalation routing. */
  readonly scopeId: ScopeId
  /** Returns a deterministic RFC 3339 expiration deadline for `pending` when `pending.expiresAt` is absent. */
  readonly defaultExpiresAt: (pending: PendingRequest) => IsoTimestamp
  /** Optional domain extractor for multi-human routing (defaults to `toolName` or `questionId`). */
  readonly resolveDomain?: (pending: PendingRequest) => string | undefined
}

/** Builds a collision-free key for a native DSH request within one session generation. */
export function nativeRequestKey(sessionId: string, generation: number, nativeRequestId: string): string {
  return `${sessionId}::g${generation}::${nativeRequestId}`
}

/** Builds an immutable RFC 8785 fingerprint of the Decision fields governing native apply binding. */
export function decisionApplyFingerprint(decision: DecisionV1): string {
  const res = decision.decision
  const decisionJson: JsonValue =
    res === undefined
      ? null
      : ({
          action: res.action,
          ...(res.answer !== undefined ? { answer: res.answer } : {}),
          ...(res.reason !== undefined ? { reason: res.reason } : {}),
          ...(res.decisionId !== undefined ? { decisionId: res.decisionId } : {}),
        } as JsonValue)
  return canonicalJson([
    decision.target.providerInstanceId,
    decision.target.id,
    decision.nativeRequestId,
    decision.sessionGeneration,
    decision.actionDigest,
    decision.status,
    decisionJson,
  ])
}

/** Clones caller-owned `target` and `decision` objects so mid-await mutation cannot alter dispatch. */
export function snapshotDecisionForApply(decision: DecisionV1): DecisionV1 {
  return {
    ...decision,
    target: { ...decision.target },
    ...(decision.decision !== undefined ? { decision: { ...decision.decision } } : {}),
  }
}

/** Clones caller-owned `sessionRef` and `detail` on `PendingRequest` before intake validation/scheduling. */
export function snapshotPendingForIntake(pending: PendingRequest): PendingRequest {
  return {
    ...pending,
    sessionRef: { ...pending.sessionRef },
    ...(pending.detail !== undefined ? { detail: { ...pending.detail } } : {}),
  }
}

/** Computes a deterministic idempotency `RequestId` for opening a Decision from a DSH pending request. */
export function deterministicDshRequestDecisionId(pending: PendingRequest): RequestId {
  return asRequestId(
    `dsh-decision-req:${pending.sessionRef.id}:g${pending.generation}:${pending.nativeRequestId}`,
  )
}

/**
 * Computes the canonical revision-fenced `RequestId` matching `@conductable/coordination`'s
 * `deterministicApplyRequestId(decisionId, revision)` so concurrent apply paths deduplicate.
 */
export function deterministicDshApplyRequestId(decisionId: DecisionId, revision: number): RequestId {
  return asRequestId(`apply_v1_${decisionId}_r${revision}`)
}

/** Derives a deterministic `IsoTimestamp` deadline from `pending.createdAt` + `ttlMs` (default 5 min). */
export function deriveStableExpiresAt(pending: PendingRequest, ttlMs = 300_000): IsoTimestamp {
  const createdMs = Date.parse(pending.createdAt)
  const baseMs = Number.isNaN(createdMs) ? Date.now() : createdMs
  return toIsoTimestamp(baseMs + ttlMs)
}

function deriveDefaultDomain(pending: PendingRequest): string | undefined {
  const detail = pending.detail
  if (!detail) return undefined
  const toolName = detail['toolName']
  if (typeof toolName === 'string' && toolName.trim().length > 0) return toolName.trim()
  const questionId = detail['questionId']
  if (typeof questionId === 'string' && questionId.trim().length > 0) return questionId.trim()
  return undefined
}

/** Maps a DSH `PendingRequest` into an identity-free `RequestDecisionInputV1`. */
export function mapDshPendingRequestToDecisionInput(
  pending: PendingRequest,
  options: MapDshRequestOptions,
): RequestDecisionInputV1 {
  const domain = options.resolveDomain ? options.resolveDomain(pending) : deriveDefaultDomain(pending)
  return {
    requestId: deterministicDshRequestDecisionId(pending),
    target: pending.sessionRef,
    nativeRequestId: pending.nativeRequestId,
    actionDigest: pending.actionDigest,
    sessionGeneration: pending.generation,
    scopeId: options.scopeId,
    ...(domain !== undefined ? { domain } : {}),
    expiresAt: pending.expiresAt ?? options.defaultExpiresAt(pending),
  }
}

/** Adapts a bound `SessionClientV1` (filtered to `providerInstanceId`) to `DshDecisionSessionPort`. */
export function adaptSessionClientToDecisionSessionPort(
  session: SessionClientV1,
  providerInstanceId: ProviderInstanceId,
): DshDecisionSessionPort {
  return {
    subscribe: (listener) =>
      session.subscribe(
        {
          providerInstanceId,
          kinds: ['request.opened', 'request.closed', 'provider.connectivity', 'provider.resyncRequired'],
        },
        listener,
      ),
    async resolveRequest(input) {
      const res = await session.command('resolveRequest', {
        sessionId: input.sessionRef.id,
        requestId: input.requestId,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        generation: input.generation,
        decision: input.decision,
      })
      if (!res.ok) return res
      const state = res.value.state
      if (state === 'failed') {
        return fail(res.value.error ?? conductableError('CONFLICT', 'resolveRequest failed'))
      }
      return ok({
        state,
        receipt: {
          requestId: input.requestId,
          status: state === 'in-doubt' ? 'in-doubt' : 'accepted',
          ...(res.value.error ? { error: res.value.error } : {}),
        },
      })
    },
  }
}

function isExpiredTimestamp(nowIso: IsoTimestamp, expiresAt: IsoTimestamp): boolean {
  if (!isIsoTimestamp(nowIso) || !isIsoTimestamp(expiresAt)) return true
  const nowMs = Date.parse(nowIso)
  const expMs = Date.parse(expiresAt)
  return Number.isNaN(nowMs) || Number.isNaN(expMs) || nowMs >= expMs
}

function validatePayloadConsistency(
  decision: DecisionV1,
):
  | { readonly ok: true; readonly payload: RequestDecisionV1 }
  | { readonly ok: false; readonly reason: string; readonly conflict: boolean } {
  const payload = decision.decision
  if (!payload) return { ok: false, reason: 'Decision has no RequestDecisionV1 payload', conflict: false }
  if (payload.decisionId !== undefined && payload.decisionId !== decision.id) {
    return { ok: false, reason: 'Nested decisionId does not match DecisionV1.id', conflict: true }
  }
  if (decision.status === 'denied' && payload.action !== 'deny') {
    return { ok: false, reason: `Denied decision cannot carry action '${payload.action}'`, conflict: true }
  }
  if (decision.status === 'approved' && payload.action !== 'approve' && payload.action !== 'answer') {
    return { ok: false, reason: `Approved decision cannot carry action '${payload.action}'`, conflict: true }
  }
  if (payload.action === 'answer' && typeof payload.answer !== 'string') {
    return { ok: false, reason: 'Question answer action requires a string answer', conflict: true }
  }
  return { ok: true, payload }
}

/** Validates provider ownership, status/applyState, payload consistency, expiry, monotonic revision, and native liveness. */
export function validateDecisionForApply(
  decision: DecisionV1,
  providerInstanceId: ProviderInstanceId,
  nowIso: IsoTimestamp,
  closedNativeKeys: ReadonlySet<string>,
  highestRevisionByDecision: ReadonlyMap<DecisionId, number>,
):
  | { readonly ok: true; readonly payload: RequestDecisionV1 }
  | { readonly ok: false; readonly reason: string; readonly conflict?: boolean } {
  if (decision.target.providerInstanceId !== providerInstanceId) {
    return { ok: false, reason: `Decision targets foreign provider '${decision.target.providerInstanceId}'` }
  }
  if (decision.status !== 'approved' && decision.status !== 'denied') {
    return { ok: false, reason: `Decision status '${decision.status}' is not applicable (never auto-approve)` }
  }
  if (decision.applyState !== 'pending') {
    return {
      ok: false,
      reason: `Decision applyState '${decision.applyState}' is not pending; refusing apply`,
    }
  }
  const payloadCheck = validatePayloadConsistency(decision)
  if (!payloadCheck.ok) return payloadCheck
  if (isExpiredTimestamp(nowIso, decision.expiresAt)) {
    return { ok: false, reason: 'Decision has expired; refusing to apply' }
  }
  const prevRev = highestRevisionByDecision.get(decision.id)
  if (prevRev !== undefined && decision.revision < prevRev) {
    return { ok: false, reason: `Stale decision revision ${decision.revision} < ${prevRev}`, conflict: true }
  }
  const key = nativeRequestKey(decision.target.id, decision.sessionGeneration, decision.nativeRequestId)
  if (closedNativeKeys.has(key)) {
    return { ok: false, reason: 'Native DSH request is already closed or expired across restart' }
  }
  return { ok: true, payload: payloadCheck.payload }
}

/** Translates a non-failed `DshApplyDispatchResult` into a `DshDecisionApplyOutcome`. */
export function mapDispatchResultToOutcome(dispatch: DshApplyDispatchResult): DshDecisionApplyOutcome {
  if (dispatch.state === 'completed') {
    return { kind: 'applied', ...(dispatch.receipt ? { receipt: dispatch.receipt } : {}) }
  }
  if (dispatch.state === 'in-doubt') {
    return {
      kind: 'in-doubt',
      reason: 'Apply outcome is in-doubt; reconcile via commandStatus without blind resend',
      ...(dispatch.receipt ? { receipt: dispatch.receipt } : {}),
    }
  }
  return {
    kind: 'pending',
    reason: `Apply command state is '${dispatch.state}'; await commandStatus completion`,
    ...(dispatch.receipt ? { receipt: dispatch.receipt } : {}),
  }
}
