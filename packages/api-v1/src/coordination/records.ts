/**
 * Distinct persisted DTO records and subscription events for `@conductable/api-v1/coordination`
 * (R04; spec pp.13, 27; ADR-0010).
 *
 * Task, Assignment, Run, Attempt, ExecutionLease, and TaskReport are separate JSON-serializable
 * objects carrying ISO-8601 timestamps, integer revisions, and no live handles or secrets.
 */
import type { Cursor, IsoTimestamp, RequestId } from '../common/index.js'
import type { GrantId, ParticipantId, ScopeId } from '../organization/types.js'
import type { ExecutionRef, SessionRef } from '../session/index.js'
import type {
  AssignmentId,
  AssignmentState,
  AttemptId,
  AttemptState,
  EvidenceRefV1,
  LeaseId,
  ReportDeliveryStatus,
  ReportId,
  RunId,
  RunState,
  TaskCompletionCriteriaV1,
  TaskId,
  TaskMode,
  TaskState,
} from './types.js'

/** Coordination task: temporary organizational overlay, never closed automatically by turn end. */
export interface TaskRecordV1 {
  /** Stable task identifier. */
  readonly id: TaskId
  /** Organization scope owning this task. */
  readonly scopeId: ScopeId
  /** Participant who created the task (stamped by the host from `AccessPrincipalV1`). */
  readonly requester: ParticipantId
  /** Current task owner participant. */
  readonly owner: ParticipantId
  /** Optional parent task for decomposition. */
  readonly parentTaskId?: TaskId
  /** Short task title. */
  readonly title: string
  /** Task goal description. */
  readonly goal: string
  /** Exclusive (atomic CAS claim) or collaborative (multiple explicit assignees). */
  readonly mode: TaskMode
  /** Explicit completion criteria. */
  readonly completionCriteria: TaskCompletionCriteriaV1
  /** Independent report recipient routes (do not mutate organization lineage). */
  readonly reportRoutes: readonly ParticipantId[]
  /** Current lifecycle state. */
  readonly state: TaskState
  /** Explicit completion evidence (present when `state === 'completed'`). */
  readonly completionEvidence?: EvidenceRefV1
  /** Optional reviewer evidence recorded at completion. */
  readonly reviewerEvidence?: EvidenceRefV1
  /** Cancellation reason (present when `state === 'cancelled'`). */
  readonly cancelReason?: string
  /** Monotonic optimistic-concurrency revision. */
  readonly revision: number
  /** Creation timestamp (ISO-8601). */
  readonly createdAt: IsoTimestamp
  /** Last update timestamp (ISO-8601). */
  readonly updatedAt: IsoTimestamp
}

/** Assignment linking one task to one participant (exclusive or collaborative). */
export interface AssignmentRecordV1 {
  /** Stable assignment identifier. */
  readonly id: AssignmentId
  /** Owning task identifier. */
  readonly taskId: TaskId
  /** Assigned participant. */
  readonly participantId: ParticipantId
  /** Assignment mode matching the task. */
  readonly mode: TaskMode
  /** Assignment lifecycle state. */
  readonly state: AssignmentState
  /** Optional task-scoped cross-team grant identifier in `@conductable/organization`. */
  readonly grantId?: GrantId
  /** Active execution lease identifier while a run is executing for this assignment. */
  readonly leaseId?: LeaseId
  /** Monotonic optimistic-concurrency revision. */
  readonly revision: number
  /** Creation timestamp (ISO-8601). */
  readonly createdAt: IsoTimestamp
  /** Last update timestamp (ISO-8601). */
  readonly updatedAt: IsoTimestamp
}

/** Per-session active execution lease enforcing at most one active execution per `SessionRef`. */
export interface ExecutionLeaseV1 {
  /** Stable lease identifier. */
  readonly leaseId: LeaseId
  /** Session holding the active lease. */
  readonly sessionRef: SessionRef
  /** Assignment being executed under this lease. */
  readonly assignmentId: AssignmentId
  /** Run holding this lease. */
  readonly runId: RunId
  /** Attempt holding this lease. */
  readonly attemptId: AttemptId
  /** Provider generation at lease acquisition (used to fence stale leases on restart). */
  readonly providerGeneration: number
  /** Lease acquisition timestamp (ISO-8601). */
  readonly acquiredAt: IsoTimestamp
  /** Lease expiry timestamp (ISO-8601). */
  readonly expiresAt: IsoTimestamp
}

/** Logical execution run bound to an assignment and a session. */
export interface RunRecordV1 {
  /** Stable run identifier. */
  readonly id: RunId
  /** Owning task identifier. */
  readonly taskId: TaskId
  /** Owning assignment identifier. */
  readonly assignmentId: AssignmentId
  /** Session executing this run. */
  readonly sessionRef: SessionRef
  /** Current run state. */
  readonly state: RunState
  /** Maximum bounded attempts permitted for this run. */
  readonly maxAttempts: number
  /** Number of attempts created so far (1-based). */
  readonly attemptCount: number
  /** Optional terminal result evidence reference. */
  readonly resultRef?: EvidenceRefV1
  /** Monotonic optimistic-concurrency revision. */
  readonly revision: number
  /** Creation timestamp (ISO-8601). */
  readonly createdAt: IsoTimestamp
  /** Last update timestamp (ISO-8601). */
  readonly updatedAt: IsoTimestamp
}

/** One concrete, bounded attempt within a run; each retry allocates a new `AttemptId`. */
export interface AttemptRecordV1 {
  /** Stable attempt identifier. */
  readonly id: AttemptId
  /** Owning run identifier. */
  readonly runId: RunId
  /** 1-based attempt index within the run. */
  readonly index: number
  /** Current attempt state (`in-doubt` blocks blind retry). */
  readonly state: AttemptState
  /** Reason this attempt was started or retried. */
  readonly reason: string
  /** Optional evidence recorded for this attempt. */
  readonly evidence?: EvidenceRefV1
  /** Command request IDs correlated with this attempt. */
  readonly commandIds: readonly RequestId[]
  /** Harness-native turn/execution references correlated with this attempt (one run may span many turns). */
  readonly turnRefs: readonly ExecutionRef[]
  /** Attempt start timestamp (ISO-8601). */
  readonly startedAt: IsoTimestamp
  /** Attempt end timestamp (ISO-8601), when terminal. */
  readonly endedAt?: IsoTimestamp
}

/** Independent task report delivered along `reportRoutes` without mutating organization lineage. */
export interface TaskReportRecordV1 {
  /** Stable report identifier. */
  readonly id: ReportId
  /** Owning task identifier. */
  readonly taskId: TaskId
  /** Optional assignment context. */
  readonly assignmentId?: AssignmentId
  /** Optional run context. */
  readonly runId?: RunId
  /** Optional attempt context. */
  readonly attemptId?: AttemptId
  /** Report author (stamped by the host from `AccessPrincipalV1`). */
  readonly author: ParticipantId
  /** Resolved recipient participants. */
  readonly recipients: readonly ParticipantId[]
  /** Scope in which the report was submitted. */
  readonly scopeId: ScopeId
  /** Human-readable report summary (secret-free). */
  readonly summary: string
  /** Optional structured evidence reference. */
  readonly evidence?: EvidenceRefV1
  /** Delivery state of this report. */
  readonly deliveryStatus: ReportDeliveryStatus
  /** Submission timestamp (ISO-8601). */
  readonly createdAt: IsoTimestamp
}

/** Envelope fields shared by every coordination subscription event. */
interface CoordinationEventBaseV1 {
  /** Monotonic stream cursor for replay/resume. */
  readonly cursor: Cursor
  /** Task associated with this event. */
  readonly taskId: TaskId
  /** Scope associated with this event. */
  readonly scopeId: ScopeId
  /** Event occurrence timestamp (ISO-8601). */
  readonly occurredAt: IsoTimestamp
}

/** Discriminated union of ordered coordination events delivered to `CoordinationClientV1.subscribe`. */
export type CoordinationEventV1 =
  | (CoordinationEventBaseV1 & { readonly kind: 'task.created'; readonly task: TaskRecordV1 })
  | (CoordinationEventBaseV1 & { readonly kind: 'task.completed'; readonly task: TaskRecordV1 })
  | (CoordinationEventBaseV1 & { readonly kind: 'task.cancelled'; readonly task: TaskRecordV1 })
  | (CoordinationEventBaseV1 & { readonly kind: 'assignment.delegated'; readonly assignment: AssignmentRecordV1 })
  | (CoordinationEventBaseV1 & { readonly kind: 'assignment.claimed'; readonly assignment: AssignmentRecordV1 })
  | (CoordinationEventBaseV1 & {
      readonly kind: 'run.started'
      readonly run: RunRecordV1
      readonly attempt: AttemptRecordV1
      readonly lease: ExecutionLeaseV1
    })
  | (CoordinationEventBaseV1 & { readonly kind: 'attempt.updated'; readonly attempt: AttemptRecordV1 })
  | (CoordinationEventBaseV1 & { readonly kind: 'attempt.retried'; readonly run: RunRecordV1; readonly attempt: AttemptRecordV1 })
  | (CoordinationEventBaseV1 & { readonly kind: 'report.submitted'; readonly report: TaskReportRecordV1 })
