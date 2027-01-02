/**
 * Bound coordination view (`BoundClientV1.coordination`), ordered event subscription, and the
 * coordination registry under `COORDINATION_SERVICE_KEY` (R04; spec pp.14, 27; ADR-0007; ADR-0010).
 */
import type { Cursor, Disposer, PageV1, ResultV1 } from '../common/index.js'
import './decisions.js'
import type { ParticipantId, ScopeId } from '../organization/types.js'
import type {
  AssignmentRecordV1,
  AttemptRecordV1,
  CoordinationEventV1,
  ExecutionLeaseV1,
  RunRecordV1,
  TaskRecordV1,
  TaskReportRecordV1,
} from './records.js'
import type {
  AssignmentCommandReceiptV1,
  AttachTurnInputV1,
  AttemptCommandReceiptV1,
  CancelTaskInputV1,
  ClaimAssignmentInputV1,
  CompleteTaskInputV1,
  CreateTaskInputV1,
  DelegateTaskInputV1,
  GetSessionLeaseQueryV1,
  GetTaskQueryV1,
  ListAssignmentsQueryV1,
  ListAttemptsQueryV1,
  ListReportsQueryV1,
  ListRunsQueryV1,
  ListTasksQueryV1,
  QueryReportsQueryV1,
  RecordAttemptOutcomeInputV1,
  ReportCommandReceiptV1,
  RetryAttemptInputV1,
  RunCommandReceiptV1,
  StartRunInputV1,
  SubmitReportInputV1,
  TaskCommandReceiptV1,
} from './requests.js'
import type { ReportingPolicyId, TaskId } from './types.js'

/** Named read-only queries of the bound coordination view (never wake agents). */
export interface CoordinationQueriesV1 {
  /** Fetches one task by ID. */
  getTask: { readonly input: GetTaskQueryV1; readonly output: TaskRecordV1 }
  /** Lists tasks matching optional scope/state/parent filters. */
  listTasks: { readonly input: ListTasksQueryV1; readonly output: PageV1<TaskRecordV1> }
  /** Lists assignments for a task or participant. */
  listAssignments: { readonly input: ListAssignmentsQueryV1; readonly output: PageV1<AssignmentRecordV1> }
  /** Lists runs for a task or assignment. */
  listRuns: { readonly input: ListRunsQueryV1; readonly output: PageV1<RunRecordV1> }
  /** Lists attempts for a run. */
  listAttempts: { readonly input: ListAttemptsQueryV1; readonly output: PageV1<AttemptRecordV1> }
  /** Lists independent reports submitted for a task. */
  listReports: { readonly input: ListReportsQueryV1; readonly output: PageV1<TaskReportRecordV1> }
  /** Lists independent reports matching optional task, scope, and/or recipient filters. */
  queryReports: { readonly input: QueryReportsQueryV1; readonly output: PageV1<TaskReportRecordV1> }
  /** Inspects the active execution lease held on a session, or `null` when idle. */
  getSessionLease: { readonly input: GetSessionLeaseQueryV1; readonly output: ExecutionLeaseV1 | null }
}

/** Named commands of the bound coordination view (idempotent via command ledger). */
export interface CoordinationCommandsV1 {
  /** Creates a new coordination task. */
  createTask: { readonly input: CreateTaskInputV1; readonly output: TaskCommandReceiptV1 }
  /** Delegates a task to a participant (with optional task-scoped cross-team grant). */
  delegate: { readonly input: DelegateTaskInputV1; readonly output: AssignmentCommandReceiptV1 }
  /** Claims an exclusive task (atomic CAS) or accepts a collaborative assignment. */
  claimAssignment: { readonly input: ClaimAssignmentInputV1; readonly output: AssignmentCommandReceiptV1 }
  /** Acquires the per-session execution lease and starts Run + Attempt #1. */
  startRun: { readonly input: StartRunInputV1; readonly output: RunCommandReceiptV1 }
  /** Correlates a harness turn/execution onto an attempt. */
  attachTurn: { readonly input: AttachTurnInputV1; readonly output: AttemptCommandReceiptV1 }
  /** Records an attempt outcome (never completes the task). */
  recordAttemptOutcome: { readonly input: RecordAttemptOutcomeInputV1; readonly output: AttemptCommandReceiptV1 }
  /** Allocates a bounded retry attempt with reason and evidence (blocks blind retry on `in-doubt`). */
  retryAttempt: { readonly input: RetryAttemptInputV1; readonly output: RunCommandReceiptV1 }
  /** Submits an independent report along `reportRoutes` without mutating org lineage. */
  submitReport: { readonly input: SubmitReportInputV1; readonly output: ReportCommandReceiptV1 }
  /** Explicitly completes a task with evidence and revision CAS (immediately fences task grants). */
  completeTask: { readonly input: CompleteTaskInputV1; readonly output: TaskCommandReceiptV1 }
  /** Explicitly cancels a task with revision CAS (immediately fences task grants). */
  cancelTask: { readonly input: CancelTaskInputV1; readonly output: TaskCommandReceiptV1 }
}

/** Subscription filter for `CoordinationClientV1.subscribe`. */
export interface CoordinationSubscriptionV1 {
  /** Optional scope filter. */
  readonly scopeId?: ScopeId
  /** Optional task filter. */
  readonly taskId?: TaskId
  /** Optional cursor to replay committed events after before streaming live. */
  readonly after?: Cursor
}

/** Coordination operations exposed on `BoundClientV1.coordination`. */
export interface CoordinationClientV1 {
  /** Runs a read-only query; `FORBIDDEN` once the client is invalidated. */
  query<K extends keyof CoordinationQueriesV1>(
    name: K,
    input: CoordinationQueriesV1[K]['input'],
  ): Promise<ResultV1<CoordinationQueriesV1[K]['output']>>
  /** Runs a command; a reused requestId with a different payload returns `CONFLICT`. */
  command<K extends keyof CoordinationCommandsV1>(
    name: K,
    input: CoordinationCommandsV1[K]['input'],
  ): Promise<ResultV1<CoordinationCommandsV1[K]['output']>>
  /** Subscribes to ordered coordination events; ends immediately when the client is invalidated. */
  subscribe(filter: CoordinationSubscriptionV1, listener: (event: CoordinationEventV1) => void): Disposer
}

/** Extensible reporting policy registered via `CoordinationRegistryV1.register('reportingPolicy', ...)` (spec p.14). */
export interface ReportingPolicyV1 {
  /** Unique policy identifier. */
  readonly id: ReportingPolicyId
  /** Resolves the final recipient list for a report without mutating organization lineage. */
  resolveRecipients(task: TaskRecordV1, requestedRecipients: readonly ParticipantId[]): readonly ParticipantId[]
}

/** Extensible map of coordination registry kinds (other slices extend via declaration merging, e.g. `escalationPolicy`). */
export interface CoordinationRegistryMapV1 {
  /** Custom task report routing policy (`spec p.14`). */
  readonly reportingPolicy: ReportingPolicyV1
}

/** Registrations accepted under `COORDINATION_SERVICE_KEY`; operations go through `BoundClientV1.coordination`. */
export interface CoordinationRegistryV1 {
  /** Registers a coordination policy by discriminated kind; duplicate active IDs throw `ConductableErrorV1('CONFLICT')`. */
  register<K extends keyof CoordinationRegistryMapV1>(
    kind: K,
    policy: CoordinationRegistryMapV1[K],
  ): Disposer
}
