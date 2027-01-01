/**
 * Row-to-DTO projection and offset pagination helpers for `@conductable/coordination`.
 */
import { asCursor, type IsoTimestamp, type PageQueryV1, type PageV1, type RequestId } from '@conductable/api-v1/common'
import type {
  AssignmentId,
  AssignmentRecordV1,
  AssignmentState,
  AttemptId,
  AttemptRecordV1,
  AttemptState,
  EvidenceRefV1,
  ExecutionLeaseV1,
  LeaseId,
  ReportDeliveryStatus,
  ReportId,
  RunId,
  RunRecordV1,
  RunState,
  TaskCompletionCriteriaV1,
  TaskId,
  TaskMode,
  TaskRecordV1,
  TaskReportRecordV1,
  TaskState,
} from '@conductable/api-v1/coordination'
import type { GrantId, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { ExecutionRef, SessionRef } from '@conductable/api-v1/session'

/** Raw SQLite row shape for `tasks`. */
export interface TaskRow {
  readonly id: string
  readonly scope_id: string
  readonly requester: string
  readonly owner: string
  readonly parent_task_id: string | null
  readonly title: string
  readonly goal: string
  readonly mode: TaskMode
  readonly completion_criteria_json: string
  readonly report_routes_json: string
  readonly state: TaskState
  readonly completion_evidence_json: string | null
  readonly reviewer_evidence_json: string | null
  readonly cancel_reason: string | null
  readonly revision: number
  readonly created_at: string
  readonly updated_at: string
}

/** Raw SQLite row shape for `assignments`. */
export interface AssignmentRow {
  readonly id: string
  readonly task_id: string
  readonly participant_id: string
  readonly mode: TaskMode
  readonly state: AssignmentState
  readonly grant_id: string | null
  readonly lease_id: string | null
  readonly revision: number
  readonly created_at: string
  readonly updated_at: string
}

/** Raw SQLite row shape for `execution_leases`. */
export interface LeaseRow {
  readonly lease_id: string
  readonly session_ref_id: string
  readonly session_ref_json: string
  readonly assignment_id: string
  readonly run_id: string
  readonly attempt_id: string
  readonly provider_generation: number
  readonly acquired_at: string
  readonly expires_at: string
}

/** Raw SQLite row shape for `runs`. */
export interface RunRow {
  readonly id: string
  readonly task_id: string
  readonly assignment_id: string
  readonly session_ref_json: string
  readonly state: RunState
  readonly max_attempts: number
  readonly attempt_count: number
  readonly result_ref_json: string | null
  readonly revision: number
  readonly created_at: string
  readonly updated_at: string
}

/** Raw SQLite row shape for `attempts`. */
export interface AttemptRow {
  readonly id: string
  readonly run_id: string
  readonly idx: number
  readonly state: AttemptState
  readonly reason: string
  readonly evidence_json: string | null
  readonly command_ids_json: string
  readonly turn_refs_json: string
  readonly started_at: string
  readonly ended_at: string | null
}

/** Raw SQLite row shape for `task_reports`. */
export interface ReportRow {
  readonly id: string
  readonly task_id: string
  readonly assignment_id: string | null
  readonly run_id: string | null
  readonly attempt_id: string | null
  readonly author: string
  readonly recipients_json: string
  readonly scope_id: string
  readonly summary: string
  readonly evidence_json: string | null
  readonly delivery_status: ReportDeliveryStatus
  readonly created_at: string
}

/** Projects a `TaskRow` into a JSON-serializable `TaskRecordV1`. */
export function toTaskRecord(row: TaskRow): TaskRecordV1 {
  return {
    id: row.id as TaskId,
    scopeId: row.scope_id as ScopeId,
    requester: row.requester as ParticipantId,
    owner: row.owner as ParticipantId,
    ...(row.parent_task_id !== null ? { parentTaskId: row.parent_task_id as TaskId } : {}),
    title: row.title,
    goal: row.goal,
    mode: row.mode,
    completionCriteria: JSON.parse(row.completion_criteria_json) as TaskCompletionCriteriaV1,
    reportRoutes: JSON.parse(row.report_routes_json) as readonly ParticipantId[],
    state: row.state,
    ...(row.completion_evidence_json !== null
      ? { completionEvidence: JSON.parse(row.completion_evidence_json) as EvidenceRefV1 }
      : {}),
    ...(row.reviewer_evidence_json !== null
      ? { reviewerEvidence: JSON.parse(row.reviewer_evidence_json) as EvidenceRefV1 }
      : {}),
    ...(row.cancel_reason !== null ? { cancelReason: row.cancel_reason } : {}),
    revision: row.revision,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
  }
}

/** Projects an `AssignmentRow` into an `AssignmentRecordV1`. */
export function toAssignmentRecord(row: AssignmentRow): AssignmentRecordV1 {
  return {
    id: row.id as AssignmentId,
    taskId: row.task_id as TaskId,
    participantId: row.participant_id as ParticipantId,
    mode: row.mode,
    state: row.state,
    ...(row.grant_id !== null ? { grantId: row.grant_id as GrantId } : {}),
    ...(row.lease_id !== null ? { leaseId: row.lease_id as LeaseId } : {}),
    revision: row.revision,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
  }
}

/** Projects a `LeaseRow` into an `ExecutionLeaseV1`. */
export function toLeaseRecord(row: LeaseRow): ExecutionLeaseV1 {
  return {
    leaseId: row.lease_id as LeaseId,
    sessionRef: JSON.parse(row.session_ref_json) as SessionRef,
    assignmentId: row.assignment_id as AssignmentId,
    runId: row.run_id as RunId,
    attemptId: row.attempt_id as AttemptId,
    providerGeneration: row.provider_generation,
    acquiredAt: row.acquired_at as IsoTimestamp,
    expiresAt: row.expires_at as IsoTimestamp,
  }
}

/** Projects a `RunRow` into a `RunRecordV1`. */
export function toRunRecord(row: RunRow): RunRecordV1 {
  return {
    id: row.id as RunId,
    taskId: row.task_id as TaskId,
    assignmentId: row.assignment_id as AssignmentId,
    sessionRef: JSON.parse(row.session_ref_json) as SessionRef,
    state: row.state,
    maxAttempts: row.max_attempts,
    attemptCount: row.attempt_count,
    ...(row.result_ref_json !== null ? { resultRef: JSON.parse(row.result_ref_json) as EvidenceRefV1 } : {}),
    revision: row.revision,
    createdAt: row.created_at as IsoTimestamp,
    updatedAt: row.updated_at as IsoTimestamp,
  }
}

/** Projects an `AttemptRow` into an `AttemptRecordV1`. */
export function toAttemptRecord(row: AttemptRow): AttemptRecordV1 {
  return {
    id: row.id as AttemptId,
    runId: row.run_id as RunId,
    index: row.idx,
    state: row.state,
    reason: row.reason,
    ...(row.evidence_json !== null ? { evidence: JSON.parse(row.evidence_json) as EvidenceRefV1 } : {}),
    commandIds: JSON.parse(row.command_ids_json) as readonly RequestId[],
    turnRefs: JSON.parse(row.turn_refs_json) as readonly ExecutionRef[],
    startedAt: row.started_at as IsoTimestamp,
    ...(row.ended_at !== null ? { endedAt: row.ended_at as IsoTimestamp } : {}),
  }
}

/** Projects a `ReportRow` into a `TaskReportRecordV1`. */
export function toReportRecord(row: ReportRow): TaskReportRecordV1 {
  return {
    id: row.id as ReportId,
    taskId: row.task_id as TaskId,
    ...(row.assignment_id !== null ? { assignmentId: row.assignment_id as AssignmentId } : {}),
    ...(row.run_id !== null ? { runId: row.run_id as RunId } : {}),
    ...(row.attempt_id !== null ? { attemptId: row.attempt_id as AttemptId } : {}),
    author: row.author as ParticipantId,
    recipients: JSON.parse(row.recipients_json) as readonly ParticipantId[],
    scopeId: row.scope_id as ScopeId,
    summary: row.summary,
    ...(row.evidence_json !== null ? { evidence: JSON.parse(row.evidence_json) as EvidenceRefV1 } : {}),
    deliveryStatus: row.delivery_status,
    createdAt: row.created_at as IsoTimestamp,
  }
}

/** Paginates an array into a `PageV1<T>` using numeric offset cursors. */
export function paginateRecords<T>(items: readonly T[], query?: PageQueryV1): PageV1<T> {
  const parsed = query?.cursor ? Number.parseInt(query.cursor, 10) : 0
  const offset = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
  const limit = query?.limit && query.limit > 0 ? Math.floor(query.limit) : items.length || 50
  const slice = items.slice(offset, offset + limit)
  const nextOffset = offset + slice.length
  return {
    items: slice,
    total: items.length,
    ...(nextOffset < items.length ? { nextCursor: asCursor(String(nextOffset)) } : {}),
  }
}
