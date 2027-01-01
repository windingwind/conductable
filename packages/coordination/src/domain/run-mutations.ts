/**
 * Transactional run, attempt, lease, and report mutation helpers for `CoordinationRepository`
 * (R04; spec p.27; ADR-0010).
 *
 * Kept separate from `repository.ts` so every module stays focused and under 500 lines.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { toIsoTimestamp, type IsoTimestamp } from '@conductable/api-v1/common'
import type {
  AssignmentId,
  AssignmentRecordV1,
  AttachTurnInputV1,
  AttemptId,
  AttemptRecordV1,
  CoordinationEventV1,
  ExecutionLeaseV1,
  LeaseId,
  RecordAttemptOutcomeInputV1,
  ReportDeliveryStatus,
  ReportId,
  RetryAttemptInputV1,
  RunAttemptLeaseResultV1,
  RunId,
  RunRecordV1,
  StartRunInputV1,
  SubmitReportInputV1,
  TaskId,
  TaskRecordV1,
  TaskReportRecordV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId } from '@conductable/api-v1/organization'
import { toSessionId } from '@conductable/api-v1/session'
import { CoordinationError } from '../infra/sqlite.js'
import type { LedgerContext } from './repository.js'

const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000

/** Distributive Omit preserving union variants of `CoordinationEventV1`. */
export type CoordinationEventPayload = CoordinationEventV1 extends infer E
  ? E extends CoordinationEventV1
    ? Omit<E, 'cursor'>
    : never
  : never

/** Narrow host seam supplied by `CoordinationRepository` to run/attempt/report helpers. */
export interface RunMutationHost {
  readonly db: DatabaseSync
  getTask(taskId: TaskId): TaskRecordV1 | undefined
  requireOpenOrActiveTask(taskId: TaskId): TaskRecordV1
  getAssignment(assignmentId: AssignmentId): AssignmentRecordV1 | undefined
  getRun(runId: RunId): RunRecordV1 | undefined
  getAttempt(attemptId: AttemptId): AttemptRecordV1 | undefined
  listAttemptsForRun(runId: RunId): readonly AttemptRecordV1[]
  insertLease(lease: ExecutionLeaseV1): void
  enqueueOutbox(
    kind: 'grant.revoke' | 'report.deliver',
    taskId: TaskId,
    payload: Readonly<Record<string, unknown>>,
    now: IsoTimestamp,
  ): void
}

/** Validates that `sessionRef.id` matches canonical `toSessionId(providerInstanceId, nativeId)`. */
export function assertCanonicalSessionRef(sessionRef: StartRunInputV1['sessionRef']): void {
  const expected = toSessionId(sessionRef.providerInstanceId, sessionRef.nativeId)
  if (sessionRef.id !== expected) {
    throw new CoordinationError('INVALID', 'sessionRef.id does not match canonical (providerInstanceId, nativeId)')
  }
}

/** Starts a logical Run + Attempt #1 under an exclusive per-session execution lease. */
export function mutateStartRun(
  host: RunMutationHost,
  ledger: LedgerContext,
  actorId: ParticipantId,
  input: StartRunInputV1,
  providerGeneration: number,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): RunAttemptLeaseResultV1 {
  assertCanonicalSessionRef(input.sessionRef)
  const assignment = host.getAssignment(input.assignmentId)
  if (!assignment) throw new CoordinationError('NOT_FOUND', 'assignment not found')
  if (assignment.participantId !== actorId) {
    throw new CoordinationError('FORBIDDEN', 'cannot start run for another participant assignment')
  }
  if (assignment.state !== 'claimed' && assignment.state !== 'active') {
    throw new CoordinationError('CONFLICT', 'assignment must be claimed before starting a run')
  }
  const task = host.requireOpenOrActiveTask(assignment.taskId)
  const runId = `run_${randomUUID()}` as RunId
  const attemptId = `att_${randomUUID()}` as AttemptId
  const leaseId = `lease_${randomUUID()}` as LeaseId
  const ttlMs = input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
  const expiresAt = toIsoTimestamp(Date.parse(now) + ttlMs)

  const run: RunRecordV1 = {
    id: runId,
    taskId: task.id,
    assignmentId: assignment.id,
    sessionRef: input.sessionRef,
    state: 'running',
    maxAttempts: input.maxAttempts,
    attemptCount: 1,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  }
  const attempt: AttemptRecordV1 = {
    id: attemptId,
    runId,
    index: 1,
    state: 'running',
    reason: input.reason,
    commandIds: [ledger.requestId],
    turnRefs: [],
    startedAt: now,
  }
  const lease: ExecutionLeaseV1 = {
    leaseId,
    sessionRef: input.sessionRef,
    assignmentId: assignment.id,
    runId,
    attemptId,
    providerGeneration,
    acquiredAt: now,
    expiresAt,
  }

  host.insertLease(lease)
  host.db
    .prepare(
      `INSERT INTO runs (id, task_id, assignment_id, session_ref_json, state, max_attempts, attempt_count, result_ref_json, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
    )
    .run(run.id, run.taskId, run.assignmentId, JSON.stringify(run.sessionRef), run.state, run.maxAttempts, run.attemptCount, now, now)
  host.db
    .prepare(
      `INSERT INTO attempts (id, run_id, idx, state, reason, evidence_json, command_ids_json, turn_refs_json, started_at, ended_at)
       VALUES (?, ?, 1, 'running', ?, NULL, ?, '[]', ?, NULL)`,
    )
    .run(attempt.id, attempt.runId, attempt.reason, JSON.stringify(attempt.commandIds), now)
  host.db
    .prepare('UPDATE assignments SET state = ?, lease_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
    .run('active', leaseId, now, assignment.id)

  emit({ kind: 'run.started', taskId: task.id, scopeId: task.scopeId, occurredAt: now, run, attempt, lease })
  return { run, attempt, lease }
}

/** Links a harness `ExecutionRef` (Turn) onto an attempt without completing the task. */
export function mutateAttachTurn(
  host: RunMutationHost,
  input: AttachTurnInputV1,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): AttemptRecordV1 {
  const attempt = host.getAttempt(input.attemptId)
  if (!attempt) throw new CoordinationError('NOT_FOUND', 'attempt not found')
  const run = host.getRun(attempt.runId)
  if (!run) throw new CoordinationError('NOT_FOUND', 'run not found')
  const task = host.getTask(run.taskId)
  if (!task) throw new CoordinationError('NOT_FOUND', 'task not found')

  const turnRefs = [...attempt.turnRefs, input.turnRef]
  const commandIds = input.commandId ? [...attempt.commandIds, input.commandId] : attempt.commandIds
  host.db
    .prepare('UPDATE attempts SET turn_refs_json = ?, command_ids_json = ? WHERE id = ?')
    .run(JSON.stringify(turnRefs), JSON.stringify(commandIds), attempt.id)
  const updated: AttemptRecordV1 = { ...attempt, turnRefs, commandIds }
  emit({ kind: 'attempt.updated', taskId: task.id, scopeId: task.scopeId, occurredAt: now, attempt: updated })
  return updated
}

const VALID_ATTEMPT_OUTCOMES = new Set<RecordAttemptOutcomeInputV1['state']>([
  'completed',
  'failed',
  'cancelled',
  'in-doubt',
])

/**
 * Records an outcome ONLY on the current active `running` attempt with a matching active lease.
 * Rejects invalid outcome states with `INVALID` and late outcomes on superseded or restart-fenced
 * (`in-doubt`) attempts with `CONFLICT`. Never transitions `TaskRecordV1.state` to `completed` (spec p.27).
 */
export function mutateRecordAttemptOutcome(
  host: RunMutationHost,
  input: RecordAttemptOutcomeInputV1,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): AttemptRecordV1 {
  if (!VALID_ATTEMPT_OUTCOMES.has(input.state)) {
    throw new CoordinationError('INVALID', 'recordAttemptOutcome.state must be completed, failed, cancelled, or in-doubt')
  }
  const attempt = host.getAttempt(input.attemptId)
  if (!attempt) throw new CoordinationError('NOT_FOUND', 'attempt not found')
  const run = host.getRun(attempt.runId)
  if (!run) throw new CoordinationError('NOT_FOUND', 'run not found')
  const task = host.getTask(run.taskId)
  if (!task) throw new CoordinationError('NOT_FOUND', 'task not found')

  if (attempt.state !== 'running' || run.state !== 'running' || attempt.index !== run.attemptCount) {
    throw new CoordinationError('CONFLICT', 'attempt is not the active running attempt')
  }
  const activeLease = host.db
    .prepare('SELECT lease_id FROM execution_leases WHERE attempt_id = ?')
    .get(attempt.id) as { lease_id: string } | undefined
  if (!activeLease) {
    throw new CoordinationError('CONFLICT', 'attempt has no active execution lease (fenced or already released)')
  }

  host.db
    .prepare('UPDATE attempts SET state = ?, reason = ?, evidence_json = ?, ended_at = ? WHERE id = ?')
    .run(input.state, input.reason, input.evidence ? JSON.stringify(input.evidence) : null, now, attempt.id)
  host.db
    .prepare('UPDATE runs SET state = ?, result_ref_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
    .run(input.state, input.evidence ? JSON.stringify(input.evidence) : null, now, run.id)
  host.db.prepare('DELETE FROM execution_leases WHERE lease_id = ?').run(activeLease.lease_id)
  host.db
    .prepare('UPDATE assignments SET lease_id = NULL, updated_at = ? WHERE id = ? AND lease_id = ?')
    .run(now, run.assignmentId, activeLease.lease_id)

  const updated: AttemptRecordV1 = {
    ...attempt,
    state: input.state,
    reason: input.reason,
    ...(input.evidence ? { evidence: input.evidence } : {}),
    endedAt: now,
  }
  emit({ kind: 'attempt.updated', taskId: task.id, scopeId: task.scopeId, occurredAt: now, attempt: updated })
  return updated
}

/** Allocates a bounded retry attempt with new `AttemptId`; blocks blind retry on `in-doubt` with `IN_DOUBT`. */
export function mutateRetryAttempt(
  host: RunMutationHost,
  ledger: LedgerContext,
  input: RetryAttemptInputV1,
  providerGeneration: number,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): RunAttemptLeaseResultV1 {
  const run = host.getRun(input.runId)
  if (!run) throw new CoordinationError('NOT_FOUND', 'run not found')
  const task = host.requireOpenOrActiveTask(run.taskId)
  if (run.state === 'in-doubt') {
    throw new CoordinationError('IN_DOUBT', 'cannot blindly retry a run in in-doubt state')
  }
  const latest = host.listAttemptsForRun(run.id).at(-1)
  if (latest?.state === 'in-doubt') {
    throw new CoordinationError('IN_DOUBT', 'cannot blindly retry an in-doubt attempt')
  }
  if (latest?.state === 'running') {
    throw new CoordinationError('CONFLICT', 'cannot retry while an attempt is still running')
  }
  if (run.attemptCount >= run.maxAttempts) {
    throw new CoordinationError('CONFLICT', 'maximum bounded retry attempts exhausted')
  }

  const nextIndex = run.attemptCount + 1
  const attemptId = `att_${randomUUID()}` as AttemptId
  const leaseId = `lease_${randomUUID()}` as LeaseId
  const expiresAt = toIsoTimestamp(Date.parse(now) + (input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS))

  const lease: ExecutionLeaseV1 = {
    leaseId,
    sessionRef: run.sessionRef,
    assignmentId: run.assignmentId,
    runId: run.id,
    attemptId,
    providerGeneration,
    acquiredAt: now,
    expiresAt,
  }
  host.insertLease(lease)

  const attempt: AttemptRecordV1 = {
    id: attemptId,
    runId: run.id,
    index: nextIndex,
    state: 'running',
    reason: input.reason,
    evidence: input.evidence,
    commandIds: [ledger.requestId],
    turnRefs: [],
    startedAt: now,
  }
  host.db
    .prepare(
      `INSERT INTO attempts (id, run_id, idx, state, reason, evidence_json, command_ids_json, turn_refs_json, started_at, ended_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?, '[]', ?, NULL)`,
    )
    .run(attempt.id, attempt.runId, attempt.index, attempt.reason, JSON.stringify(input.evidence), JSON.stringify(attempt.commandIds), now)
  host.db
    .prepare('UPDATE runs SET state = ?, attempt_count = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
    .run('running', nextIndex, now, run.id)
  host.db
    .prepare('UPDATE assignments SET lease_id = ?, updated_at = ? WHERE id = ?')
    .run(leaseId, now, run.assignmentId)

  const updatedRun: RunRecordV1 = {
    ...run,
    state: 'running',
    attemptCount: nextIndex,
    revision: run.revision + 1,
    updatedAt: now,
  }
  emit({ kind: 'attempt.retried', taskId: task.id, scopeId: task.scopeId, occurredAt: now, run: updatedRun, attempt })
  return { run: updatedRun, attempt, lease }
}

/** Persists an independent report and enqueues a `report.deliver` outbox entry when recipients exist. */
export function mutateSubmitReport(
  host: RunMutationHost,
  actorId: ParticipantId,
  input: SubmitReportInputV1,
  recipients: readonly ParticipantId[],
  deliveryStatus: ReportDeliveryStatus,
  now: IsoTimestamp,
  emit: (payload: CoordinationEventPayload) => void,
): TaskReportRecordV1 {
  const task = host.getTask(input.taskId)
  if (!task) throw new CoordinationError('NOT_FOUND', 'task not found')
  const report: TaskReportRecordV1 = {
    id: `rep_${randomUUID()}` as ReportId,
    taskId: task.id,
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    author: actorId,
    recipients: [...recipients],
    scopeId: task.scopeId,
    summary: input.summary,
    ...(input.evidence ? { evidence: input.evidence } : {}),
    deliveryStatus,
    createdAt: now,
  }
  host.db
    .prepare(
      `INSERT INTO task_reports (id, task_id, assignment_id, run_id, attempt_id, author, recipients_json, scope_id, summary, evidence_json, delivery_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      report.id,
      report.taskId,
      report.assignmentId ?? null,
      report.runId ?? null,
      report.attemptId ?? null,
      report.author,
      JSON.stringify(report.recipients),
      report.scopeId,
      report.summary,
      report.evidence ? JSON.stringify(report.evidence) : null,
      report.deliveryStatus,
      now,
    )
  if (deliveryStatus === 'queued' && recipients.length > 0) {
    host.enqueueOutbox('report.deliver', task.id, { reportId: report.id, recipients, taskId: task.id, scopeId: task.scopeId }, now)
  }
  emit({ kind: 'report.submitted', taskId: task.id, scopeId: task.scopeId, occurredAt: now, report })
  return report
}
