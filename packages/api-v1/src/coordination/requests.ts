/**
 * Identity-free query and command inputs, receipts, and strict runtime validators for
 * `@conductable/api-v1/coordination` (R04; spec pp.14, 27; ADR-0007 §§1-2, 7; ADR-0010).
 *
 * No request carries `caller`, `sender`, `reader`, `from`, `actor`, `owner`, `requester`, `author`,
 * `hopCount`, or `causationId`: identity is always stamped from the bound `AccessPrincipalV1`.
 */
import {
  conductableError,
  fail,
  ok,
  type IsoTimestamp,
  type PageQueryV1,
  type RequestId,
  type ResultV1,
} from '../common/index.js'
import type { ParticipantId, ScopeId } from '../organization/types.js'
import type { ExecutionRef, SessionRef } from '../session/index.js'
import {
  validateBrandedId,
  validatePositiveSafeInt,
  validateStrictKeys,
  validateUnicodeText,
} from './validation.js'
import type {
  AssignmentRecordV1,
  AttemptRecordV1,
  ExecutionLeaseV1,
  RunRecordV1,
  TaskRecordV1,
  TaskReportRecordV1,
} from './records.js'
import type {
  AssignmentId,
  AttemptId,
  EvidenceRefV1,
  RunId,
  TaskCompletionCriteriaV1,
  TaskId,
  TaskMode,
  TaskState,
} from './types.js'

/** Query input for fetching one task by ID. */
export interface GetTaskQueryV1 {
  /** Task identifier. */
  readonly taskId: TaskId
}

/** Paginated query input for listing tasks within a scope or state. */
export interface ListTasksQueryV1 extends PageQueryV1 {
  /** Optional scope filter. */
  readonly scopeId?: ScopeId
  /** Optional task state filter. */
  readonly state?: TaskState
  /** Optional parent task filter. */
  readonly parentTaskId?: TaskId
}

/** Paginated query input for listing assignments for a task or participant. */
export interface ListAssignmentsQueryV1 extends PageQueryV1 {
  /** Optional task filter. */
  readonly taskId?: TaskId
  /** Optional assignee filter. */
  readonly participantId?: ParticipantId
}

/** Paginated query input for listing runs for a task or assignment. */
export interface ListRunsQueryV1 extends PageQueryV1 {
  /** Optional task filter. */
  readonly taskId?: TaskId
  /** Optional assignment filter. */
  readonly assignmentId?: AssignmentId
}

/** Paginated query input for listing attempts for a run. */
export interface ListAttemptsQueryV1 extends PageQueryV1 {
  /** Run identifier. */
  readonly runId: RunId
}

/** Paginated query input for listing independent reports for a task. */
export interface ListReportsQueryV1 extends PageQueryV1 {
  /** Task identifier. */
  readonly taskId: TaskId
}

/**
 * Paginated query input for listing independent reports across tasks by optional task, scope,
 * and/or recipient filter (additive UI capability query; keeps `ListReportsQueryV1` non-breaking).
 * Results are filtered per report by the bound principal's read authority; naming another
 * `recipientId` narrows matching reports and never widens visibility.
 */
export interface QueryReportsQueryV1 extends PageQueryV1 {
  /** Optional task identifier filter. */
  readonly taskId?: TaskId
  /** Optional organization scope filter. */
  readonly scopeId?: ScopeId
  /** Optional report recipient participant filter. */
  readonly recipientId?: ParticipantId
}

/** Query input for inspecting the active execution lease on a session, if any. */
export interface GetSessionLeaseQueryV1 {
  /** Session reference to inspect. */
  readonly sessionRef: SessionRef
}

/** Command input for creating a task (`requester` and initial `owner` come from `AccessPrincipalV1`). */
export interface CreateTaskInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Organization scope owning the task. */
  readonly scopeId: ScopeId
  /** Optional parent task for decomposition. */
  readonly parentTaskId?: TaskId
  /** Short task title. */
  readonly title: string
  /** Task goal description. */
  readonly goal: string
  /** Exclusive (atomic CAS claim) or collaborative (multiple assignees). */
  readonly mode: TaskMode
  /** Explicit completion criteria. */
  readonly completionCriteria: TaskCompletionCriteriaV1
  /** Optional independent report recipient routes. */
  readonly reportRoutes?: readonly ParticipantId[]
}

/** Command input for delegating a task to a participant (with optional task-scoped cross-team grant). */
export interface DelegateTaskInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Task being delegated. */
  readonly taskId: TaskId
  /** Target assignee participant. */
  readonly participantId: ParticipantId
  /** Optional expiry for a task-scoped cross-team grant (ISO-8601). */
  readonly grantExpiresAt?: IsoTimestamp
  /** Optional capabilities requested on the task-scoped grant (bounded by delegator authority). */
  readonly grantCapabilities?: readonly string[]
}

/** Command input for claiming an exclusive task (atomic CAS) or accepting a collaborative assignment. */
export interface ClaimAssignmentInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Task being claimed. */
  readonly taskId: TaskId
  /** Specific offered assignment ID, when accepting an explicit offer. */
  readonly assignmentId?: AssignmentId
  /** Optional optimistic-concurrency task revision check. */
  readonly expectedRevision?: number
}

/** Command input for starting a logical Run + Attempt #1 under an active per-session execution lease. */
export interface StartRunInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Assignment authorizing this run. */
  readonly assignmentId: AssignmentId
  /** Session that will hold the exclusive execution lease. */
  readonly sessionRef: SessionRef
  /** Bounded maximum attempts allowed for this run (>= 1). */
  readonly maxAttempts: number
  /** Reason for starting this run. */
  readonly reason: string
  /** Optional execution lease TTL in milliseconds. */
  readonly leaseTtlMs?: number
}

/** Command input for correlating a harness turn/execution reference onto an active attempt. */
export interface AttachTurnInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Target attempt identifier. */
  readonly attemptId: AttemptId
  /** Harness-native execution/turn reference. */
  readonly turnRef: ExecutionRef
  /** Optional session command request ID correlated with this turn. */
  readonly commandId?: RequestId
}

/** Command input for recording a terminal or uncertain outcome on an attempt (never completes the task). */
export interface RecordAttemptOutcomeInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Target attempt identifier. */
  readonly attemptId: AttemptId
  /** Attempt outcome (`in-doubt` blocks blind retry). */
  readonly state: 'completed' | 'failed' | 'in-doubt' | 'cancelled'
  /** Reason for the recorded outcome. */
  readonly reason: string
  /** Optional structured evidence reference. */
  readonly evidence?: EvidenceRefV1
}

/** Command input for allocating a new bounded retry attempt (rejected if `in-doubt` or at `maxAttempts`). */
export interface RetryAttemptInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Run to retry. */
  readonly runId: RunId
  /** Required auditable reason for the retry. */
  readonly reason: string
  /** Required structured evidence justifying the retry. */
  readonly evidence: EvidenceRefV1
  /** Optional execution lease TTL in milliseconds. */
  readonly leaseTtlMs?: number
}

/** Command input for submitting an independent task report (`author` stamped from `AccessPrincipalV1`). */
export interface SubmitReportInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Task being reported on. */
  readonly taskId: TaskId
  /** Optional assignment context. */
  readonly assignmentId?: AssignmentId
  /** Optional run context. */
  readonly runId?: RunId
  /** Optional attempt context. */
  readonly attemptId?: AttemptId
  /** Optional extra authorized recipients in addition to `task.reportRoutes`. */
  readonly recipients?: readonly ParticipantId[]
  /** Human-readable report summary (secret-free). */
  readonly summary: string
  /** Optional structured evidence reference. */
  readonly evidence?: EvidenceRefV1
}

/** Command input for explicitly completing a task with evidence and revision CAS (fences task grants immediately). */
export interface CompleteTaskInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Task to complete. */
  readonly taskId: TaskId
  /** Required optimistic-concurrency revision check. */
  readonly expectedRevision: number
  /** Required completion evidence. */
  readonly evidence: EvidenceRefV1
  /** Optional reviewer evidence (required when `completionCriteria.requiresReviewer` is true). */
  readonly reviewerEvidence?: EvidenceRefV1
}

/** Command input for explicitly cancelling a task with revision CAS (fences task grants immediately). */
export interface CancelTaskInputV1 {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** Task to cancel. */
  readonly taskId: TaskId
  /** Required optimistic-concurrency revision check. */
  readonly expectedRevision: number
  /** Required cancellation reason. */
  readonly reason: string
}

/** Standard idempotent receipt returned by coordination commands after transactional commit. */
export interface CoordinationCommandReceiptV1<T> {
  /** Idempotency key. */
  readonly requestId: RequestId
  /** True when replayed from the caller's command ledger for the same payload digest. */
  readonly replayed: boolean
  /** Committed domain result. */
  readonly data: T
}

/** Result payload for `startRun` and `retryAttempt` receipts. */
export interface RunAttemptLeaseResultV1 {
  /** Updated run record. */
  readonly run: RunRecordV1
  /** Created attempt record. */
  readonly attempt: AttemptRecordV1
  /** Active per-session execution lease. */
  readonly lease: ExecutionLeaseV1
}

/** Result payload for `createTask`, `completeTask`, and `cancelTask` receipts. */
export type TaskCommandReceiptV1 = CoordinationCommandReceiptV1<TaskRecordV1>

/** Result payload for `delegate` and `claimAssignment` receipts. */
export type AssignmentCommandReceiptV1 = CoordinationCommandReceiptV1<AssignmentRecordV1>

/** Result payload for `startRun` and `retryAttempt` receipts. */
export type RunCommandReceiptV1 = CoordinationCommandReceiptV1<RunAttemptLeaseResultV1>

/** Result payload for `attachTurn` and `recordAttemptOutcome` receipts. */
export type AttemptCommandReceiptV1 = CoordinationCommandReceiptV1<AttemptRecordV1>

/** Result payload for `submitReport` receipts. */
export type ReportCommandReceiptV1 = CoordinationCommandReceiptV1<TaskReportRecordV1>

/** Validates a structured `EvidenceRefV1` strictly, returning a fresh snapshot decoupled from caller objects/getters. */
export function validateEvidenceRef(value: unknown, label = 'evidence'): ResultV1<EvidenceRefV1> {
  const checked = validateStrictKeys(value, ['kind', 'summary', 'refId', 'digest'], label)
  if (!checked.ok) return checked
  const rec = checked.value
  const kind = validateUnicodeText(rec['kind'], `${label}.kind`)
  if (!kind.ok) return kind
  const summary = validateUnicodeText(rec['summary'], `${label}.summary`)
  if (!summary.ok) return summary
  let refId: string | undefined
  if (rec['refId'] !== undefined) {
    const validatedRefId = validateBrandedId(rec['refId'], `${label}.refId`)
    if (!validatedRefId.ok) return validatedRefId
    refId = validatedRefId.value
  }
  let digest: string | undefined
  if (rec['digest'] !== undefined) {
    const validatedDigest = validateUnicodeText(rec['digest'], `${label}.digest`)
    if (!validatedDigest.ok) return validatedDigest
    digest = validatedDigest.value
  }
  return ok({
    kind: kind.value,
    summary: summary.value,
    ...(refId !== undefined ? { refId } : {}),
    ...(digest !== undefined ? { digest } : {}),
  })
}

/** Validates `CreateTaskInputV1` strictly, returning a fresh snapshot decoupled from caller objects/arrays. */
export function validateCreateTaskInput(value: unknown): ResultV1<CreateTaskInputV1> {
  const checked = validateStrictKeys(
    value,
    ['requestId', 'scopeId', 'parentTaskId', 'title', 'goal', 'mode', 'completionCriteria', 'reportRoutes'],
    'createTask',
  )
  if (!checked.ok) return checked
  const rec = checked.value
  const reqId = validateBrandedId<RequestId>(rec['requestId'], 'createTask.requestId')
  if (!reqId.ok) return reqId
  const scopeId = validateBrandedId<ScopeId>(rec['scopeId'], 'createTask.scopeId')
  if (!scopeId.ok) return scopeId
  let parentTaskId: TaskId | undefined
  if (rec['parentTaskId'] !== undefined) {
    const parentId = validateBrandedId<TaskId>(rec['parentTaskId'], 'createTask.parentTaskId')
    if (!parentId.ok) return parentId
    parentTaskId = parentId.value
  }
  const title = validateUnicodeText(rec['title'], 'createTask.title')
  if (!title.ok) return title
  const goal = validateUnicodeText(rec['goal'], 'createTask.goal')
  if (!goal.ok) return goal
  const mode = rec['mode']
  if (mode !== 'exclusive' && mode !== 'collaborative') {
    return fail(conductableError('INVALID', 'createTask.mode must be exclusive or collaborative'))
  }
  const criteria = validateStrictKeys(rec['completionCriteria'], ['summary', 'requiresReviewer'], 'createTask.completionCriteria')
  if (!criteria.ok) return criteria
  const criteriaSummary = validateUnicodeText(criteria.value['summary'], 'createTask.completionCriteria.summary')
  if (!criteriaSummary.ok) return criteriaSummary
  const requiresReviewer = criteria.value['requiresReviewer']
  if (typeof requiresReviewer !== 'boolean') {
    return fail(conductableError('INVALID', 'createTask.completionCriteria.requiresReviewer must be a boolean'))
  }
  let reportRoutes: readonly ParticipantId[] | undefined
  if (rec['reportRoutes'] !== undefined) {
    if (!Array.isArray(rec['reportRoutes'])) {
      return fail(conductableError('INVALID', 'createTask.reportRoutes must be an array'))
    }
    const routes: ParticipantId[] = []
    for (const route of rec['reportRoutes']) {
      const checkedRoute = validateBrandedId<ParticipantId>(route, 'createTask.reportRoutes[]')
      if (!checkedRoute.ok) return checkedRoute
      routes.push(checkedRoute.value)
    }
    reportRoutes = routes
  }
  return ok({
    requestId: reqId.value,
    scopeId: scopeId.value,
    ...(parentTaskId !== undefined ? { parentTaskId } : {}),
    title: title.value,
    goal: goal.value,
    mode,
    completionCriteria: {
      summary: criteriaSummary.value,
      requiresReviewer,
    },
    ...(reportRoutes !== undefined ? { reportRoutes } : {}),
  })
}

/** Validates `CompleteTaskInputV1` strictly, returning a fresh snapshot decoupled from caller objects/getters. */
export function validateCompleteTaskInput(value: unknown): ResultV1<CompleteTaskInputV1> {
  const checked = validateStrictKeys(
    value,
    ['requestId', 'taskId', 'expectedRevision', 'evidence', 'reviewerEvidence'],
    'completeTask',
  )
  if (!checked.ok) return checked
  const rec = checked.value
  const reqId = validateBrandedId<RequestId>(rec['requestId'], 'completeTask.requestId')
  if (!reqId.ok) return reqId
  const taskId = validateBrandedId<TaskId>(rec['taskId'], 'completeTask.taskId')
  if (!taskId.ok) return taskId
  const rev = validatePositiveSafeInt(rec['expectedRevision'], 'completeTask.expectedRevision')
  if (!rev.ok) return rev
  const evidence = validateEvidenceRef(rec['evidence'], 'completeTask.evidence')
  if (!evidence.ok) return evidence
  let reviewerEvidence: EvidenceRefV1 | undefined
  if (rec['reviewerEvidence'] !== undefined) {
    const reviewer = validateEvidenceRef(rec['reviewerEvidence'], 'completeTask.reviewerEvidence')
    if (!reviewer.ok) return reviewer
    reviewerEvidence = reviewer.value
  }
  return ok({
    requestId: reqId.value,
    taskId: taskId.value,
    expectedRevision: rev.value,
    evidence: evidence.value,
    ...(reviewerEvidence !== undefined ? { reviewerEvidence } : {}),
  })
}

/** Validates `RetryAttemptInputV1` strictly, returning a fresh snapshot decoupled from caller objects/getters. */
export function validateRetryAttemptInput(value: unknown): ResultV1<RetryAttemptInputV1> {
  const checked = validateStrictKeys(value, ['requestId', 'runId', 'reason', 'evidence', 'leaseTtlMs'], 'retryAttempt')
  if (!checked.ok) return checked
  const rec = checked.value
  const reqId = validateBrandedId<RequestId>(rec['requestId'], 'retryAttempt.requestId')
  if (!reqId.ok) return reqId
  const runId = validateBrandedId<RunId>(rec['runId'], 'retryAttempt.runId')
  if (!runId.ok) return runId
  const reason = validateUnicodeText(rec['reason'], 'retryAttempt.reason')
  if (!reason.ok) return reason
  const evidence = validateEvidenceRef(rec['evidence'], 'retryAttempt.evidence')
  if (!evidence.ok) return evidence
  let leaseTtlMs: number | undefined
  if (rec['leaseTtlMs'] !== undefined) {
    const ttl = validatePositiveSafeInt(rec['leaseTtlMs'], 'retryAttempt.leaseTtlMs')
    if (!ttl.ok) return ttl
    leaseTtlMs = ttl.value
  }
  return ok({
    requestId: reqId.value,
    runId: runId.value,
    reason: reason.value,
    evidence: evidence.value,
    ...(leaseTtlMs !== undefined ? { leaseTtlMs } : {}),
  })
}
