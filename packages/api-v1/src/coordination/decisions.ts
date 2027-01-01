/**
 * Decision DTOs, events, escalation policy SPI, strict validators, and declaration-merged
 * `CoordinationQueriesV1` / `CoordinationCommandsV1` / `CoordinationRegistryMapV1` extensions
 * for `@conductable/api-v1/coordination` (spec pp.28, 36; ADR-0007, ADR-0011 §1).
 * Reuses shared validation primitives from `./validation.js` and task IDs from `./types.js`.
 */
import {
  conductableError,
  fail,
  ok,
  type Brand,
  type Cursor,
  type IsoTimestamp,
  type PageQueryV1,
  type PageV1,
  type RequestId,
  type ResultV1,
  type Revision,
} from '../common/index.js'
import type { ParticipantId, ScopeId } from '../organization/types.js'
import type {
  NativeSessionId,
  ProviderInstanceId,
  RequestDecisionV1,
  SessionId,
  SessionRef,
} from '../session/index.js'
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

/** Opaque durable identifier of a Decision; preserved across arbitrarily deep serial escalation (spec p.28). */
export type DecisionId = Brand<string, 'DecisionId'>

/** Opaque identifier of a registered `EscalationPolicyV1`. */
export type EscalationPolicyId = Brand<string, 'EscalationPolicyId'>

/** Validates and brands a non-empty well-formed Unicode string as `DecisionId`. */
export function asDecisionId(raw: string): DecisionId {
  const res = validateBrandedId<DecisionId>(raw, 'DecisionId')
  if (!res.ok) throw res.error
  return res.value
}

/** Validates and brands a non-empty well-formed Unicode string as `EscalationPolicyId`. */
export function asEscalationPolicyId(raw: string): EscalationPolicyId {
  const res = validateBrandedId<EscalationPolicyId>(raw, 'EscalationPolicyId')
  if (!res.ok) throw res.error
  return res.value
}

/** Durable lifecycle statuses of a Decision (spec p.28). */
export const DECISION_STATUSES = ['pending', 'approved', 'denied', 'expired', 'cancelled'] as const

/** Union of durable Decision lifecycle statuses. */
export type DecisionStatus = (typeof DECISION_STATUSES)[number]

/** Native-request apply states, kept distinct from business decision status (spec p.28). */
export const DECISION_APPLY_STATES = ['not-applied', 'pending', 'applied', 'in-doubt'] as const

/** Union of native-request apply states. */
export type DecisionApplyState = (typeof DECISION_APPLY_STATES)[number]

/** Kind of approver occupying one stage in a Decision escalation route. */
export const DECISION_STAGE_KINDS = ['policy', 'conductor', 'human'] as const

/** Union of route stage kinds. */
export type DecisionStageKind = (typeof DECISION_STAGE_KINDS)[number]

/** One serial stage in a Decision escalation route; structure reserves room for future quorum policies. */
export interface DecisionRouteStageV1 {
  /** Zero-based stage position in the route. */
  readonly stageIndex: number
  /** Organization participant responsible for this stage. */
  readonly approverId: ParticipantId
  /** Approver role at this stage (`policy`, `conductor`, or `human`). */
  readonly kind: DecisionStageKind
  /** Optional approval domain used for multi-human routing (e.g. `security`, `deploy`). */
  readonly domain?: string
  /** Optional policy identifier that selected this stage. */
  readonly policyRef?: EscalationPolicyId
}

/** Durable Decision aggregate DTO (spec p.28; JSON-serializable, no secrets or live handles). */
export interface DecisionV1 {
  /** Stable Decision identifier preserved across all escalation hops. */
  readonly id: DecisionId
  /** Participant whose session originated the native request. */
  readonly requester: ParticipantId
  /** Organization scope governing authorization for this Decision. */
  readonly scopeId: ScopeId
  /** Target runtime session owning the native request. */
  readonly target: SessionRef
  /** Harness-native request identifier bound to this Decision. */
  readonly nativeRequestId: string
  /** Canonical action digest bound to the native request (spec p.28). */
  readonly actionDigest: string
  /** Provider/session generation at the time the native request opened. */
  readonly sessionGeneration: number
  /** Ordered escalation stages computed by deterministic policy. */
  readonly route: readonly DecisionRouteStageV1[]
  /** Zero-based index of the currently active stage in `route`. */
  readonly currentStage: number
  /** Monotonic optimistic-concurrency revision for CAS on `respondDecision` / `escalateDecision`. */
  readonly revision: Revision
  /** RFC 3339 deadline after which the Decision expires. */
  readonly expiresAt: IsoTimestamp
  /** Business decision status. */
  readonly status: DecisionStatus
  /** Native-request apply state (confirmed only via `SessionClientV1.query('commandStatus', ...)`). */
  readonly applyState: DecisionApplyState
  /** Optional approval domain label for multi-human routing. */
  readonly domain?: string
  /** Optional linked task identifier (R04). */
  readonly taskId?: TaskId
  /** Optional linked assignment identifier (R04). */
  readonly assignmentId?: AssignmentId
  /** Optional linked run identifier (R04). */
  readonly runId?: RunId
  /** Optional linked attempt identifier (R04). */
  readonly attemptId?: AttemptId
  /** When the Decision was created. */
  readonly createdAt: IsoTimestamp
  /** When the Decision was last updated. */
  readonly updatedAt: IsoTimestamp
  /** Participant that recorded the final approval/denial, when decided. */
  readonly decidedBy?: ParticipantId
  /** Timestamp when the final approval/denial was recorded. */
  readonly decidedAt?: IsoTimestamp
  /** Final decision payload recorded when `status` is `approved` or `denied`. */
  readonly decision?: RequestDecisionV1
}

/** Deterministic route explanation returned by `explainDecisionRoute` (spec p.28). */
export interface DecisionRouteExplanationV1 {
  /** Decision identifier. */
  readonly decisionId: DecisionId
  /** Currently active stage index. */
  readonly currentStage: number
  /** Full ordered route stages. */
  readonly route: readonly DecisionRouteStageV1[]
  /** Policy that produced the route, if any. */
  readonly matchedPolicyId?: EscalationPolicyId
  /** Matched approval domain, if any. */
  readonly domain?: string
  /** Human-readable deterministic explanation of why this route was chosen. */
  readonly reason: string
}

/** Shared envelope fields of every `DecisionEventV1`. */
export interface DecisionEventBaseV1 {
  /** Logical event producer identifier. */
  readonly source: string
  /** Monotonic sequence number within the coordination event stream. */
  readonly sequence: number
  /** When the event was committed. */
  readonly occurredAt: IsoTimestamp
  /** Affected Decision identifier. */
  readonly decisionId: DecisionId
  /** Decision revision after this event. */
  readonly revision: Revision
}

/** Structured events emitted by the Decision service (spec pp.14, 28). */
export type DecisionEventV1 =
  | (DecisionEventBaseV1 & {
      /** A new durable Decision was created. */
      readonly kind: 'decision.opened'
      /** Snapshot of the opened Decision. */
      readonly decision: DecisionV1
    })
  | (DecisionEventBaseV1 & {
      /** A pending Decision advanced to a higher escalation stage with the same `DecisionId`. */
      readonly kind: 'decision.escalated'
      /** Previous active stage index. */
      readonly fromStage: number
      /** New active stage index. */
      readonly toStage: number
      /** Reason supplied for escalation. */
      readonly reason: string
    })
  | (DecisionEventBaseV1 & {
      /** A Decision reached `approved` or `denied`. */
      readonly kind: 'decision.decided'
      /** Recorded business status (`approved` or `denied`). */
      readonly status: 'approved' | 'denied'
      /** Participant that made the decision. */
      readonly decidedBy: ParticipantId
    })
  | (DecisionEventBaseV1 & {
      /** The native-request apply state transitioned. */
      readonly kind: 'decision.applyUpdated'
      /** New apply state. */
      readonly applyState: DecisionApplyState
    })
  | (DecisionEventBaseV1 & {
      /** A Decision expired before being applied. */
      readonly kind: 'decision.expired'
      /** Reason the Decision expired. */
      readonly reason: string
    })
  | (DecisionEventBaseV1 & {
      /** A Decision was explicitly cancelled. */
      readonly kind: 'decision.cancelled'
      /** Optional cancellation reason. */
      readonly reason?: string
    })

/** Discriminant union of all `DecisionEventV1` kinds. */
export type DecisionEventKind = DecisionEventV1['kind']

/** Paged query for pending or filtered Decisions (`listPendingDecisions`). */
export interface ListPendingDecisionsQueryV1 extends PageQueryV1 {
  /** Optional organization scope filter. */
  readonly scopeId?: ScopeId
  /** Optional approver participant filter. */
  readonly approverId?: ParticipantId
  /** Optional status filter; defaults to `'pending'` when omitted. */
  readonly status?: DecisionStatus
}

/** Query input for `getDecision` and `explainDecisionRoute`. */
export interface GetDecisionQueryV1 {
  /** Target Decision identifier. */
  readonly decisionId: DecisionId
}

/** Alias query input for `explainDecisionRoute`. */
export type ExplainDecisionRouteQueryV1 = GetDecisionQueryV1

/** Identity-free input for `requestDecision`; requester identity is derived from the bound principal. */
export interface RequestDecisionInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Target runtime session owning the native request. */
  readonly target: SessionRef
  /** Harness-native request identifier. */
  readonly nativeRequestId: string
  /** Canonical action digest of the native request. */
  readonly actionDigest: string
  /** Provider/session generation of the native request. */
  readonly sessionGeneration: number
  /** Organization scope for authorization and routing. */
  readonly scopeId: ScopeId
  /** Optional approval domain for multi-human routing. */
  readonly domain?: string
  /** RFC 3339 expiration deadline. */
  readonly expiresAt: IsoTimestamp
  /** Optional linked task identifier (R04). */
  readonly taskId?: TaskId
  /** Optional linked assignment identifier (R04). */
  readonly assignmentId?: AssignmentId
  /** Optional linked run identifier (R04). */
  readonly runId?: RunId
  /** Optional linked attempt identifier (R04). */
  readonly attemptId?: AttemptId
}

/** Identity-free input for `respondDecision` with revision CAS and actionDigest binding (spec p.28). */
export interface RespondDecisionInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Target Decision identifier. */
  readonly decisionId: DecisionId
  /** Expected current revision for optimistic concurrency (CAS). */
  readonly revision: Revision
  /** Expected canonical action digest; mismatch fails with `CONFLICT`. */
  readonly expectedActionDigest: string
  /** Approval, denial, or answer payload. */
  readonly decision: RequestDecisionV1
}

/** Identity-free input for `escalateDecision`, preserving the original `DecisionId` (spec p.28). */
export interface EscalateDecisionInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Target Decision identifier. */
  readonly decisionId: DecisionId
  /** Expected current revision for optimistic concurrency (CAS). */
  readonly revision: Revision
  /** Non-empty escalation reason. */
  readonly reason: string
}

/** Identity-free input for `cancelDecision`. */
export interface CancelDecisionInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Target Decision identifier. */
  readonly decisionId: DecisionId
  /** Expected current revision for optimistic concurrency (CAS). */
  readonly revision: Revision
  /** Optional cancellation reason. */
  readonly reason?: string
}

/** Identity-free input for `reconcileDecision`. */
export interface ReconcileDecisionInputV1 {
  /** Caller-chosen idempotency key. */
  readonly requestId: RequestId
  /** Target Decision identifier. */
  readonly decisionId: DecisionId
}

/** Receipt returned by Decision commands. */
export interface DecisionCommandReceiptV1 {
  /** Current durable Decision snapshot after the command. */
  readonly decision: DecisionV1
  /** True when an identical earlier request answered this call without re-executing. */
  readonly replayed: boolean
}

/** Input passed to a deterministic `EscalationPolicyV1` when routing a new Decision. */
export interface EscalationPolicyInputV1 {
  /** Participant whose session originated the request. */
  readonly requester: ParticipantId
  /** Organization scope of the request. */
  readonly scopeId: ScopeId
  /** Target session reference. */
  readonly target: SessionRef
  /** Harness-native request identifier. */
  readonly nativeRequestId: string
  /** Canonical action digest. */
  readonly actionDigest: string
  /** Optional domain label for multi-human routing. */
  readonly domain?: string
}

/** Deterministic route evaluation result returned by `EscalationPolicyV1`. */
export interface EscalationPolicyResultV1 {
  /** Ordered escalation stages (must be non-empty when `autoDecision` is omitted). */
  readonly route: readonly DecisionRouteStageV1[]
  /** Optional deterministic low-risk auto-decision (never expands sandbox or bypasses authority). */
  readonly autoDecision?: RequestDecisionV1
  /** Human-readable explanation recorded for `explainDecisionRoute`. */
  readonly reason: string
}

/** Deterministic escalation policy plugin SPI registered via `CoordinationRegistryV1.register('escalationPolicy', ...)`. */
export interface EscalationPolicyV1 {
  /** Unique policy identifier. */
  readonly id: EscalationPolicyId
  /** Evaluates the escalation route for a new Decision; must be deterministic and side-effect free. */
  evaluate(input: EscalationPolicyInputV1): EscalationPolicyResultV1
}

/** Subscription filter for Decision events. */
export interface DecisionEventFilterV1 {
  /** Optional organization scope filter. */
  readonly scopeId?: ScopeId
  /** Optional single Decision ID filter. */
  readonly decisionId?: DecisionId
  /** Optional subset of Decision event kinds. */
  readonly kinds?: readonly DecisionEventKind[]
}

/** Listener invoked for each authorized `DecisionEventV1`. */
export type DecisionEventListenerV1 = (event: DecisionEventV1) => void

declare module './client.js' {
  interface CoordinationQueriesV1 {
    /** Lists pending (or filtered) Decisions visible to the bound principal. */
    listPendingDecisions: { readonly input: ListPendingDecisionsQueryV1; readonly output: PageV1<DecisionV1> }
    /** Fetches a single Decision by ID; returns `NOT_FOUND` when absent or outside read authority. */
    getDecision: { readonly input: GetDecisionQueryV1; readonly output: DecisionV1 }
    /** Explains the deterministic escalation route for a Decision. */
    explainDecisionRoute: { readonly input: ExplainDecisionRouteQueryV1; readonly output: DecisionRouteExplanationV1 }
  }

  interface CoordinationCommandsV1 {
    /** Opens (or idempotently correlates) a durable Decision for a native request. */
    requestDecision: { readonly input: RequestDecisionInputV1; readonly output: DecisionCommandReceiptV1 }
    /** Records an approval, denial, or answer using revision CAS and `expectedActionDigest`. */
    respondDecision: { readonly input: RespondDecisionInputV1; readonly output: DecisionCommandReceiptV1 }
    /** Advances a pending Decision to the next escalation stage keeping the original `DecisionId`. */
    escalateDecision: { readonly input: EscalateDecisionInputV1; readonly output: DecisionCommandReceiptV1 }
    /** Cancels a pending Decision using revision CAS. */
    cancelDecision: { readonly input: CancelDecisionInputV1; readonly output: DecisionCommandReceiptV1 }
    /** Reconciles an `in-doubt` or pending-apply Decision against live session `commandStatus`. */
    reconcileDecision: { readonly input: ReconcileDecisionInputV1; readonly output: DecisionCommandReceiptV1 }
  }

  interface CoordinationRegistryMapV1 {
    /** Deterministic escalation policy plugin (`spec pp.14, 28`, ADR-0011). */
    readonly escalationPolicy: EscalationPolicyV1
  }
}

function validateTargetRef(value: unknown, label: string): ResultV1<SessionRef> {
  const obj = validateStrictKeys(value, ['id', 'providerInstanceId', 'nativeId'], label)
  if (!obj.ok) return obj
  const id = validateBrandedId<SessionId>(obj.value['id'], `${label}.id`)
  if (!id.ok) return id
  const pid = validateBrandedId<ProviderInstanceId>(obj.value['providerInstanceId'], `${label}.providerInstanceId`)
  if (!pid.ok) return pid
  const nid = validateBrandedId<NativeSessionId>(obj.value['nativeId'], `${label}.nativeId`)
  if (!nid.ok) return nid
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

/** Validates `RequestDecisionInputV1` strictly (rejecting any caller/requester field). */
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

/** Validates `RespondDecisionInputV1` strictly (revision CAS + expectedActionDigest). */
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
