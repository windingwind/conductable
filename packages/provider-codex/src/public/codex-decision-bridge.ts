/**
 * Codex-provider side of the ADR-0011 Decision flow (`@conductable/api-v1/coordination` +
 * `@conductable/api-v1/session`, R05 `DEC-01..03`).
 *
 * Maps Codex native approval/question requests (`request.opened`) into idempotent
 * `requestDecision` commands, tracks native request closure/disconnect/restart fencing
 * scoped strictly to one Codex `providerInstanceId`, and (when an approver-bound apply
 * resolver is supplied) applies `applyState === 'pending'` decided outcomes back to the
 * pending Codex turn idempotently using the canonical `apply_v1_<decisionId>_r<revision>`
 * key fenced by immutable payload fingerprint, revision, generation, and digest.
 */
import {
  asRequestId,
  conductableError,
  fail,
  isIsoTimestamp,
  nowIsoTimestamp,
  ok,
  toIsoTimestamp,
  type CommandReceiptV1,
  type Disposer,
  type IsoTimestamp,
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
export interface CodexApplyDispatchResult {
  /** Settlement state reported by the session ledger (`completed`, `reserved`/`dispatched`, `in-doubt`, or `failed`). */
  readonly state: SessionCommandReceiptV1['state']
  /** Optional underlying provider/session command receipt. */
  readonly receipt?: CommandReceiptV1
}

/** Narrow session port for subscribing to Codex session events and dispatching bound `resolveRequest`. */
export interface CodexDecisionSessionPort {
  /** Subscribes to runtime session events (`request.opened`, `request.closed`, `provider.connectivity`). */
  subscribe(listener: (event: RuntimeEventV1) => void): Disposer
  /** Dispatches a bound `resolveRequest` back to the target Codex session. */
  resolveRequest(input: {
    readonly sessionRef: SessionRef
    readonly requestId: RequestId
    readonly nativeRequestId: string
    readonly actionDigest: string
    readonly generation: number
    readonly decision: RequestDecisionV1
  }): Promise<ResultV1<CodexApplyDispatchResult>>
}

/** Narrow apply-only port bound to the approving participant's authority (`BoundClientV1.session`). */
export type CodexApproverApplyPort = Pick<CodexDecisionSessionPort, 'resolveRequest'>

/** Narrow coordination client port consumed by the Codex decision bridge. */
export type CodexDecisionCoordinationPort = Pick<
  CoordinationClientV1,
  'query' | 'command' | 'subscribeDecisions'
>

/** Outcome returned when applying a durable `DecisionV1` back to a pending Codex turn. */
export interface CodexDecisionApplyOutcome {
  /** Confirmed completion (`applied`), unconfirmed dispatch (`pending`), uncertain (`in-doubt`), duplicate (`replayed`), or refused (`skipped`). */
  readonly kind: 'applied' | 'pending' | 'in-doubt' | 'replayed' | 'skipped'
  /** Optional human-readable reason when skipped or pending/in-doubt. */
  readonly reason?: string
  /** Underlying command receipt when available. */
  readonly receipt?: CommandReceiptV1
}

/** Options for mapping a Codex `PendingRequest` into `RequestDecisionInputV1`. */
export interface MapCodexRequestOptions {
  /** Organization scope governing authorization and escalation routing. */
  readonly scopeId: ScopeId
  /** Returns a deterministic RFC 3339 expiration deadline for `pending` when `pending.expiresAt` is absent. */
  readonly defaultExpiresAt: (pending: PendingRequest) => IsoTimestamp
  /** Optional domain extractor for multi-human routing (defaults to `toolName` or `method`). */
  readonly resolveDomain?: (pending: PendingRequest) => string | undefined
}

/** Configuration options for `createCodexDecisionBridge`. */
export interface CodexDecisionBridgeOptions extends MapCodexRequestOptions {
  /** Target Codex provider instance ID; foreign-provider events and Decisions are ignored. */
  readonly providerInstanceId: ProviderInstanceId
  /** Bound coordination client (or test fake) owning durable Decisions. */
  readonly coordination: CodexDecisionCoordinationPort
  /** Session event subscription source (`BoundClientV1.session` adapted via `adaptSessionClientToDecisionSessionPort`). */
  readonly session: Pick<CodexDecisionSessionPort, 'subscribe'>
  /**
   * Optional approver-bound apply resolver returning the approving principal's session port.
   * When omitted, the bridge performs intake + native-close fencing only and leaves apply
   * dispatch to `@conductable/coordination`'s approver-bound outbox (ADR-0011 §§2, 4, 5).
   */
  readonly resolveApproverApplyPort?: (
    decision: DecisionV1,
  ) => Promise<ResultV1<CodexApproverApplyPort>> | ResultV1<CodexApproverApplyPort>
  /** Optional clock returning ISO-8601 timestamps; defaults to `nowIsoTimestamp`. */
  readonly now?: () => IsoTimestamp
  /** Optional callback for non-fatal intake/apply errors (both thrown errors and failed `ResultV1`s). */
  readonly onError?: (phase: 'intake' | 'apply', err: unknown) => void
}

/** Lifecycle handle for an active Codex-to-Decision bridge. */
export interface CodexDecisionBridge {
  /** Opens or idempotently correlates a durable Decision for a Codex `PendingRequest`. */
  requestDecisionForPending(pending: PendingRequest): Promise<ResultV1<DecisionV1>>
  /** Applies a decided `DecisionV1` back to the pending Codex turn, idempotently and fenced by revision. */
  applyDecision(decision: DecisionV1): Promise<ResultV1<CodexDecisionApplyOutcome>>
  /** Unsubscribes all listeners and clears in-memory fencing state. */
  dispose(): void
}

function nativeRequestKey(sessionId: string, generation: number, nativeRequestId: string): string {
  return `${sessionId}::g${generation}::${nativeRequestId}`
}

function decisionApplyFingerprint(decision: DecisionV1): string {
  return JSON.stringify([
    decision.target.providerInstanceId,
    decision.target.id,
    decision.nativeRequestId,
    decision.sessionGeneration,
    decision.actionDigest,
    decision.status,
    decision.decision ?? null,
  ])
}

/** Computes a deterministic idempotency `RequestId` for opening a Decision from a Codex pending request. */
export function deterministicCodexRequestDecisionId(pending: PendingRequest): RequestId {
  return asRequestId(
    `codex-decision-req:${pending.sessionRef.id}:g${pending.generation}:${pending.nativeRequestId}`,
  )
}

/**
 * Computes the canonical revision-fenced `RequestId` matching `@conductable/coordination`'s
 * `deterministicApplyRequestId(decisionId, revision)` so concurrent apply paths deduplicate.
 */
export function deterministicCodexApplyRequestId(decisionId: DecisionId, revision: number): RequestId {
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
  const method = detail['method']
  if (typeof method === 'string' && method.trim().length > 0) return method.trim()
  return undefined
}

/** Maps a Codex `PendingRequest` into an identity-free `RequestDecisionInputV1`. */
export function mapCodexPendingRequestToDecisionInput(
  pending: PendingRequest,
  options: MapCodexRequestOptions,
): RequestDecisionInputV1 {
  const domain = options.resolveDomain ? options.resolveDomain(pending) : deriveDefaultDomain(pending)
  return {
    requestId: deterministicCodexRequestDecisionId(pending),
    target: pending.sessionRef,
    nativeRequestId: pending.nativeRequestId,
    actionDigest: pending.actionDigest,
    sessionGeneration: pending.generation,
    scopeId: options.scopeId,
    ...(domain !== undefined ? { domain } : {}),
    expiresAt: pending.expiresAt ?? options.defaultExpiresAt(pending),
  }
}

/** Adapts a bound `SessionClientV1` (filtered to `providerInstanceId`) to `CodexDecisionSessionPort`. */
export function adaptSessionClientToDecisionSessionPort(
  session: SessionClientV1,
  providerInstanceId: ProviderInstanceId,
): CodexDecisionSessionPort {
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
          status: state === 'completed' ? 'accepted' : state === 'in-doubt' ? 'in-doubt' : 'accepted',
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

function snapshotDecisionForApply(decision: DecisionV1): DecisionV1 {
  return {
    ...decision,
    target: { ...decision.target },
    ...(decision.decision !== undefined ? { decision: { ...decision.decision } } : {}),
  }
}

function validatePayloadConsistency(
  decision: DecisionV1,
): { readonly ok: true; readonly payload: RequestDecisionV1 } | { readonly ok: false; readonly reason: string; readonly conflict: boolean } {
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

function validateDecisionForApply(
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
    return { ok: false, reason: 'Native Codex request is already closed or expired across restart' }
  }
  return { ok: true, payload: payloadCheck.payload }
}

interface CachedApplyEntry {
  readonly fingerprint: string
  readonly outcome: CodexDecisionApplyOutcome
}

interface InFlightApplyEntry {
  readonly fingerprint: string
  readonly promise: Promise<ResultV1<CodexDecisionApplyOutcome>>
}

function mapDispatchResultToOutcome(dispatch: CodexApplyDispatchResult): CodexDecisionApplyOutcome {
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

/** Creates an idempotent, revision- and fingerprint-fenced Codex-to-Decision bridge over public v1 ports. */
export function createCodexDecisionBridge(options: CodexDecisionBridgeOptions): CodexDecisionBridge {
  const now = options.now ?? nowIsoTimestamp
  const closedNativeKeys = new Set<string>()
  const openNativeKeys = new Set<string>()
  const inFlightIntake = new Map<string, Promise<ResultV1<DecisionV1>>>()
  const highestRevisionByDecision = new Map<DecisionId, number>()
  const appliedByRevision = new Map<string, CachedApplyEntry>()
  const inFlightApplies = new Map<string, InFlightApplyEntry>()
  let disposed = false

  const requestDecisionForPending = (pending: PendingRequest): Promise<ResultV1<DecisionV1>> => {
    if (pending.sessionRef.providerInstanceId !== options.providerInstanceId) {
      return Promise.resolve(
        fail(conductableError('INVALID', 'Pending request does not belong to this Codex provider')),
      )
    }
    const key = nativeRequestKey(pending.sessionRef.id, pending.generation, pending.nativeRequestId)
    const existing = inFlightIntake.get(key)
    if (existing) return existing

    const input = mapCodexPendingRequestToDecisionInput(pending, options)
    const promise = options.coordination
      .command('requestDecision', input)
      .then((res) => (res.ok ? ok(res.value.decision) : res))
      .finally(() => {
        if (inFlightIntake.get(key) === promise) inFlightIntake.delete(key)
      })
    inFlightIntake.set(key, promise)
    return promise
  }

  const runApply = async (
    decision: DecisionV1,
    fingerprint: string,
  ): Promise<ResultV1<CodexDecisionApplyOutcome>> => {
    if (disposed) return fail(conductableError('UNAVAILABLE', 'Codex decision bridge is disposed'))
    if (!options.resolveApproverApplyPort) {
      return ok({ kind: 'skipped', reason: 'Apply delegated to coordination approver-bound outbox' })
    }

    const revKey = `${decision.id}::r${decision.revision}`
    const cached = appliedByRevision.get(revKey)
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        return fail(conductableError('CONFLICT', 'Decision payload or binding changed for already-dispatched revision'))
      }
      if (cached.outcome.kind === 'applied') return ok({ ...cached.outcome, kind: 'replayed' })
      return ok(cached.outcome)
    }

    const check = validateDecisionForApply(
      decision,
      options.providerInstanceId,
      now(),
      closedNativeKeys,
      highestRevisionByDecision,
    )
    if (!check.ok) {
      return check.conflict
        ? fail(conductableError('CONFLICT', check.reason))
        : ok({ kind: 'skipped', reason: check.reason })
    }

    const approverPortRes = await options.resolveApproverApplyPort(decision)
    if (!approverPortRes.ok) return approverPortRes

    // Re-check disposal, deadline, native closure, and monotonic revision after async approver lookup.
    if (disposed) return fail(conductableError('UNAVAILABLE', 'Codex decision bridge is disposed'))
    const postAwaitCheck = validateDecisionForApply(
      decision,
      options.providerInstanceId,
      now(),
      closedNativeKeys,
      highestRevisionByDecision,
    )
    if (!postAwaitCheck.ok) {
      return postAwaitCheck.conflict
        ? fail(conductableError('CONFLICT', postAwaitCheck.reason))
        : ok({ kind: 'skipped', reason: postAwaitCheck.reason })
    }

    const prevMax = highestRevisionByDecision.get(decision.id) ?? 0
    highestRevisionByDecision.set(decision.id, Math.max(prevMax, decision.revision))
    const res = await approverPortRes.value.resolveRequest({
      sessionRef: decision.target,
      requestId: deterministicCodexApplyRequestId(decision.id, decision.revision),
      nativeRequestId: decision.nativeRequestId,
      actionDigest: decision.actionDigest,
      generation: decision.sessionGeneration,
      decision: postAwaitCheck.payload,
    })
    if (!res.ok) {
      if (res.error.code === 'IN_DOUBT') {
        const inDoubtOutcome: CodexDecisionApplyOutcome = {
          kind: 'in-doubt',
          reason: 'Apply returned IN_DOUBT error; reconcile via commandStatus without blind resend',
        }
        appliedByRevision.set(revKey, { fingerprint, outcome: inDoubtOutcome })
        return ok(inDoubtOutcome)
      }
      return res
    }
    const outcome = mapDispatchResultToOutcome(res.value)
    appliedByRevision.set(revKey, { fingerprint, outcome })
    return ok(outcome)
  }

  const applyDecision = (decision: DecisionV1): Promise<ResultV1<CodexDecisionApplyOutcome>> => {
    const snap = snapshotDecisionForApply(decision)
    const revKey = `${snap.id}::r${snap.revision}`
    const fingerprint = decisionApplyFingerprint(snap)
    const existing = inFlightApplies.get(revKey)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve(
          fail(conductableError('CONFLICT', 'Concurrent apply mismatch for same decision revision')),
        )
      }
      return existing.promise
    }

    const promise = runApply(snap, fingerprint).finally(() => {
      if (inFlightApplies.get(revKey)?.promise === promise) inFlightApplies.delete(revKey)
    })
    inFlightApplies.set(revKey, { fingerprint, promise })
    return promise
  }

  const disposeSession = options.session.subscribe((event) => {
    if (disposed) return
    if (event.kind === 'request.opened') {
      if (event.request.sessionRef.providerInstanceId !== options.providerInstanceId) return
      if (event.request.kind !== 'approval' && event.request.kind !== 'question') return
      const key = nativeRequestKey(
        event.request.sessionRef.id,
        event.request.generation,
        event.request.nativeRequestId,
      )
      openNativeKeys.add(key)
      void requestDecisionForPending(event.request)
        .then((res) => {
          if (!res.ok) options.onError?.('intake', res.error)
        })
        .catch((err) => options.onError?.('intake', err))
      return
    }
    if (event.kind === 'request.closed') {
      if (event.sessionRef.providerInstanceId !== options.providerInstanceId) return
      const key = nativeRequestKey(event.sessionRef.id, event.requestGeneration, event.nativeRequestId)
      openNativeKeys.delete(key)
      closedNativeKeys.add(key)
      return
    }
    if (
      (event.kind === 'provider.connectivity' && event.connectivity === 'disconnected') ||
      event.kind === 'provider.resyncRequired'
    ) {
      if (event.providerInstanceId !== options.providerInstanceId) return
      // Volatile native requests do not survive App Server disconnect/restart (ADR-0011 §4).
      for (const key of openNativeKeys) closedNativeKeys.add(key)
      openNativeKeys.clear()
    }
  })

  const disposeCoordination = options.resolveApproverApplyPort
    ? options.coordination.subscribeDecisions(
        { scopeId: options.scopeId, kinds: ['decision.decided'] },
        (event) => {
          if (disposed || event.kind !== 'decision.decided') return
          void options.coordination
            .query('getDecision', { decisionId: event.decisionId })
            .then((res) => {
              if (!res.ok) {
                options.onError?.('apply', res.error)
                return undefined
              }
              return applyDecision(res.value).then((applyRes) => {
                if (!applyRes.ok) options.onError?.('apply', applyRes.error)
              })
            })
            .catch((err) => options.onError?.('apply', err))
        },
      )
    : () => {}

  return {
    requestDecisionForPending,
    applyDecision,
    dispose() {
      if (disposed) return
      disposed = true
      disposeSession()
      disposeCoordination()
      inFlightIntake.clear()
      inFlightApplies.clear()
    },
  }
}
