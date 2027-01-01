/**
 * Transactional mutation helpers for task lifecycle commands (`createTask`, `delegate`,
 * `claimAssignment`, `completeTask`, `cancelTask`).
 *
 * Kept separate from `repository.ts` so every module stays focused and under the 500-line cap.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { IsoTimestamp } from '@conductable/api-v1/common'
import type {
  AssignmentId,
  AssignmentRecordV1,
  CancelTaskInputV1,
  ClaimAssignmentInputV1,
  CompleteTaskInputV1,
  CreateTaskInputV1,
  DelegateTaskInputV1,
  TaskId,
  TaskRecordV1,
} from '@conductable/api-v1/coordination'
import type { GrantId, ParticipantId } from '@conductable/api-v1/organization'
import { CoordinationError } from '../infra/sqlite.js'
import type { CoordinationEventPayload } from './run-mutations.js'

/** Minimal host callbacks required by task-lifecycle mutations inside an open transaction. */
export interface TaskMutationHost {
  readonly db: DatabaseSync
  requireOpenOrActiveTask(taskId: TaskId): TaskRecordV1
  getAssignment(assignmentId: AssignmentId): AssignmentRecordV1 | undefined
  closeTaskAssignmentsAndEnqueueGrantRevokes(
    taskId: TaskId,
    terminalState: 'completed' | 'cancelled',
    now: IsoTimestamp,
  ): void
}

/** Inserts a new open task and emits `task.created`. */
export function mutateCreateTask(
  host: TaskMutationHost,
  actorId: ParticipantId,
  input: CreateTaskInputV1,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): TaskRecordV1 {
  const id = `task_${randomUUID()}` as TaskId
  const task: TaskRecordV1 = {
    id,
    scopeId: input.scopeId,
    requester: actorId,
    owner: actorId,
    ...(input.parentTaskId ? { parentTaskId: input.parentTaskId } : {}),
    title: input.title,
    goal: input.goal,
    mode: input.mode,
    completionCriteria: input.completionCriteria,
    reportRoutes: input.reportRoutes ? [...input.reportRoutes] : [],
    state: 'open',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }
  host.db
    .prepare(
      `INSERT INTO tasks (id, scope_id, requester, owner, parent_task_id, title, goal, mode,
        completion_criteria_json, report_routes_json, state, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      task.id,
      task.scopeId,
      task.requester,
      task.owner,
      task.parentTaskId ?? null,
      task.title,
      task.goal,
      task.mode,
      JSON.stringify(task.completionCriteria),
      JSON.stringify(task.reportRoutes),
      task.state,
      task.revision,
      task.createdAt,
      task.updatedAt,
    )
  emit({ kind: 'task.created', taskId: task.id, scopeId: task.scopeId, occurredAt: now, task })
  return task
}

/** Inserts an offered assignment for `input.participantId` and emits `assignment.delegated`. */
export function mutateDelegate(
  host: TaskMutationHost,
  input: DelegateTaskInputV1,
  grantId: GrantId | undefined,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): AssignmentRecordV1 {
  const task = host.requireOpenOrActiveTask(input.taskId)
  const assignment: AssignmentRecordV1 = {
    id: `asgn_${randomUUID()}` as AssignmentId,
    taskId: task.id,
    participantId: input.participantId,
    mode: task.mode,
    state: 'offered',
    ...(grantId ? { grantId } : {}),
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }
  host.db
    .prepare(
      `INSERT INTO assignments (id, task_id, participant_id, mode, state, grant_id, lease_id, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    )
    .run(
      assignment.id,
      assignment.taskId,
      assignment.participantId,
      assignment.mode,
      assignment.state,
      assignment.grantId ?? null,
      assignment.revision,
      assignment.createdAt,
      assignment.updatedAt,
    )
  emit({ kind: 'assignment.delegated', taskId: task.id, scopeId: task.scopeId, occurredAt: now, assignment })
  return assignment
}

/** Claims an exclusive task (CAS via unique partial index) or accepts a collaborative assignment. */
export function mutateClaimAssignment(
  host: TaskMutationHost,
  actorId: ParticipantId,
  input: ClaimAssignmentInputV1,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): AssignmentRecordV1 {
  const task = host.requireOpenOrActiveTask(input.taskId)
  if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
    throw new CoordinationError('CONFLICT', 'task revision mismatch on claimAssignment')
  }

  let assignment: AssignmentRecordV1
  if (input.assignmentId) {
    const existing = host.getAssignment(input.assignmentId)
    if (!existing || existing.taskId !== task.id) {
      throw new CoordinationError('NOT_FOUND', 'assignment not found for task')
    }
    if (existing.participantId !== actorId) {
      throw new CoordinationError('FORBIDDEN', 'cannot claim another participant assignment')
    }
    if (existing.state !== 'offered') {
      throw new CoordinationError('CONFLICT', 'assignment is not claimable')
    }
    try {
      host.db
        .prepare('UPDATE assignments SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run('claimed', now, existing.id)
    } catch {
      throw new CoordinationError('CONFLICT', 'exclusive task already claimed')
    }
    assignment = { ...existing, state: 'claimed', revision: existing.revision + 1, updatedAt: now }
  } else {
    const id = `asgn_${randomUUID()}` as AssignmentId
    try {
      host.db
        .prepare(
          `INSERT INTO assignments (id, task_id, participant_id, mode, state, grant_id, lease_id, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'claimed', NULL, NULL, 1, ?, ?)`,
        )
        .run(id, task.id, actorId, task.mode, now, now)
    } catch {
      throw new CoordinationError('CONFLICT', 'exclusive task already claimed')
    }
    assignment = {
      id,
      taskId: task.id,
      participantId: actorId,
      mode: task.mode,
      state: 'claimed',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    }
  }

  if (task.state === 'open') {
    host.db
      .prepare('UPDATE tasks SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
      .run('active', now, task.id)
  }
  emit({ kind: 'assignment.claimed', taskId: task.id, scopeId: task.scopeId, occurredAt: now, assignment })
  return assignment
}

/** Completes a task with evidence + revision CAS, closing assignments and enqueuing `grant.revoke`. */
export function mutateCompleteTask(
  host: TaskMutationHost,
  input: CompleteTaskInputV1,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): TaskRecordV1 {
  const task = host.requireOpenOrActiveTask(input.taskId)
  if (task.revision !== input.expectedRevision) {
    throw new CoordinationError('CONFLICT', 'task revision mismatch on completeTask')
  }
  if (task.completionCriteria.requiresReviewer && !input.reviewerEvidence) {
    throw new CoordinationError('INVALID', 'reviewerEvidence is required by task completionCriteria')
  }
  host.db
    .prepare(
      `UPDATE tasks SET state = 'completed', completion_evidence_json = ?, reviewer_evidence_json = ?,
        revision = revision + 1, updated_at = ? WHERE id = ?`,
    )
    .run(
      JSON.stringify(input.evidence),
      input.reviewerEvidence ? JSON.stringify(input.reviewerEvidence) : null,
      now,
      task.id,
    )
  host.closeTaskAssignmentsAndEnqueueGrantRevokes(task.id, 'completed', now)
  const updated: TaskRecordV1 = {
    ...task,
    state: 'completed',
    completionEvidence: input.evidence,
    ...(input.reviewerEvidence ? { reviewerEvidence: input.reviewerEvidence } : {}),
    revision: task.revision + 1,
    updatedAt: now,
  }
  emit({ kind: 'task.completed', taskId: task.id, scopeId: task.scopeId, occurredAt: now, task: updated })
  return updated
}

/** Cancels a task with revision CAS, closing assignments and enqueuing `grant.revoke`. */
export function mutateCancelTask(
  host: TaskMutationHost,
  input: CancelTaskInputV1,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): TaskRecordV1 {
  const task = host.requireOpenOrActiveTask(input.taskId)
  if (task.revision !== input.expectedRevision) {
    throw new CoordinationError('CONFLICT', 'task revision mismatch on cancelTask')
  }
  host.db
    .prepare(
      `UPDATE tasks SET state = 'cancelled', cancel_reason = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
    )
    .run(input.reason, now, task.id)
  host.closeTaskAssignmentsAndEnqueueGrantRevokes(task.id, 'cancelled', now)
  const updated: TaskRecordV1 = {
    ...task,
    state: 'cancelled',
    cancelReason: input.reason,
    revision: task.revision + 1,
    updatedAt: now,
  }
  emit({ kind: 'task.cancelled', taskId: task.id, scopeId: task.scopeId, occurredAt: now, task: updated })
  return updated
}
