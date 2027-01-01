/**
 * Codex-provider side of the ADR-0011 Decision flow (`@conductable/api-v1/coordination` +
 * `@conductable/api-v1/session`, R05 `DEC-01..03`).
 *
 * Maps Codex native approval/question requests (`request.opened`) into idempotent
 * `requestDecision` commands, listens for decided outcomes (`decision.decided`), and applies
 * approved/denied decisions back to the pending Codex turn idempotently and fenced by
 * `(decisionId, revision, sessionGeneration, actionDigest)`. Expired, cancelled, pending, or
 * `in-doubt` decisions are never auto-approved, and volatile native approvals never survive a
 * Codex App Server restart.
 */
import {
  asRequestId,
  conductableError,
  fail,
  nowIsoTimestamp,
  ok,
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
  RequestDecisionV1,
  RuntimeEventV1,
  RuntimeProviderV1,
  SessionClientV1,
  SessionRef,
} from '@conductable/api-v1/session'

/** Narrow session port consumed by the Codex decision bridge (adaptable from `RuntimeProviderV1` or `SessionClientV1`). */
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
  }): Promise<ResultV1<CommandReceiptV1>>
}

/** Narrow coordination client port consumed by the Codex decision bridge. */
export type CodexDecisionCoordinationPort = Pick<
  CoordinationClientV1,
  'query' | 'command' | 'subscribeDecisions'
>

/** Outcome returned when applying a durable `DecisionV1` back to a pending Codex turn. */
export interface CodexDecisionApplyOutcome {
  /** Whether a `resolveRequest` was dispatched (`applied`), deduplicated (`replayed`), or refused (`skipped`). */
  readonly kind: 'applied' | 'replayed' | 'skipped'
  /** Optional human-readable reason when skipped or rejected. */
  readonly reason?: string
  /** Underlying command receipt when dispatched. */
  readonly receipt?: CommandReceiptV1
}

/** Options for mapping a Codex `PendingRequest` into `RequestDecisionInputV1`. */
export interface MapCodexRequestOptions {
  /** Organization scope governing authorization and escalation routing. */
  readonly scopeId: ScopeId
  /** Returns the RFC 3339 expiration deadline when `pending.expiresAt` is absent. */
  readonly defaultExpiresAt: () => IsoTimestamp
  /** Optional domain extractor for multi-human routing (defaults to `toolName` or `method`). */
  readonly resolveDomain?: (pending: PendingRequest) => string | undefined
}

/** Configuration options for `createCodexDecisionBridge`. */
export interface CodexDecisionBridgeOptions extends MapCodexRequestOptions {
  /** Bound coordination client (or test fake) owning durable Decisions. */
  readonly coordination: CodexDecisionCoordinationPort
  /** Session port backed by `CodexRuntimeProvider` or `SessionClientV1`. */
  readonly session: CodexDecisionSessionPort
  /** Optional clock returning ISO-8601 timestamps; defaults to `nowIsoTimestamp`. */
  readonly now?: () => IsoTimestamp
  /** Optional callback for non-fatal intake/apply errors so background listeners never throw. */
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

/** Computes a deterministic idempotency `RequestId` for opening a Decision from a Codex pending request. */
export function deterministicCodexRequestDecisionId(pending: PendingRequest): RequestId {
  return asRequestId(
    `codex-decision-req:${pending.sessionRef.id}:g${pending.generation}:${pending.nativeRequestId}`,
  )
}

/** Computes a deterministic revision-fenced `RequestId` for applying a Decision back to Codex. */
export function deterministicCodexApplyRequestId(decisionId: DecisionId, revision: number): RequestId {
  return asRequestId(`codex-decision-apply:${decisionId}:r${revision}`)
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
    expiresAt: pending.expiresAt ?? options.defaultExpiresAt(),
  }
}

/** Adapts a `RuntimeProviderV1` (e.g. `CodexRuntimeProvider`) to `CodexDecisionSessionPort`. */
export function adaptProviderToDecisionSessionPort(provider: RuntimeProviderV1): CodexDecisionSessionPort {
  return {
    subscribe: (listener) => provider.subscribe(listener),
    async resolveRequest(input) {
      const receipt = await provider.execute(input.sessionRef, {
        kind: 'resolveRequest',
        requestId: input.requestId,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        generation: input.generation,
        decision: input.decision,
      })
      return ok(receipt)
    },
  }
}

/** Adapts a bound `SessionClientV1` to `CodexDecisionSessionPort`. */
export function adaptSessionClientToDecisionSessionPort(session: SessionClientV1): CodexDecisionSessionPort {
  return {
    subscribe: (listener) =>
      session.subscribe(
        { kinds: ['request.opened', 'request.closed', 'provider.connectivity', 'provider.resyncRequired'] },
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
      const status =
        state === 'completed' ? 'accepted' : state === 'in-doubt' ? 'in-doubt' : 'rejected'
      return ok({
        requestId: input.requestId,
        status,
        ...(res.value.error ? { error: res.value.error } : {}),
      })
    },
  }
}

function validateDecisionForApply(
  decision: DecisionV1,
  nowIso: IsoTimestamp,
  closedNativeKeys: ReadonlySet<string>,
  highestRevisionByDecision: ReadonlyMap<DecisionId, number>,
):
  | { readonly ok: true; readonly payload: RequestDecisionV1 }
  | { readonly ok: false; readonly reason: string; readonly conflict?: boolean } {
  if (decision.status !== 'approved' && decision.status !== 'denied') {
    return { ok: false, reason: `Decision status '${decision.status}' is not applicable (never auto-approve)` }
  }
  if (decision.applyState === 'in-doubt') {
    return { ok: false, reason: 'Decision applyState is in-doubt; refusing blind resend' }
  }
  if (decision.applyState === 'applied') {
    return { ok: false, reason: 'Decision is already applied' }
  }
  if (!decision.decision) {
    return { ok: false, reason: 'Decision has no RequestDecisionV1 payload' }
  }
  if (nowIso >= decision.expiresAt) {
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
  return { ok: true, payload: decision.decision }
}

/** Creates an idempotent, revision-fenced Codex-to-Decision bridge over public v1 ports. */
export function createCodexDecisionBridge(options: CodexDecisionBridgeOptions): CodexDecisionBridge {
  const now = options.now ?? nowIsoTimestamp
  const closedNativeKeys = new Set<string>()
  const openNativeKeys = new Set<string>()
  const inFlightIntake = new Map<string, Promise<ResultV1<DecisionV1>>>()
  const highestRevisionByDecision = new Map<DecisionId, number>()
  const appliedOutcomeByRevision = new Map<string, ResultV1<CodexDecisionApplyOutcome>>()
  const inFlightApplies = new Map<string, Promise<ResultV1<CodexDecisionApplyOutcome>>>()
  let disposed = false

  const requestDecisionForPending = (pending: PendingRequest): Promise<ResultV1<DecisionV1>> => {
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

  const runApply = async (decision: DecisionV1): Promise<ResultV1<CodexDecisionApplyOutcome>> => {
    if (disposed) return fail(conductableError('UNAVAILABLE', 'Codex decision bridge is disposed'))
    const revKey = `${decision.id}::r${decision.revision}`
    const cached = appliedOutcomeByRevision.get(revKey)
    if (cached && (decision.status === 'approved' || decision.status === 'denied') && decision.applyState !== 'in-doubt') {
      return cached.ok ? ok({ ...cached.value, kind: 'replayed' }) : cached
    }

    const check = validateDecisionForApply(decision, now(), closedNativeKeys, highestRevisionByDecision)
    if (!check.ok) {
      return check.conflict
        ? fail(conductableError('CONFLICT', check.reason))
        : ok({ kind: 'skipped', reason: check.reason })
    }

    highestRevisionByDecision.set(decision.id, decision.revision)
    const res = await options.session.resolveRequest({
      sessionRef: decision.target,
      requestId: deterministicCodexApplyRequestId(decision.id, decision.revision),
      nativeRequestId: decision.nativeRequestId,
      actionDigest: decision.actionDigest,
      generation: decision.sessionGeneration,
      decision: check.payload,
    })
    if (!res.ok) return res
    const outcome: ResultV1<CodexDecisionApplyOutcome> = ok({ kind: 'applied', receipt: res.value })
    appliedOutcomeByRevision.set(revKey, outcome)
    return outcome
  }

  const applyDecision = (decision: DecisionV1): Promise<ResultV1<CodexDecisionApplyOutcome>> => {
    const revKey = `${decision.id}::r${decision.revision}`
    const existing = inFlightApplies.get(revKey)
    if (existing) return existing

    const promise = runApply(decision).finally(() => {
      if (inFlightApplies.get(revKey) === promise) inFlightApplies.delete(revKey)
    })
    inFlightApplies.set(revKey, promise)
    return promise
  }

  const disposeSession = options.session.subscribe((event) => {
    if (disposed) return
    if (event.kind === 'request.opened') {
      if (event.request.kind !== 'approval' && event.request.kind !== 'question') return
      const key = nativeRequestKey(
        event.request.sessionRef.id,
        event.request.generation,
        event.request.nativeRequestId,
      )
      openNativeKeys.add(key)
      void requestDecisionForPending(event.request).catch((err) => options.onError?.('intake', err))
      return
    }
    if (event.kind === 'request.closed') {
      const key = nativeRequestKey(event.sessionRef.id, event.requestGeneration, event.nativeRequestId)
      openNativeKeys.delete(key)
      closedNativeKeys.add(key)
      return
    }
    if (
      (event.kind === 'provider.connectivity' && event.connectivity === 'disconnected') ||
      event.kind === 'provider.resyncRequired'
    ) {
      // Volatile native requests do not survive App Server disconnect/restart (ADR-0011 §4).
      for (const key of openNativeKeys) closedNativeKeys.add(key)
      openNativeKeys.clear()
    }
  })

  const disposeCoordination = options.coordination.subscribeDecisions(
    { scopeId: options.scopeId, kinds: ['decision.decided'] },
    (event) => {
      if (disposed || event.kind !== 'decision.decided') return
      void options.coordination
        .query('getDecision', { decisionId: event.decisionId })
        .then((res) => (res.ok ? applyDecision(res.value) : undefined))
        .catch((err) => options.onError?.('apply', err))
    },
  )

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
