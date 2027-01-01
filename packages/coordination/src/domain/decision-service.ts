/**
 * Durable Decision service and approval-routing runtime (ADR-0007, ADR-0011, R05 DEC-01..03).
 * Enforces host-bound identity, per-resource read authz, active-stage serial routing,
 * caller-scoped idempotency, transactional revision CAS, and fail-closed native-request verification.
 */
import { randomUUID } from 'node:crypto'
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import {
  commandPayloadDigest,
  conductableError,
  fail,
  isConductableErrorV1,
  ok,
  toConductableError,
  type Cursor,
  type Disposer,
  type IsoTimestamp,
  type PayloadDigest,
  type ResultV1,
  type Revision,
} from '@conductable/api-v1/common'
import {
  asDecisionId,
  validateCancelDecisionInput,
  validateDecisionIdQuery,
  validateEscalateDecisionInput,
  validateListPendingDecisionsQuery,
  validateReconcileDecisionInput,
  validateRequestDecisionInput,
  validateRespondDecisionInput,
  type CoordinationCommandsV1,
  type CoordinationQueriesV1,
  type DecisionCommandReceiptV1,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionEventV1,
  type DecisionId,
  type DecisionV1,
  type EscalationPolicyV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId } from '@conductable/api-v1/organization'
import type { RuntimeEventV1, SessionClientV1 } from '@conductable/api-v1/session'
import type { DecisionRepository } from '../infra/decision-repository.js'
import {
  computeResolveRequestDigest,
  dispatchApplyForDecision,
  handleSessionEventForDecisions,
  reconcileApplyForDecision,
  type BoundApplyContext,
  type DecisionApplyRuntimeContext,
} from './decision-apply.js'
import { deterministicApplyRequestId, EscalationPolicyRegistry } from './routing.js'

/** Query names owned by the Decision slice on `CoordinationQueriesV1`. */
export type DecisionQueryName = 'listPendingDecisions' | 'getDecision' | 'explainDecisionRoute'

/** Command names owned by the Decision slice on `CoordinationCommandsV1`. */
export type DecisionCommandName =
  | 'requestDecision'
  | 'respondDecision'
  | 'escalateDecision'
  | 'cancelDecision'
  | 'reconcileDecision'

/** Bound Decision slice view composed into `BoundClientV1.coordination` by `@conductable/coordination`. */
export interface DecisionClientView {
  /** Runs a Decision query for the bound principal. */
  query<K extends DecisionQueryName>(
    name: K,
    input: CoordinationQueriesV1[K]['input'],
  ): Promise<ResultV1<CoordinationQueriesV1[K]['output']>>
  /** Runs a Decision command for the bound principal. */
  command<K extends DecisionCommandName>(
    name: K,
    input: CoordinationCommandsV1[K]['input'],
  ): Promise<ResultV1<CoordinationCommandsV1[K]['output']>>
  /** Subscribes to authorized Decision events for the bound principal. */
  subscribeDecisions(filter: DecisionEventFilterV1, listener: DecisionEventListenerV1): Disposer
}

/** Live native-request verifier port preventing fabricated Decisions for absent/other-session requests. */
export type NativeRequestVerifier = (input: {
  readonly target: DecisionV1['target']
  readonly nativeRequestId: string
  readonly actionDigest: string
  readonly sessionGeneration: number
}) => Promise<ResultV1<void>>

/** Configuration options for `createDecisionService`. */
export interface DecisionServiceOptions {
  /** Durable Decision repository (`SqliteDecisionRepository` in production, `InMemoryDecisionRepository` in tests). */
  readonly repository: DecisionRepository
  /** Live native-request verifier; `requestDecision` fails closed (`UNAVAILABLE`) when omitted. */
  readonly verifyNativeRequest?: NativeRequestVerifier
  /** Optional session view resolver for same-principal `reconcileDecision` command execution. */
  readonly resolveSessionClient?: (principal: AccessPrincipalV1) => SessionClientV1 | undefined
  /** Optional injected wall-clock ISO timestamp source. */
  readonly clock?: () => IsoTimestamp
  /** Optional injected DecisionId generator. */
  readonly idGenerator?: () => DecisionId
  /** Optional warning logger for isolated subscriber failures. */
  readonly warn?: (message: string) => void
}

/** Handle returned by `createDecisionService`. */
export interface DecisionServiceHandle {
  /** Registers a deterministic `EscalationPolicyV1`; duplicate ID throws `CONFLICT`. */
  registerPolicy(policy: EscalationPolicyV1): Disposer
  /** Opens a bound `DecisionClientView` for `principal`. */
  openView(principal: AccessPrincipalV1): DecisionClientView
  /** Reconciles incoming `RuntimeEventV1` (`request.closed`) from `@conductable/session`. */
  handleSessionEvent(event: RuntimeEventV1, approver?: BoundApplyContext): Promise<void>
  /** Dispatches `resolveRequest` for a pending-apply Decision after checking expiry and approver binding. */
  dispatchApply(decisionId: DecisionId, approver: BoundApplyContext): Promise<ResultV1<DecisionV1>>
  /** Confirms apply completion strictly via `commandStatus` under the approving principal. */
  reconcileApplyWithSession(decisionId: DecisionId, approver: BoundApplyContext): Promise<ResultV1<DecisionV1>>
  /** Releases subscriptions and clears registered policies. */
  dispose(): void
}

interface ActiveSub {
  readonly principal: AccessPrincipalV1
  readonly filter: DecisionEventFilterV1
  readonly listener: DecisionEventListenerV1
  readonly disposeInv: Disposer
}

function actorParticipantId(principal: AccessPrincipalV1): ParticipantId {
  return principal.subject.participantId ?? ('owner' as ParticipantId)
}

function isActiveStageParticipant(principal: AccessPrincipalV1, decision: DecisionV1): boolean {
  if (principal.subject.kind === 'localOwner') return true
  const activeStage = decision.route[decision.currentStage]
  return activeStage?.approverId === principal.subject.participantId
}

async function computeDigest(op: string, input: { readonly requestId: string }): Promise<ResultV1<PayloadDigest>> {
  try {
    return ok(await commandPayloadDigest(op, input))
  } catch (err) {
    return fail(isConductableErrorV1(err) ? err : conductableError('INVALID', 'Command payload cannot be canonicalized'))
  }
}

class DecisionRuntime {
  private readonly repo: DecisionRepository
  private readonly verifyNativeRequest: NativeRequestVerifier | undefined
  private readonly resolveSessionClient: ((principal: AccessPrincipalV1) => SessionClientV1 | undefined) | undefined
  private readonly clock: () => IsoTimestamp
  private readonly idGen: () => DecisionId
  private readonly warn: (msg: string) => void
  private readonly policies = new EscalationPolicyRegistry()
  private readonly subs = new Set<ActiveSub>()
  private sequence = 0

  constructor(options: DecisionServiceOptions) {
    this.repo = options.repository
    this.verifyNativeRequest = options.verifyNativeRequest
    this.resolveSessionClient = options.resolveSessionClient
    this.clock = options.clock ?? (() => new Date().toISOString() as IsoTimestamp)
    this.idGen = options.idGenerator ?? (() => asDecisionId(`dec_${randomUUID()}`))
    this.warn = options.warn ?? (() => {})
  }

  private applyCtx(): DecisionApplyRuntimeContext {
    return {
      repo: this.repo,
      clock: this.clock,
      emit: (ev, scopeId) => this.emit(ev, scopeId),
      nextBase: d => this.nextBase(d),
    }
  }

  registerPolicy(policy: EscalationPolicyV1): Disposer {
    return this.policies.register(policy)
  }

  private emit(event: DecisionEventV1, scopeId: DecisionV1['scopeId']): void {
    for (const sub of Array.from(this.subs)) {
      if (sub.filter.scopeId !== undefined && sub.filter.scopeId !== scopeId) continue
      if (sub.filter.decisionId !== undefined && sub.filter.decisionId !== event.decisionId) continue
      if (sub.filter.kinds && !sub.filter.kinds.includes(event.kind)) continue
      void this.deliverToSub(sub, event, scopeId)
    }
  }

  private async deliverToSub(sub: ActiveSub, event: DecisionEventV1, scopeId: DecisionV1['scopeId']): Promise<void> {
    if (!sub.principal.check().ok) return
    const auth = await sub.principal.authorize({
      action: 'coordination.decision.read',
      scopeId,
      resourceRef: event.decisionId,
    })
    if (!auth.ok || !this.subs.has(sub)) return
    try {
      sub.listener(event)
    } catch {
      this.warn('conductable-coordination: decision subscriber threw and was isolated')
    }
  }

  private nextBase(decision: DecisionV1): { source: string; sequence: number; occurredAt: IsoTimestamp; decisionId: DecisionId; revision: Revision } {
    this.sequence += 1
    return {
      source: 'conductable-coordination',
      sequence: this.sequence,
      occurredAt: this.clock(),
      decisionId: decision.id,
      revision: decision.revision,
    }
  }

  openView(principal: AccessPrincipalV1): DecisionClientView {
    const query = async <K extends DecisionQueryName>(
      name: K,
      input: CoordinationQueriesV1[K]['input'],
    ): Promise<ResultV1<CoordinationQueriesV1[K]['output']>> => {
      const valid = principal.check()
      if (!valid.ok) return valid
      if (name === 'listPendingDecisions') {
        const parsed = validateListPendingDecisionsQuery(input)
        if (!parsed.ok) return parsed
        const candidates = this.repo.listAllMatching(parsed.value)
        const visible: DecisionV1[] = []
        for (const d of candidates) {
          const auth = await principal.authorize({ action: 'coordination.decision.read', scopeId: d.scopeId, resourceRef: d.id })
          if (auth.ok) visible.push(d)
        }
        const offset = parsed.value.cursor ? Math.max(0, Number.parseInt(parsed.value.cursor, 10) || 0) : 0
        const limit = parsed.value.limit ?? 50
        const items = visible.slice(offset, offset + limit)
        const nextOffset = offset + items.length
        return ok({
          items,
          total: visible.length,
          ...(nextOffset < visible.length ? { nextCursor: String(nextOffset) as Cursor } : {}),
        }) as ResultV1<CoordinationQueriesV1[K]['output']>
      }
      const parsed = validateDecisionIdQuery(input, name)
      if (!parsed.ok) return parsed
      const dec = this.repo.getDecision(parsed.value.decisionId)
      if (!dec) return fail(conductableError('NOT_FOUND', `Decision not found: ${parsed.value.decisionId}`))
      const auth = await principal.authorize({ action: 'coordination.decision.read', scopeId: dec.scopeId, resourceRef: dec.id })
      if (!auth.ok) return fail(conductableError('NOT_FOUND', `Decision not found: ${parsed.value.decisionId}`))
      if (name === 'getDecision') return ok(dec) as ResultV1<CoordinationQueriesV1[K]['output']>
      const exp = this.repo.getRouteExplanation(dec.id)
      if (!exp) return fail(conductableError('NOT_FOUND', `Route explanation not found: ${dec.id}`))
      return ok({ ...exp, currentStage: dec.currentStage }) as ResultV1<CoordinationQueriesV1[K]['output']>
    }

    const command = async <K extends DecisionCommandName>(
      name: K,
      input: CoordinationCommandsV1[K]['input'],
    ): Promise<ResultV1<CoordinationCommandsV1[K]['output']>> => {
      const valid = principal.check()
      if (!valid.ok) return valid
      switch (name) {
        case 'requestDecision':
          return this.handleRequest(principal, input)
        case 'respondDecision':
          return this.handleRespond(principal, input)
        case 'escalateDecision':
          return this.handleEscalate(principal, input)
        case 'cancelDecision':
          return this.handleCancel(principal, input)
        case 'reconcileDecision':
          return this.handleReconcileCommand(principal, input)
        default:
          return fail(conductableError('UNSUPPORTED', 'Unsupported coordination command'))
      }
    }

    const subscribeDecisions = (filter: DecisionEventFilterV1, listener: DecisionEventListenerV1): Disposer => {
      if (!principal.check().ok) return () => {}
      let disposed = false
      const cleanup = (): void => {
        if (disposed) return
        disposed = true
        this.subs.delete(sub)
        sub.disposeInv()
      }
      const sub: ActiveSub = { principal, filter, listener, disposeInv: principal.onInvalidated(cleanup) }
      this.subs.add(sub)
      return cleanup
    }

    return { query, command, subscribeDecisions }
  }

  private async handleRequest(principal: AccessPrincipalV1, raw: unknown): Promise<ResultV1<DecisionCommandReceiptV1>> {
    const parsed = validateRequestDecisionInput(raw)
    if (!parsed.ok) return parsed
    const v = parsed.value
    const digest = await computeDigest('requestDecision', v)
    if (!digest.ok) return digest
    const cached = this.repo.lookupLedger(principal.namespace, v.requestId, digest.value)
    if (cached !== undefined) return cached

    if (!this.verifyNativeRequest) {
      return fail(conductableError('UNAVAILABLE', 'Native request verifier is not configured'))
    }
    const auth = await principal.authorize({ action: 'coordination.decision.request', scopeId: v.scopeId, resourceRef: v.target.id })
    if (!auth.ok) return auth
    const verified = await this.verifyNativeRequest({
      target: v.target,
      nativeRequestId: v.nativeRequestId,
      actionDigest: v.actionDigest,
      sessionGeneration: v.sessionGeneration,
    })
    if (!verified.ok) return verified
    const stillValid = principal.check()
    if (!stillValid.ok) return stillValid

    const requester = actorParticipantId(principal)
    const id = this.idGen()
    let evaluated
    try {
      evaluated = this.policies.evaluate(id, {
        requester,
        scopeId: v.scopeId,
        target: v.target,
        nativeRequestId: v.nativeRequestId,
        actionDigest: v.actionDigest,
        ...(v.domain !== undefined ? { domain: v.domain } : {}),
      })
    } catch (err) {
      return fail(toConductableError(err))
    }

    let autoDecision = evaluated.autoDecision
    if (autoDecision !== undefined) {
      const autoAuth = await principal.authorize({
        action: 'coordination.decision.autoApprove',
        scopeId: v.scopeId,
        resourceRef: v.target.id,
      })
      if (!autoAuth.ok) autoDecision = undefined
    }

    const now = this.clock()
    const autoStatus = autoDecision ? (autoDecision.action === 'deny' ? 'denied' : 'approved') : 'pending'
    const decision: DecisionV1 = {
      id,
      requester,
      scopeId: v.scopeId,
      target: v.target,
      nativeRequestId: v.nativeRequestId,
      actionDigest: v.actionDigest,
      sessionGeneration: v.sessionGeneration,
      route: evaluated.route,
      currentStage: 0,
      revision: 0 as Revision,
      expiresAt: v.expiresAt,
      status: autoStatus,
      applyState: autoDecision ? 'pending' : 'not-applied',
      ...(v.domain !== undefined ? { domain: v.domain } : {}),
      ...(v.taskId !== undefined ? { taskId: v.taskId } : {}),
      ...(v.assignmentId !== undefined ? { assignmentId: v.assignmentId } : {}),
      ...(v.runId !== undefined ? { runId: v.runId } : {}),
      ...(v.attemptId !== undefined ? { attemptId: v.attemptId } : {}),
      createdAt: now,
      updatedAt: now,
      ...(autoDecision ? { decidedBy: requester, decidedAt: now, decision: autoDecision } : {}),
    }

    const autoApplyReqId = deterministicApplyRequestId(id, 0 as Revision)
    const outbox = autoDecision
      ? {
          decisionId: id,
          applyRequestId: autoApplyReqId,
          approverNamespace: principal.namespace,
          expectedPayloadDigest: await computeResolveRequestDigest(decision, autoApplyReqId),
          dispatchable: true,
          createdAt: now,
        }
      : undefined
    const res = this.repo.createDecisionAtomic({
      decision,
      explanation: evaluated.explanation,
      ledger: { namespace: principal.namespace, requestId: v.requestId, payloadDigest: digest.value },
      ...(outbox ? { outbox } : {}),
    })
    if (res.ok && !res.value.replayed && res.value.decision.id === id) {
      this.emit({ ...this.nextBase(res.value.decision), kind: 'decision.opened', decision: res.value.decision }, decision.scopeId)
    }
    return res
  }

  private async handleRespond(principal: AccessPrincipalV1, raw: unknown): Promise<ResultV1<DecisionCommandReceiptV1>> {
    const parsed = validateRespondDecisionInput(raw)
    if (!parsed.ok) return parsed
    const v = parsed.value
    const digest = await computeDigest('respondDecision', v)
    if (!digest.ok) return digest
    const cached = this.repo.lookupLedger(principal.namespace, v.requestId, digest.value)
    if (cached !== undefined) return cached

    const preRead = this.repo.getDecision(v.decisionId)
    if (!preRead) return fail(conductableError('NOT_FOUND', `Decision not found: ${v.decisionId}`))
    if (!isActiveStageParticipant(principal, preRead)) {
      return fail(conductableError('FORBIDDEN', 'Principal is not the active stage approver for this Decision'))
    }
    const auth = await principal.authorize({ action: 'coordination.decision.respond', scopeId: preRead.scopeId, resourceRef: preRead.id })
    if (!auth.ok) return auth
    const stillValid = principal.check()
    if (!stillValid.ok) return stillValid

    // Re-read after awaits so concurrent terminal transitions (e.g. request.closed) are observed before CAS.
    const current = this.repo.getDecision(v.decisionId)
    if (!current) return fail(conductableError('NOT_FOUND', `Decision not found: ${v.decisionId}`))
    if (current.status !== 'pending' || current.applyState === 'in-doubt') {
      return fail(conductableError('CONFLICT', `Decision '${current.id}' cannot be decided (${current.status}/${current.applyState})`))
    }
    const now = this.clock()
    if (Date.parse(current.expiresAt) <= Date.parse(now)) {
      return fail(conductableError('EXPIRED', `Decision '${current.id}' has expired`))
    }
    if (current.actionDigest !== v.expectedActionDigest) {
      return fail(conductableError('CONFLICT', 'Decision expectedActionDigest mismatch'))
    }
    if (!isActiveStageParticipant(principal, current)) {
      return fail(conductableError('FORBIDDEN', 'Principal is not the active stage approver for this Decision'))
    }

    const nextRev = (current.revision + 1) as Revision
    const nextStatus = v.decision.action === 'deny' ? 'denied' : 'approved'
    const decidedBy = actorParticipantId(principal)
    const next: DecisionV1 = {
      ...current,
      revision: nextRev,
      status: nextStatus,
      applyState: 'pending',
      updatedAt: now,
      decidedBy,
      decidedAt: now,
      decision: v.decision,
    }
    const applyRequestId = deterministicApplyRequestId(current.id, nextRev)
    const expectedPayloadDigest = await computeResolveRequestDigest(next, applyRequestId)
    const res = this.repo.updateDecisionCasAtomic({
      decisionId: current.id,
      expectedRevision: v.revision,
      next,
      ledger: { namespace: principal.namespace, requestId: v.requestId, payloadDigest: digest.value },
      outbox: {
        decisionId: current.id,
        applyRequestId,
        approverNamespace: principal.namespace,
        expectedPayloadDigest,
        dispatchable: true,
        createdAt: now,
      },
    })
    if (res.ok && !res.value.replayed) {
      this.emit({ ...this.nextBase(res.value.decision), kind: 'decision.decided', status: nextStatus, decidedBy }, current.scopeId)
    }
    return res
  }

  private async handleEscalate(principal: AccessPrincipalV1, raw: unknown): Promise<ResultV1<DecisionCommandReceiptV1>> {
    const parsed = validateEscalateDecisionInput(raw)
    if (!parsed.ok) return parsed
    const v = parsed.value
    const digest = await computeDigest('escalateDecision', v)
    if (!digest.ok) return digest
    const cached = this.repo.lookupLedger(principal.namespace, v.requestId, digest.value)
    if (cached !== undefined) return cached

    const preRead = this.repo.getDecision(v.decisionId)
    if (!preRead) return fail(conductableError('NOT_FOUND', `Decision not found: ${v.decisionId}`))
    if (!isActiveStageParticipant(principal, preRead)) {
      return fail(conductableError('FORBIDDEN', 'Principal is not the active stage approver for this Decision'))
    }
    const auth = await principal.authorize({ action: 'coordination.decision.escalate', scopeId: preRead.scopeId, resourceRef: preRead.id })
    if (!auth.ok) return auth
    const stillValid = principal.check()
    if (!stillValid.ok) return stillValid

    const current = this.repo.getDecision(v.decisionId)
    if (!current) return fail(conductableError('NOT_FOUND', `Decision not found: ${v.decisionId}`))
    if (current.status !== 'pending') {
      return fail(conductableError('CONFLICT', `Decision '${current.id}' is not pending`))
    }
    const nextStage = current.currentStage + 1
    if (nextStage >= current.route.length) {
      return fail(conductableError('CONFLICT', `Decision '${current.id}' is already at the final escalation stage`))
    }
    const nextRev = (current.revision + 1) as Revision
    const next: DecisionV1 = { ...current, currentStage: nextStage, revision: nextRev, updatedAt: this.clock() }
    const res = this.repo.updateDecisionCasAtomic({
      decisionId: current.id,
      expectedRevision: v.revision,
      next,
      ledger: { namespace: principal.namespace, requestId: v.requestId, payloadDigest: digest.value },
    })
    if (res.ok && !res.value.replayed) {
      this.emit(
        {
          ...this.nextBase(res.value.decision),
          kind: 'decision.escalated',
          fromStage: current.currentStage,
          toStage: nextStage,
          reason: v.reason,
        },
        current.scopeId,
      )
    }
    return res
  }

  private async handleCancel(principal: AccessPrincipalV1, raw: unknown): Promise<ResultV1<DecisionCommandReceiptV1>> {
    const parsed = validateCancelDecisionInput(raw)
    if (!parsed.ok) return parsed
    const v = parsed.value
    const digest = await computeDigest('cancelDecision', v)
    if (!digest.ok) return digest
    const cached = this.repo.lookupLedger(principal.namespace, v.requestId, digest.value)
    if (cached !== undefined) return cached

    const current = this.repo.getDecision(v.decisionId)
    if (!current) return fail(conductableError('NOT_FOUND', `Decision not found: ${v.decisionId}`))
    const auth = await principal.authorize({ action: 'coordination.decision.cancel', scopeId: current.scopeId, resourceRef: current.id })
    if (!auth.ok) return auth
    const stillValid = principal.check()
    if (!stillValid.ok) return stillValid

    if (current.status !== 'pending' || current.applyState === 'in-doubt') {
      return fail(conductableError('CONFLICT', `Decision '${current.id}' cannot be decided (${current.status}/${current.applyState})`))
    }
    const nextRev = (current.revision + 1) as Revision
    const next: DecisionV1 = { ...current, status: 'cancelled', applyState: 'not-applied', revision: nextRev, updatedAt: this.clock() }
    const res = this.repo.updateDecisionCasAtomic({
      decisionId: current.id,
      expectedRevision: v.revision,
      next,
      ledger: { namespace: principal.namespace, requestId: v.requestId, payloadDigest: digest.value },
    })
    if (res.ok && !res.value.replayed) {
      this.emit(
        { ...this.nextBase(res.value.decision), kind: 'decision.cancelled', ...(v.reason ? { reason: v.reason } : {}) },
        current.scopeId,
      )
    }
    return res
  }

  private async handleReconcileCommand(principal: AccessPrincipalV1, raw: unknown): Promise<ResultV1<DecisionCommandReceiptV1>> {
    const parsed = validateReconcileDecisionInput(raw)
    if (!parsed.ok) return parsed
    const v = parsed.value
    const digest = await computeDigest('reconcileDecision', v)
    if (!digest.ok) return digest
    const cached = this.repo.lookupLedger(principal.namespace, v.requestId, digest.value)
    if (cached !== undefined) return cached

    const current = this.repo.getDecision(v.decisionId)
    if (!current) return fail(conductableError('NOT_FOUND', `Decision not found: ${v.decisionId}`))
    const auth = await principal.authorize({ action: 'coordination.decision.reconcile', scopeId: current.scopeId, resourceRef: current.id })
    if (!auth.ok) return auth
    const stillValid = principal.check()
    if (!stillValid.ok) return stillValid

    const session = this.resolveSessionClient?.(principal)
    if (session && this.repo.getApplyCorrelation(current.id)) {
      const reconciled = await reconcileApplyForDecision(this.applyCtx(), current.id, { principal, session })
      if (!reconciled.ok) return reconciled
    }
    return this.repo.recordLedgerAtomic(
      { namespace: principal.namespace, requestId: v.requestId, payloadDigest: digest.value },
      current.id,
    )
  }

  handleSessionEvent(event: RuntimeEventV1, approver?: BoundApplyContext): Promise<void> {
    return handleSessionEventForDecisions(this.applyCtx(), event, approver)
  }

  dispatchApply(decisionId: DecisionId, approver: BoundApplyContext): Promise<ResultV1<DecisionV1>> {
    return dispatchApplyForDecision(this.applyCtx(), decisionId, approver)
  }

  reconcileApplyWithSession(decisionId: DecisionId, approver: BoundApplyContext): Promise<ResultV1<DecisionV1>> {
    return reconcileApplyForDecision(this.applyCtx(), decisionId, approver)
  }

  dispose(): void {
    for (const sub of Array.from(this.subs)) sub.disposeInv()
    this.subs.clear()
    this.policies.clear()
  }
}

/** Creates a `DecisionServiceHandle` implementing ADR-0011 Decision storage and approval routing. */
export function createDecisionService(options: DecisionServiceOptions): DecisionServiceHandle {
  const runtime = new DecisionRuntime(options)
  return {
    registerPolicy: policy => runtime.registerPolicy(policy),
    openView: principal => runtime.openView(principal),
    handleSessionEvent: (event, approver) => runtime.handleSessionEvent(event, approver),
    dispatchApply: (decisionId, approver) => runtime.dispatchApply(decisionId, approver),
    reconcileApplyWithSession: (decisionId, approver) => runtime.reconcileApplyWithSession(decisionId, approver),
    dispose: () => runtime.dispose(),
  }
}
