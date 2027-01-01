/**
 * Native-request apply dispatch, `request.closed` handling, and `commandStatus`-verified
 * settlement reconciliation for Decisions (ADR-0011 §§2, 4, 5; R05 DEC-03).
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import {
  commandPayloadDigest,
  conductableError,
  fail,
  ok,
  type IsoTimestamp,
  type PayloadDigest,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import type { DecisionEventV1, DecisionId, DecisionV1 } from '@conductable/api-v1/coordination'
import type { RuntimeEventV1, SessionClientCommandsV1, SessionClientV1 } from '@conductable/api-v1/session'
import type { DecisionRepository } from '../infra/decision-repository.js'

/** Bound principal + session view pair used for approver-authenticated apply and reconciliation. */
export interface BoundApplyContext {
  /** Principal of the approving identity; verified against the recorded `approverNamespace` and `check()`. */
  readonly principal: AccessPrincipalV1
  /** Session view bound to the same principal. */
  readonly session: SessionClientV1
}

/** Internal runtime hooks passed into apply/reconciliation handlers. */
export interface DecisionApplyRuntimeContext {
  /** Durable Decision repository. */
  readonly repo: DecisionRepository
  /** Injected wall-clock timestamp source. */
  readonly clock: () => IsoTimestamp
  /** Per-decision in-flight dispatch coalescing map (prevents concurrent duplicate `resolveRequest`). */
  readonly inFlightDispatches: Map<DecisionId, Promise<ResultV1<DecisionV1>>>
  /** Emits a Decision event to authorized subscribers. */
  readonly emit: (event: DecisionEventV1, scopeId: DecisionV1['scopeId']) => void
  /** Builds the shared event envelope for `decision`. */
  readonly nextBase: (decision: DecisionV1) => {
    readonly source: string
    readonly sequence: number
    readonly occurredAt: IsoTimestamp
    readonly decisionId: DecisionId
    readonly revision: DecisionV1['revision']
  }
}

/** Builds the canonical `resolveRequest` command input for a decided Decision. */
export function buildResolveRequestInput(
  decision: DecisionV1,
  applyRequestId: RequestId,
): SessionClientCommandsV1['resolveRequest']['input'] {
  if (!decision.decision) {
    throw conductableError('INVALID', `Decision '${decision.id}' has no decision payload`)
  }
  return {
    sessionId: decision.target.id,
    requestId: applyRequestId,
    nativeRequestId: decision.nativeRequestId,
    actionDigest: decision.actionDigest,
    generation: decision.sessionGeneration,
    decision: decision.decision,
  }
}

/** Computes the canonical payload digest matching `SessionClientV1.command('resolveRequest', ...)`. */
export async function computeResolveRequestDigest(
  decision: DecisionV1,
  applyRequestId: RequestId,
): Promise<PayloadDigest> {
  return commandPayloadDigest('resolveRequest', buildResolveRequestInput(decision, applyRequestId))
}

/** Handles incoming session `request.closed` events without pagination truncation. */
export async function handleSessionEventForDecisions(
  ctx: DecisionApplyRuntimeContext,
  event: RuntimeEventV1,
  approver?: BoundApplyContext,
): Promise<void> {
  if (event.kind !== 'request.closed') return
  const matched = ctx.repo.findBySessionNativeRequest(
    event.sessionRef.id,
    event.nativeRequestId,
    event.requestGeneration,
  )
  const now = ctx.clock()
  for (const dec of matched) {
    if (event.status === 'expired') {
      const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', now, {
        status: 'expired',
        fenceDispatch: true,
      })
      if (updated) {
        ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.expired', reason: 'native request expired' }, updated.scopeId)
      }
      continue
    }
    if (event.status === 'in-doubt') {
      const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'in-doubt', now, { fenceDispatch: true })
      if (updated) {
        ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'in-doubt' }, updated.scopeId)
      }
      continue
    }
    // status === 'resolved': never mark 'applied' directly; fence further responses and dispatch immediately.
    if (dec.status === 'pending') {
      const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', now, {
        status: 'expired',
        fenceDispatch: true,
      })
      if (updated) {
        ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.expired', reason: 'native request resolved externally' }, updated.scopeId)
      }
      continue
    }
    if (dec.applyState === 'pending') {
      if (approver) {
        ctx.repo.updateApplyStateAtomic(dec.id, 'pending', now, { fenceDispatch: true })
        await reconcileApplyForDecision(ctx, dec.id, approver)
      } else {
        const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'in-doubt', now, { fenceDispatch: true })
        if (updated) {
          ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'in-doubt' }, updated.scopeId)
        }
      }
    }
  }
}

/** Dispatches `resolveRequest` for a pending-apply Decision after checking expiry and approver binding validity. */
export function dispatchApplyForDecision(
  ctx: DecisionApplyRuntimeContext,
  decisionId: DecisionId,
  approver: BoundApplyContext,
): Promise<ResultV1<DecisionV1>> {
  const existing = ctx.inFlightDispatches.get(decisionId)
  if (existing) {
    const corr = ctx.repo.getApplyCorrelation(decisionId)
    if (corr && approver.principal.namespace !== corr.approverNamespace) {
      return Promise.resolve(
        fail(conductableError('FORBIDDEN', 'Apply session binding does not match approving principal namespace')),
      )
    }
    const bindingCheck = approver.principal.check()
    if (!bindingCheck.ok) return Promise.resolve(bindingCheck)
    return existing
  }
  // Schedule via microtask so the in-flight map entry is installed before any synchronous reentrant callback.
  const promise = Promise.resolve()
    .then(() => runDispatchApply(ctx, decisionId, approver))
    .finally(() => {
      if (ctx.inFlightDispatches.get(decisionId) === promise) ctx.inFlightDispatches.delete(decisionId)
    })
  ctx.inFlightDispatches.set(decisionId, promise)
  return promise
}

async function runDispatchApply(
  ctx: DecisionApplyRuntimeContext,
  decisionId: DecisionId,
  approver: BoundApplyContext,
): Promise<ResultV1<DecisionV1>> {
  const dec = ctx.repo.getDecision(decisionId)
  if (!dec) return fail(conductableError('NOT_FOUND', `Decision not found: ${decisionId}`))
  const corr = ctx.repo.getApplyCorrelation(decisionId)
  if (!corr || !corr.dispatchable || dec.applyState !== 'pending' || !dec.decision) return ok(dec)

  const now = ctx.clock()
  if (Date.parse(dec.expiresAt) <= Date.parse(now)) {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', now, {
      status: 'expired',
      fenceDispatch: true,
      expectedRevision: dec.revision,
      allowedApplyStates: ['pending'],
    }) ?? dec
    ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.expired', reason: 'decision expired before apply dispatch' }, updated.scopeId)
    return ok(updated)
  }
  if (approver.principal.namespace !== corr.approverNamespace) {
    return fail(conductableError('FORBIDDEN', 'Apply session binding does not match approving principal namespace'))
  }
  const bindingCheck = approver.principal.check()
  if (!bindingCheck.ok) {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', now, {
      fenceDispatch: true,
      expectedRevision: dec.revision,
      allowedApplyStates: ['pending'],
    }) ?? dec
    ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'not-applied' }, updated.scopeId)
    return bindingCheck
  }

  const expectedRevision = dec.revision
  const res = await approver.session.command('resolveRequest', buildResolveRequestInput(dec, corr.applyRequestId))
  const after = ctx.clock()
  const guard = {
    expectedRevision,
    allowedStatuses: ['approved', 'denied'] as const,
    allowedApplyStates: ['pending', 'in-doubt'] as const,
    fenceDispatch: true,
  }
  if (!res.ok) {
    if (res.error.code === 'IN_DOUBT') {
      const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'in-doubt', after, guard)
      if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'in-doubt' }, updated.scopeId)
      return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
    }
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', after, { ...guard, status: 'expired' })
    if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.expired', reason: res.error.message }, updated.scopeId)
    return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
  }
  if (res.value.state === 'completed') {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'applied', after, guard)
    if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'applied' }, updated.scopeId)
    return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
  }
  if (res.value.state === 'in-doubt') {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'in-doubt', after, guard)
    if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'in-doubt' }, updated.scopeId)
    return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
  }
  if (res.value.state === 'failed') {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', after, { ...guard, status: 'expired' })
    if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.expired', reason: 'resolveRequest failed' }, updated.scopeId)
    return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
  }
  // reserved / dispatched: disable further dispatch while keeping applyState='pending' (never downgrading 'applied').
  const fenced = ctx.repo.updateApplyStateAtomic(dec.id, 'pending', after, {
    expectedRevision,
    allowedStatuses: ['approved', 'denied'],
    allowedApplyStates: ['pending'],
    fenceDispatch: true,
  })
  return ok(fenced ?? ctx.repo.getDecision(dec.id) ?? dec)
}

/** Confirms apply completion strictly via `commandStatus` under the approving principal with full correlation checks. */
export async function reconcileApplyForDecision(
  ctx: DecisionApplyRuntimeContext,
  decisionId: DecisionId,
  approver: BoundApplyContext,
): Promise<ResultV1<DecisionV1>> {
  const dec = ctx.repo.getDecision(decisionId)
  if (!dec) return fail(conductableError('NOT_FOUND', `Decision not found: ${decisionId}`))
  const corr = ctx.repo.getApplyCorrelation(decisionId)
  if (!corr) return ok(dec)
  if (approver.principal.namespace !== corr.approverNamespace) {
    return fail(conductableError('FORBIDDEN', 'Reconciliation principal does not match approving principal namespace'))
  }
  const bindingCheck = approver.principal.check()
  if (!bindingCheck.ok) return bindingCheck

  const expectedRevision = dec.revision
  const statusRes = await approver.session.query('commandStatus', { requestId: corr.applyRequestId })
  const now = ctx.clock()
  const guard = {
    expectedRevision,
    allowedStatuses: ['approved', 'denied'] as const,
    allowedApplyStates: ['pending', 'in-doubt'] as const,
    fenceDispatch: true,
  }
  if (!statusRes.ok) {
    if (statusRes.error.code === 'NOT_FOUND') {
      // If outbox has not dispatched yet and native closure was not observed, preserve queued work.
      if (corr.dispatchable) return ok(ctx.repo.getDecision(dec.id) ?? dec)
      const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', now, guard)
      if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'not-applied' }, updated.scopeId)
      return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
    }
    return statusRes
  }
  const rec = statusRes.value
  if (
    rec.operation !== 'resolveRequest' ||
    rec.sessionId !== dec.target.id ||
    rec.payloadDigest !== corr.expectedPayloadDigest
  ) {
    return fail(conductableError('CONFLICT', 'Session commandStatus record does not match apply correlation'))
  }
  if (rec.state === 'completed') {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'applied', now, guard)
    if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'applied' }, updated.scopeId)
    return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
  }
  if (rec.state === 'in-doubt') {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'in-doubt', now, guard)
    if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'in-doubt' }, updated.scopeId)
    return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
  }
  if (rec.state === 'failed') {
    const updated = ctx.repo.updateApplyStateAtomic(dec.id, 'not-applied', now, { ...guard, status: 'expired' })
    if (updated) ctx.emit({ ...ctx.nextBase(updated), kind: 'decision.applyUpdated', applyState: 'not-applied' }, updated.scopeId)
    return ok(updated ?? ctx.repo.getDecision(dec.id) ?? dec)
  }
  // reserved / dispatched from commandStatus: disable further dispatch so recovery uses status-only confirmation.
  const fenced = ctx.repo.updateApplyStateAtomic(dec.id, 'pending', now, {
    expectedRevision,
    allowedStatuses: ['approved', 'denied'],
    allowedApplyStates: ['pending'],
    fenceDispatch: true,
  })
  return ok(fenced ?? ctx.repo.getDecision(dec.id) ?? dec)
}
