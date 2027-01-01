/**
 * Public v1 IDs, enums, authority actions, and evidence/criteria DTOs for
 * `@conductable/api-v1/coordination` (R04; spec pp.13, 27; ADR-0010).
 *
 * Pure browser-safe types, constants, and branded constructors — no Node built-ins.
 */
import { type Brand, isNonEmptyString } from '../common/index.js'
import { isWellFormedUnicodeString } from './validation.js'

/** Semantic version of the v1 coordination contract served by this package build. */
export const COORDINATION_API_VERSION = '1.0.0' as const

/** Stable coordination task identifier. */
export type TaskId = Brand<string, 'TaskId'>

/** Stable assignment identifier linking a task to one participant. */
export type AssignmentId = Brand<string, 'AssignmentId'>

/** Stable logical execution run identifier under an assignment. */
export type RunId = Brand<string, 'RunId'>

/** Stable bounded retry attempt identifier under a run. */
export type AttemptId = Brand<string, 'AttemptId'>

/** Stable independent task report identifier. */
export type ReportId = Brand<string, 'ReportId'>

/** Stable per-session active execution lease identifier. */
export type LeaseId = Brand<string, 'LeaseId'>

/** Stable registered reporting policy identifier. */
export type ReportingPolicyId = Brand<string, 'ReportingPolicyId'>

function brandId<T extends string>(value: string, name: string): T {
  if (!isNonEmptyString(value) || !isWellFormedUnicodeString(value)) {
    throw new TypeError(`${name} must be a non-empty well-formed Unicode string`)
  }
  return value as T
}

/** Brands a non-empty well-formed Unicode string as a `TaskId`. */
export function asTaskId(value: string): TaskId {
  return brandId<TaskId>(value, 'TaskId')
}

/** Brands a non-empty well-formed Unicode string as an `AssignmentId`. */
export function asAssignmentId(value: string): AssignmentId {
  return brandId<AssignmentId>(value, 'AssignmentId')
}

/** Brands a non-empty well-formed Unicode string as a `RunId`. */
export function asRunId(value: string): RunId {
  return brandId<RunId>(value, 'RunId')
}

/** Brands a non-empty well-formed Unicode string as an `AttemptId`. */
export function asAttemptId(value: string): AttemptId {
  return brandId<AttemptId>(value, 'AttemptId')
}

/** Brands a non-empty well-formed Unicode string as a `ReportId`. */
export function asReportId(value: string): ReportId {
  return brandId<ReportId>(value, 'ReportId')
}

/** Brands a non-empty well-formed Unicode string as a `LeaseId`. */
export function asLeaseId(value: string): LeaseId {
  return brandId<LeaseId>(value, 'LeaseId')
}

/** Brands a non-empty well-formed Unicode string as a `ReportingPolicyId`. */
export function asReportingPolicyId(value: string): ReportingPolicyId {
  return brandId<ReportingPolicyId>(value, 'ReportingPolicyId')
}

/** Task assignment mode: exclusive (single atomic CAS claim) or collaborative (multiple explicit assignees). */
export type TaskMode = 'exclusive' | 'collaborative'

/** Lifecycle state of a coordination task (`turn.completed` never transitions a task to `completed`). */
export type TaskState = 'open' | 'active' | 'completed' | 'cancelled'

/** Lifecycle state of an assignment between a task and a participant. */
export type AssignmentState = 'offered' | 'claimed' | 'active' | 'completed' | 'released' | 'cancelled'

/** Lifecycle state of a logical execution run. */
export type RunState = 'pending' | 'running' | 'completed' | 'failed' | 'in-doubt' | 'cancelled'

/** Lifecycle state of one bounded attempt within a run. */
export type AttemptState = 'running' | 'completed' | 'failed' | 'in-doubt' | 'cancelled'

/** Delivery status of an independent task report. */
export type ReportDeliveryStatus = 'queued' | 'delivered' | 'stored-only'

/** Structured, secret-free evidence reference attached to attempts, reports, or task completion. */
export interface EvidenceRefV1 {
  /** Evidence kind (e.g. `test-report`, `review-verdict`, `artifact-digest`, `summary`). */
  readonly kind: string
  /** Short human-readable summary (never carries credentials, tokens, or raw secrets). */
  readonly summary: string
  /** Optional stable reference identifier (e.g. commit SHA, artifact ID, report ID). */
  readonly refId?: string
  /** Optional cryptographic digest (e.g. `sha256:...`). */
  readonly digest?: string
}

/** Completion criteria declared when creating a task (spec p.27). */
export interface TaskCompletionCriteriaV1 {
  /** Human-readable criteria required before explicit completion. */
  readonly summary: string
  /** When true, explicit completion requires reviewer evidence in addition to assignee work. */
  readonly requiresReviewer: boolean
}

/** Authority action names evaluated through `AuthorityAdapterV1.authorize` (ADR-0010 §1). */
export const COORDINATION_ACTIONS = {
  taskRead: 'coordination.task.read',
  taskCreate: 'coordination.task.create',
  taskDelegate: 'coordination.task.delegate',
  taskClaim: 'coordination.task.claim',
  taskComplete: 'coordination.task.complete',
  taskCancel: 'coordination.task.cancel',
  runStart: 'coordination.run.start',
  runRetry: 'coordination.run.retry',
  reportSubmit: 'coordination.report.submit',
} as const

/** Union of all coordination authority action strings. */
export type CoordinationActionV1 = (typeof COORDINATION_ACTIONS)[keyof typeof COORDINATION_ACTIONS]

/** Canonical `AuthorityRequestV1.resourceRef` for a coordination task (used for task-scoped grants and terminal fencing). */
export function taskResourceRef(taskId: TaskId): string {
  return `task:${taskId}`
}
