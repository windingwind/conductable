/**
 * Strict runtime validators for Decision queries and commands (ADR-0004 §4, ADR-0007 §1, ADR-0011 §1).
 * Reuses the shared coordination validation primitives from `./validation.js` and verifies canonical
 * `SessionRef` consistency (`id === toSessionId(providerInstanceId, nativeId)`) and matching nested
 * `decision.decisionId`.
 */
import {
  conductableError,
  fail,
  ok,
  type Cursor,
  type RequestId,
  type ResultV1,
  type Revision,
} from '../common/index.js'
import type { ParticipantId, ScopeId } from '../organization/types.js'
import {
  toSessionId,
  type NativeSessionId,
  type ProviderInstanceId,
  type RequestDecisionV1,
  type SessionId,
  type SessionRef,
} from '../session/index.js'
import {
  DECISION_STATUSES,
  type CancelDecisionInputV1,
  type DecisionId,
  type DecisionStatus,
  type EscalateDecisionInputV1,
  type GetDecisionQueryV1,
  type ListPendingDecisionsQueryV1,
  type ReconcileDecisionInputV1,
  type RequestDecisionInputV1,
  type RespondDecisionInputV1,
} from './decisions.js'
import type { AssignmentId, AttemptId, RunId, TaskId } from './types.js'
import {
  isWellFormedUnicodeString,
  validateBrandedId,
  validateNonNegativeSafeInt,
  validatePositiveSafeInt,
  validateRfc3339Timestamp,
  validateStrictKeys,
  validateUnicodeText,
} from './validation.js'

function validateTargetRef(value: unknown, label: string): ResultV1<SessionRef> {
  const obj = validateStrictKeys(value, ['id', 'providerInstanceId', 'nativeId'], label)
  if (!obj.ok) return obj
  const id = validateBrandedId<SessionId>(obj.value['id'], `${label}.id`)
  if (!id.ok) return id
  const pid = validateBrandedId<ProviderInstanceId>(obj.value['providerInstanceId'], `${label}.providerInstanceId`)
  if (!pid.ok) return pid
  const nid = validateBrandedId<NativeSessionId>(obj.value['nativeId'], `${label}.nativeId`)
  if (!nid.ok) return nid
  if (id.value !== toSessionId(pid.value, nid.value)) {
    return fail(conductableError('INVALID', `${label}.id does not match providerInstanceId and nativeId`))
  }
  return ok({ id: id.value, providerInstanceId: pid.value, nativeId: nid.value })
}

function validateDecisionPayload(value: unknown, label: string): ResultV1<RequestDecisionV1> {
  const obj = validateStrictKeys(value, ['action', 'answer', 'reason', 'decisionId'], label)
  if (!obj.ok) return obj
  const action = obj.value['action']
  if (action !== 'approve' && action !== 'deny' && action !== 'answer') {
    return fail(conductableError('INVALID', `${label}.action must be 'approve' | 'deny' | 'answer'`))
  }
  if (action === 'answer' && typeof obj.value['answer'] !== 'string') {
    return fail(conductableError('INVALID', `${label}.answer is required when action is 'answer'`))
  }
  const out: { action: 'approve' | 'deny' | 'answer'; answer?: string; reason?: string; decisionId?: string } = {
    action,
  }
  for (const key of ['answer', 'reason', 'decisionId'] as const) {
    const v = obj.value[key]
    if (v === undefined) continue
    if (!isWellFormedUnicodeString(v)) {
      return fail(conductableError('INVALID', `${label}.${key} must be well-formed Unicode text`))
    }
    out[key] = v
  }
  return ok(out)
}

/** Validates `ListPendingDecisionsQueryV1` strictly using shared coordination validation primitives. */
export function validateListPendingDecisionsQuery(value: unknown): ResultV1<ListPendingDecisionsQueryV1> {
  const obj = validateStrictKeys(value, ['scopeId', 'approverId', 'status', 'cursor', 'limit'], 'listPendingDecisions')
  if (!obj.ok) return obj
  const out: { scopeId?: ScopeId; approverId?: ParticipantId; status?: DecisionStatus; cursor?: Cursor; limit?: number } = {}
  if (obj.value['scopeId'] !== undefined) {
    const s = validateBrandedId<ScopeId>(obj.value['scopeId'], 'listPendingDecisions.scopeId')
    if (!s.ok) return s
    out.scopeId = s.value
  }
  if (obj.value['approverId'] !== undefined) {
    const a = validateBrandedId<ParticipantId>(obj.value['approverId'], 'listPendingDecisions.approverId')
    if (!a.ok) return a
    out.approverId = a.value
  }
  if (obj.value['status'] !== undefined) {
    if (typeof obj.value['status'] !== 'string' || !(DECISION_STATUSES as readonly string[]).includes(obj.value['status'])) {
      return fail(conductableError('INVALID', 'listPendingDecisions.status is invalid'))
    }
    out.status = obj.value['status'] as DecisionStatus
  }
  if (obj.value['cursor'] !== undefined) {
    const c = validateBrandedId<Cursor>(obj.value['cursor'], 'listPendingDecisions.cursor')
    if (!c.ok) return c
    out.cursor = c.value
  }
  if (obj.value['limit'] !== undefined) {
    const lim = validatePositiveSafeInt(obj.value['limit'], 'listPendingDecisions.limit')
    if (!lim.ok) return lim
    out.limit = lim.value
  }
  return ok(out)
}

/** Validates `GetDecisionQueryV1` or `ExplainDecisionRouteQueryV1` strictly. */
export function validateDecisionIdQuery(value: unknown, label = 'getDecision'): ResultV1<GetDecisionQueryV1> {
  const obj = validateStrictKeys(value, ['decisionId'], label)
  if (!obj.ok) return obj
  const id = validateBrandedId<DecisionId>(obj.value['decisionId'], `${label}.decisionId`)
  if (!id.ok) return id
  return ok({ decisionId: id.value })
}

/** Validates `RequestDecisionInputV1` strictly (rejecting any caller/requester field and inconsistent `SessionRef`). */
export function validateRequestDecisionInput(value: unknown): ResultV1<RequestDecisionInputV1> {
  const obj = validateStrictKeys(
    value,
    [
      'requestId', 'target', 'nativeRequestId', 'actionDigest', 'sessionGeneration',
      'scopeId', 'domain', 'expiresAt', 'taskId', 'assignmentId', 'runId', 'attemptId',
    ],
    'requestDecision',
  )
  if (!obj.ok) return obj
  const requestId = validateBrandedId<RequestId>(obj.value['requestId'], 'requestDecision.requestId')
  if (!requestId.ok) return requestId
  const target = validateTargetRef(obj.value['target'], 'requestDecision.target')
  if (!target.ok) return target
  const nativeRequestId = validateUnicodeText(obj.value['nativeRequestId'], 'requestDecision.nativeRequestId')
  if (!nativeRequestId.ok) return nativeRequestId
  const actionDigest = validateUnicodeText(obj.value['actionDigest'], 'requestDecision.actionDigest')
  if (!actionDigest.ok) return actionDigest
  const sessionGeneration = validateNonNegativeSafeInt(obj.value['sessionGeneration'], 'requestDecision.sessionGeneration')
  if (!sessionGeneration.ok) return sessionGeneration
  const scopeId = validateBrandedId<ScopeId>(obj.value['scopeId'], 'requestDecision.scopeId')
  if (!scopeId.ok) return scopeId
  const expiresAt = validateRfc3339Timestamp(obj.value['expiresAt'], 'requestDecision.expiresAt')
  if (!expiresAt.ok) return expiresAt

  const opt: { domain?: string; taskId?: TaskId; assignmentId?: AssignmentId; runId?: RunId; attemptId?: AttemptId } = {}
  if (obj.value['domain'] !== undefined) {
    const d = validateUnicodeText(obj.value['domain'], 'requestDecision.domain')
    if (!d.ok) return d
    opt.domain = d.value
  }
  if (obj.value['taskId'] !== undefined) {
    const t = validateBrandedId<TaskId>(obj.value['taskId'], 'requestDecision.taskId')
    if (!t.ok) return t
    opt.taskId = t.value
  }
  if (obj.value['assignmentId'] !== undefined) {
    const a = validateBrandedId<AssignmentId>(obj.value['assignmentId'], 'requestDecision.assignmentId')
    if (!a.ok) return a
    opt.assignmentId = a.value
  }
  if (obj.value['runId'] !== undefined) {
    const r = validateBrandedId<RunId>(obj.value['runId'], 'requestDecision.runId')
    if (!r.ok) return r
    opt.runId = r.value
  }
  if (obj.value['attemptId'] !== undefined) {
    const at = validateBrandedId<AttemptId>(obj.value['attemptId'], 'requestDecision.attemptId')
    if (!at.ok) return at
    opt.attemptId = at.value
  }
  return ok({
    requestId: requestId.value,
    target: target.value,
    nativeRequestId: nativeRequestId.value,
    actionDigest: actionDigest.value,
    sessionGeneration: sessionGeneration.value,
    scopeId: scopeId.value,
    expiresAt: expiresAt.value,
    ...opt,
  })
}

/** Validates `RespondDecisionInputV1` strictly (revision CAS, expectedActionDigest, matching nested decisionId). */
export function validateRespondDecisionInput(value: unknown): ResultV1<RespondDecisionInputV1> {
  const obj = validateStrictKeys(
    value,
    ['requestId', 'decisionId', 'revision', 'expectedActionDigest', 'decision'],
    'respondDecision',
  )
  if (!obj.ok) return obj
  const requestId = validateBrandedId<RequestId>(obj.value['requestId'], 'respondDecision.requestId')
  if (!requestId.ok) return requestId
  const decisionId = validateBrandedId<DecisionId>(obj.value['decisionId'], 'respondDecision.decisionId')
  if (!decisionId.ok) return decisionId
  const revision = validateNonNegativeSafeInt(obj.value['revision'], 'respondDecision.revision')
  if (!revision.ok) return revision
  const digest = validateUnicodeText(obj.value['expectedActionDigest'], 'respondDecision.expectedActionDigest')
  if (!digest.ok) return digest
  const decision = validateDecisionPayload(obj.value['decision'], 'respondDecision.decision')
  if (!decision.ok) return decision
  if (decision.value.decisionId !== undefined && decision.value.decisionId !== decisionId.value) {
    return fail(conductableError('INVALID', 'respondDecision.decision.decisionId must match respondDecision.decisionId'))
  }
  return ok({
    requestId: requestId.value,
    decisionId: decisionId.value,
    revision: revision.value as Revision,
    expectedActionDigest: digest.value,
    decision: decision.value,
  })
}

/** Validates `EscalateDecisionInputV1` strictly. */
export function validateEscalateDecisionInput(value: unknown): ResultV1<EscalateDecisionInputV1> {
  const obj = validateStrictKeys(value, ['requestId', 'decisionId', 'revision', 'reason'], 'escalateDecision')
  if (!obj.ok) return obj
  const requestId = validateBrandedId<RequestId>(obj.value['requestId'], 'escalateDecision.requestId')
  if (!requestId.ok) return requestId
  const decisionId = validateBrandedId<DecisionId>(obj.value['decisionId'], 'escalateDecision.decisionId')
  if (!decisionId.ok) return decisionId
  const revision = validateNonNegativeSafeInt(obj.value['revision'], 'escalateDecision.revision')
  if (!revision.ok) return revision
  const reason = validateUnicodeText(obj.value['reason'], 'escalateDecision.reason')
  if (!reason.ok) return reason
  return ok({
    requestId: requestId.value,
    decisionId: decisionId.value,
    revision: revision.value as Revision,
    reason: reason.value,
  })
}

/** Validates `CancelDecisionInputV1` strictly. */
export function validateCancelDecisionInput(value: unknown): ResultV1<CancelDecisionInputV1> {
  const obj = validateStrictKeys(value, ['requestId', 'decisionId', 'revision', 'reason'], 'cancelDecision')
  if (!obj.ok) return obj
  const requestId = validateBrandedId<RequestId>(obj.value['requestId'], 'cancelDecision.requestId')
  if (!requestId.ok) return requestId
  const decisionId = validateBrandedId<DecisionId>(obj.value['decisionId'], 'cancelDecision.decisionId')
  if (!decisionId.ok) return decisionId
  const revision = validateNonNegativeSafeInt(obj.value['revision'], 'cancelDecision.revision')
  if (!revision.ok) return revision
  if (obj.value['reason'] !== undefined) {
    const reason = validateUnicodeText(obj.value['reason'], 'cancelDecision.reason')
    if (!reason.ok) return reason
    return ok({
      requestId: requestId.value,
      decisionId: decisionId.value,
      revision: revision.value as Revision,
      reason: reason.value,
    })
  }
  return ok({
    requestId: requestId.value,
    decisionId: decisionId.value,
    revision: revision.value as Revision,
  })
}

/** Validates `ReconcileDecisionInputV1` strictly. */
export function validateReconcileDecisionInput(value: unknown): ResultV1<ReconcileDecisionInputV1> {
  const obj = validateStrictKeys(value, ['requestId', 'decisionId'], 'reconcileDecision')
  if (!obj.ok) return obj
  const requestId = validateBrandedId<RequestId>(obj.value['requestId'], 'reconcileDecision.requestId')
  if (!requestId.ok) return requestId
  const decisionId = validateBrandedId<DecisionId>(obj.value['decisionId'], 'reconcileDecision.decisionId')
  if (!decisionId.ok) return decisionId
  return ok({ requestId: requestId.value, decisionId: decisionId.value })
}
