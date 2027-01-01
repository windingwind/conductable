/**
 * Transactional SQLite repository for `@conductable/coordination` (R04; spec p.27; ADR-0005, ADR-0010).
 *
 * Enforces every R04 invariant atomically inside `BEGIN IMMEDIATE` transactions:
 * - caller-partitioned command idempotency (`coordination_command_ledger`)
 * - atomic CAS exclusive task claim (`ux_exclusive_claimed_task`)
 * - per-session active execution lease (`execution_leases.session_ref_id UNIQUE`)
 * - turn end never closes a task; explicit completion requires evidence + `expectedRevision` CAS
 * - bounded retry with new `AttemptId`, reason, evidence; `in-doubt` blocks blind retry
 * - immediate terminal-state fence + durable `grant.revoke` / `report.deliver` outbox rows
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  asCursor,
  nowIsoTimestamp,
  toIsoTimestamp,
  type Cursor,
  type IdentityNamespace,
  type IsoTimestamp,
  type RequestId,
} from '@conductable/api-v1/common'
import type {
  AssignmentId,
  AssignmentRecordV1,
  AttachTurnInputV1,
  AttemptId,
  AttemptRecordV1,
  CancelTaskInputV1,
  ClaimAssignmentInputV1,
  CompleteTaskInputV1,
  CoordinationCommandReceiptV1,
  CoordinationEventV1,
  CreateTaskInputV1,
  DelegateTaskInputV1,
  ExecutionLeaseV1,
  LeaseId,
  ListAssignmentsQueryV1,
  ListAttemptsQueryV1,
  ListReportsQueryV1,
  ListRunsQueryV1,
  ListTasksQueryV1,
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
import type { GrantId, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { SessionRef } from '@conductable/api-v1/session'
import { CoordinationError, withTransaction } from '../infra/sqlite.js'
import {
  paginateRecords,
  toAssignmentRecord,
  toAttemptRecord,
  toLeaseRecord,
  toReportRecord,
  toRunRecord,
  toTaskRecord,
  type AssignmentRow,
  type AttemptRow,
  type LeaseRow,
  type ReportRow,
  type RunRow,
  type TaskRow,
} from './repository-records.js'

const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** Durable outbox entry persisted atomically with task/report mutations. */
export interface CoordinationOutboxRow {
  readonly id: string
  readonly kind: 'grant.revoke' | 'report.deliver'
  readonly taskId: TaskId
  readonly payload: Readonly<Record<string, unknown>>
  readonly status: 'pending' | 'completed' | 'failed'
  readonly attempts: number
}

/** Result of `CoordinationRepository.reconcileAfterRestart`. */
export interface RestartReconcileSummary {
  readonly fencedLeaseIds: readonly LeaseId[]
  readonly inDoubtRunIds: readonly RunId[]
  readonly inDoubtAttemptIds: readonly AttemptId[]
}

/** Options for `CoordinationRepository.reconcileAfterRestart`. */
export interface RestartReconcileOptions {
  /** Current active provider generation per provider instance (older leases are fenced). */
  readonly activeProviderGenerations?: Readonly<Record<string, number>>
  /** Current wall-clock time in ms (defaults to `Date.now()`). */
  readonly nowMs?: number
}

/** Caller-partitioned ledger metadata for idempotent command commits. */
export interface LedgerContext {
  readonly namespace: IdentityNamespace
  readonly requestId: RequestId
  readonly commandName: string
  readonly payloadDigest: string
}

/** SQLite-backed persistence and transactional state machine for `@conductable/coordination`. */
export class CoordinationRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly onEvents?: (events: readonly CoordinationEventV1[]) => void,
  ) {}

  /** Fast synchronous check used by `AuthorityPolicyV1` to fence terminal task grants immediately. */
  isTaskTerminal(taskId: string): boolean {
    const row = this.db.prepare('SELECT state FROM tasks WHERE id = ?').get(taskId) as
      | { state: string }
      | undefined
    return row?.state === 'completed' || row?.state === 'cancelled'
  }

  /** Fetches one task by ID or returns `undefined`. */
  getTask(taskId: TaskId): TaskRecordV1 | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined
    return row ? toTaskRecord(row) : undefined
  }

  /** Lists tasks matching optional scope/state/parent filters. */
  listTasks(query?: ListTasksQueryV1) {
    const clauses: string[] = []
    const params: string[] = []
    if (query?.scopeId) {
      clauses.push('scope_id = ?')
      params.push(query.scopeId)
    }
    if (query?.state) {
      clauses.push('state = ?')
      params.push(query.state)
    }
    if (query?.parentTaskId) {
      clauses.push('parent_task_id = ?')
      params.push(query.parentTaskId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at ASC, id ASC`).all(...params) as unknown as TaskRow[]
    return paginateRecords(rows.map(toTaskRecord), query)
  }

  /** Lists assignments matching optional task/participant filters. */
  listAssignments(query?: ListAssignmentsQueryV1) {
    const clauses: string[] = []
    const params: string[] = []
    if (query?.taskId) {
      clauses.push('task_id = ?')
      params.push(query.taskId)
    }
    if (query?.participantId) {
      clauses.push('participant_id = ?')
      params.push(query.participantId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM assignments ${where} ORDER BY created_at ASC, id ASC`).all(...params) as unknown as AssignmentRow[]
    return paginateRecords(rows.map(toAssignmentRecord), query)
  }

  /** Lists runs matching optional task/assignment filters. */
  listRuns(query?: ListRunsQueryV1) {
    const clauses: string[] = []
    const params: string[] = []
    if (query?.taskId) {
      clauses.push('task_id = ?')
      params.push(query.taskId)
    }
    if (query?.assignmentId) {
      clauses.push('assignment_id = ?')
      params.push(query.assignmentId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT * FROM runs ${where} ORDER BY created_at ASC, id ASC`).all(...params) as unknown as RunRow[]
    return paginateRecords(rows.map(toRunRecord), query)
  }

  /** Lists attempts for a run in index order. */
  listAttempts(query: ListAttemptsQueryV1) {
    const rows = this.db.prepare('SELECT * FROM attempts WHERE run_id = ? ORDER BY idx ASC').all(query.runId) as unknown as AttemptRow[]
    return paginateRecords(rows.map(toAttemptRecord), query)
  }

  /** Lists independent reports submitted for a task. */
  listReports(query: ListReportsQueryV1) {
    const rows = this.db.prepare('SELECT * FROM task_reports WHERE task_id = ? ORDER BY created_at ASC, id ASC').all(query.taskId) as unknown as ReportRow[]
    return paginateRecords(rows.map(toReportRecord), query)
  }

  /** Returns the active execution lease on `sessionRef`, or `null` when idle. */
  getSessionLease(sessionRef: SessionRef): ExecutionLeaseV1 | null {
    const row = this.db.prepare('SELECT * FROM execution_leases WHERE session_ref_id = ?').get(sessionRef.id) as
      | LeaseRow
      | undefined
    return row ? toLeaseRecord(row) : null
  }

  /** Returns an assignment by ID or `undefined`. */
  getAssignment(assignmentId: AssignmentId): AssignmentRecordV1 | undefined {
    const row = this.db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId) as AssignmentRow | undefined
    return row ? toAssignmentRecord(row) : undefined
  }

  /** Returns a run by ID or `undefined`. */
  getRun(runId: RunId): RunRecordV1 | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined
    return row ? toRunRecord(row) : undefined
  }

  /** Returns an attempt by ID or `undefined`. */
  getAttempt(attemptId: AttemptId): AttemptRecordV1 | undefined {
    const row = this.db.prepare('SELECT * FROM attempts WHERE id = ?').get(attemptId) as AttemptRow | undefined
    return row ? toAttemptRecord(row) : undefined
  }

  /** Replays committed coordination events after `afterCursor` matching optional scope/task filters. */
  listEventsAfter(filter: { readonly scopeId?: ScopeId; readonly taskId?: TaskId; readonly after?: Cursor }): readonly CoordinationEventV1[] {
    const seq = filter.after ? Number.parseInt(filter.after, 10) : 0
    const afterSeq = Number.isSafeInteger(seq) && seq >= 0 ? seq : 0
    const clauses = ['seq > ?']
    const params: Array<string | number> = [afterSeq]
    if (filter.scopeId) {
      clauses.push('scope_id = ?')
      params.push(filter.scopeId)
    }
    if (filter.taskId) {
      clauses.push('task_id = ?')
      params.push(filter.taskId)
    }
    const rows = this.db
      .prepare(`SELECT event_json FROM coordination_events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`)
      .all(...params) as Array<{ event_json: string }>
    return rows.map((r) => JSON.parse(r.event_json) as CoordinationEventV1)
  }

  /** Looks up an existing command receipt in the caller's namespace, throwing `CONFLICT` on digest mismatch. */
  lookupLedger<T>(ledger: LedgerContext): CoordinationCommandReceiptV1<T> | undefined {
    const row = this.db
      .prepare('SELECT payload_digest, receipt_json FROM coordination_command_ledger WHERE namespace = ? AND request_id = ?')
      .get(ledger.namespace, ledger.requestId) as { payload_digest: string; receipt_json: string } | undefined
    if (!row) return undefined
    if (row.payload_digest !== ledger.payloadDigest) {
      throw new CoordinationError('CONFLICT', 'requestId already used with a different payload')
    }
    const stored = JSON.parse(row.receipt_json) as CoordinationCommandReceiptV1<T>
    return { ...stored, replayed: true }
  }

  /** Atomically creates a task, records ledger receipt, and emits `task.created`. */
  createTask(
    ledger: LedgerContext,
    actorId: ParticipantId,
    input: CreateTaskInputV1,
  ): CoordinationCommandReceiptV1<TaskRecordV1> {
    return this.commitCommand<TaskRecordV1>(ledger, (now, emit) => {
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
      this.db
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
    })
  }

  /** Atomically delegates a task to a participant, storing optional cross-team `grantId`. */
  delegate(
    ledger: LedgerContext,
    input: DelegateTaskInputV1,
    grantId?: GrantId,
  ): CoordinationCommandReceiptV1<AssignmentRecordV1> {
    return this.commitCommand<AssignmentRecordV1>(ledger, (now, emit) => {
      const task = this.requireOpenOrActiveTask(input.taskId)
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
      this.db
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
    })
  }

  /** Atomically claims an exclusive task (CAS via unique partial index) or accepts a collaborative assignment. */
  claimAssignment(
    ledger: LedgerContext,
    actorId: ParticipantId,
    input: ClaimAssignmentInputV1,
  ): CoordinationCommandReceiptV1<AssignmentRecordV1> {
    return this.commitCommand<AssignmentRecordV1>(ledger, (now, emit) => {
      const task = this.requireOpenOrActiveTask(input.taskId)
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
        throw new CoordinationError('CONFLICT', 'task revision mismatch on claimAssignment')
      }

      let assignment: AssignmentRecordV1
      if (input.assignmentId) {
        const existing = this.getAssignment(input.assignmentId)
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
          this.db
            .prepare('UPDATE assignments SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
            .run('claimed', now, existing.id)
        } catch {
          throw new CoordinationError('CONFLICT', 'exclusive task already claimed')
        }
        assignment = { ...existing, state: 'claimed', revision: existing.revision + 1, updatedAt: now }
      } else {
        const id = `asgn_${randomUUID()}` as AssignmentId
        try {
          this.db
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
        this.db
          .prepare('UPDATE tasks SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
          .run('active', now, task.id)
      }
      emit({ kind: 'assignment.claimed', taskId: task.id, scopeId: task.scopeId, occurredAt: now, assignment })
      return assignment
    })
  }

  /** Atomically acquires a per-session execution lease and starts Run + Attempt #1. */
  startRun(
    ledger: LedgerContext,
    actorId: ParticipantId,
    input: StartRunInputV1,
    providerGeneration = 1,
  ): CoordinationCommandReceiptV1<RunAttemptLeaseResultV1> {
    return this.commitCommand<RunAttemptLeaseResultV1>(ledger, (now, emit) => {
      const assignment = this.getAssignment(input.assignmentId)
      if (!assignment) throw new CoordinationError('NOT_FOUND', 'assignment not found')
      if (assignment.participantId !== actorId) {
        throw new CoordinationError('FORBIDDEN', 'cannot start run for another participant assignment')
      }
      if (assignment.state !== 'claimed' && assignment.state !== 'active') {
        throw new CoordinationError('CONFLICT', 'assignment must be claimed before starting a run')
      }
      const task = this.requireOpenOrActiveTask(assignment.taskId)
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

      this.insertLease(lease)
      this.db
        .prepare(
          `INSERT INTO runs (id, task_id, assignment_id, session_ref_json, state, max_attempts, attempt_count, result_ref_json, revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
        )
        .run(run.id, run.taskId, run.assignmentId, JSON.stringify(run.sessionRef), run.state, run.maxAttempts, run.attemptCount, now, now)
      this.db
        .prepare(
          `INSERT INTO attempts (id, run_id, idx, state, reason, evidence_json, command_ids_json, turn_refs_json, started_at, ended_at)
           VALUES (?, ?, 1, 'running', ?, NULL, ?, '[]', ?, NULL)`,
        )
        .run(attempt.id, attempt.runId, attempt.reason, JSON.stringify(attempt.commandIds), now)
      this.db
        .prepare('UPDATE assignments SET state = ?, lease_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run('active', leaseId, now, assignment.id)

      emit({ kind: 'run.started', taskId: task.id, scopeId: task.scopeId, occurredAt: now, run, attempt, lease })
      return { run, attempt, lease }
    })
  }

  /** Links a harness `ExecutionRef` (Turn) onto an attempt without completing the task. */
  attachTurn(ledger: LedgerContext, input: AttachTurnInputV1): CoordinationCommandReceiptV1<AttemptRecordV1> {
    return this.commitCommand<AttemptRecordV1>(ledger, (now, emit) => {
      const attempt = this.getAttempt(input.attemptId)
      if (!attempt) throw new CoordinationError('NOT_FOUND', 'attempt not found')
      const run = this.getRun(attempt.runId)
      if (!run) throw new CoordinationError('NOT_FOUND', 'run not found')
      const task = this.getTask(run.taskId)
      if (!task) throw new CoordinationError('NOT_FOUND', 'task not found')

      const turnRefs = [...attempt.turnRefs, input.turnRef]
      const commandIds = input.commandId ? [...attempt.commandIds, input.commandId] : attempt.commandIds
      this.db
        .prepare('UPDATE attempts SET turn_refs_json = ?, command_ids_json = ? WHERE id = ?')
        .run(JSON.stringify(turnRefs), JSON.stringify(commandIds), attempt.id)
      const updated: AttemptRecordV1 = { ...attempt, turnRefs, commandIds }
      emit({ kind: 'attempt.updated', taskId: task.id, scopeId: task.scopeId, occurredAt: now, attempt: updated })
      return updated
    })
  }

  /** Records an attempt outcome and releases its lease; NEVER transitions Task to `completed` (spec p.27). */
  recordAttemptOutcome(
    ledger: LedgerContext,
    input: RecordAttemptOutcomeInputV1,
  ): CoordinationCommandReceiptV1<AttemptRecordV1> {
    return this.commitCommand<AttemptRecordV1>(ledger, (now, emit) => {
      const attempt = this.getAttempt(input.attemptId)
      if (!attempt) throw new CoordinationError('NOT_FOUND', 'attempt not found')
      const run = this.getRun(attempt.runId)
      if (!run) throw new CoordinationError('NOT_FOUND', 'run not found')
      const task = this.getTask(run.taskId)
      if (!task) throw new CoordinationError('NOT_FOUND', 'task not found')

      this.db
        .prepare('UPDATE attempts SET state = ?, reason = ?, evidence_json = ?, ended_at = ? WHERE id = ?')
        .run(input.state, input.reason, input.evidence ? JSON.stringify(input.evidence) : null, now, attempt.id)
      this.db
        .prepare('UPDATE runs SET state = ?, result_ref_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(input.state, input.evidence ? JSON.stringify(input.evidence) : null, now, run.id)
      this.db.prepare('DELETE FROM execution_leases WHERE attempt_id = ?').run(attempt.id)
      this.db.prepare('UPDATE assignments SET lease_id = NULL, updated_at = ? WHERE id = ?').run(now, run.assignmentId)

      const updated: AttemptRecordV1 = {
        ...attempt,
        state: input.state,
        reason: input.reason,
        ...(input.evidence ? { evidence: input.evidence } : {}),
        endedAt: now,
      }
      emit({ kind: 'attempt.updated', taskId: task.id, scopeId: task.scopeId, occurredAt: now, attempt: updated })
      return updated
    })
  }

  /** Allocates a bounded retry attempt with new `AttemptId`; rejects `in-doubt` with `IN_DOUBT` (no blind retry). */
  retryAttempt(
    ledger: LedgerContext,
    input: RetryAttemptInputV1,
    providerGeneration = 1,
  ): CoordinationCommandReceiptV1<RunAttemptLeaseResultV1> {
    return this.commitCommand<RunAttemptLeaseResultV1>(ledger, (now, emit) => {
      const run = this.getRun(input.runId)
      if (!run) throw new CoordinationError('NOT_FOUND', 'run not found')
      const task = this.requireOpenOrActiveTask(run.taskId)
      if (run.state === 'in-doubt') {
        throw new CoordinationError('IN_DOUBT', 'cannot blindly retry a run in in-doubt state')
      }
      const attempts = this.listAttempts({ runId: run.id }).items
      const latest = attempts.at(-1)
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
      this.insertLease(lease)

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
      this.db
        .prepare(
          `INSERT INTO attempts (id, run_id, idx, state, reason, evidence_json, command_ids_json, turn_refs_json, started_at, ended_at)
           VALUES (?, ?, ?, 'running', ?, ?, ?, '[]', ?, NULL)`,
        )
        .run(attempt.id, attempt.runId, attempt.index, attempt.reason, JSON.stringify(input.evidence), JSON.stringify(attempt.commandIds), now)
      this.db
        .prepare('UPDATE runs SET state = ?, attempt_count = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run('running', nextIndex, now, run.id)
      this.db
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
    })
  }

  /** Persists an independent report and enqueues a `report.deliver` outbox entry when recipients exist. */
  submitReport(
    ledger: LedgerContext,
    actorId: ParticipantId,
    input: SubmitReportInputV1,
    recipients: readonly ParticipantId[],
    deliveryStatus: ReportDeliveryStatus,
  ): CoordinationCommandReceiptV1<TaskReportRecordV1> {
    return this.commitCommand<TaskReportRecordV1>(ledger, (now, emit) => {
      const task = this.getTask(input.taskId)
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
      this.db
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
        this.enqueueOutbox('report.deliver', task.id, { reportId: report.id, recipients, taskId: task.id, scopeId: task.scopeId }, now)
      }
      emit({ kind: 'report.submitted', taskId: task.id, scopeId: task.scopeId, occurredAt: now, report })
      return report
    })
  }

  /** Explicitly completes a task with evidence + revision CAS, immediately fencing grants and enqueuing `grant.revoke`. */
  completeTask(ledger: LedgerContext, input: CompleteTaskInputV1): CoordinationCommandReceiptV1<TaskRecordV1> {
    return this.commitCommand<TaskRecordV1>(ledger, (now, emit) => {
      const task = this.requireOpenOrActiveTask(input.taskId)
      if (task.revision !== input.expectedRevision) {
        throw new CoordinationError('CONFLICT', 'task revision mismatch on completeTask')
      }
      if (task.completionCriteria.requiresReviewer && !input.reviewerEvidence) {
        throw new CoordinationError('INVALID', 'reviewerEvidence is required by task completionCriteria')
      }
      this.db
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
      this.closeTaskAssignmentsAndEnqueueGrantRevokes(task.id, 'completed', now)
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
    })
  }

  /** Explicitly cancels a task with revision CAS, immediately fencing grants and enqueuing `grant.revoke`. */
  cancelTask(ledger: LedgerContext, input: CancelTaskInputV1): CoordinationCommandReceiptV1<TaskRecordV1> {
    return this.commitCommand<TaskRecordV1>(ledger, (now, emit) => {
      const task = this.requireOpenOrActiveTask(input.taskId)
      if (task.revision !== input.expectedRevision) {
        throw new CoordinationError('CONFLICT', 'task revision mismatch on cancelTask')
      }
      this.db
        .prepare(
          `UPDATE tasks SET state = 'cancelled', cancel_reason = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
        )
        .run(input.reason, now, task.id)
      this.closeTaskAssignmentsAndEnqueueGrantRevokes(task.id, 'cancelled', now)
      const updated: TaskRecordV1 = {
        ...task,
        state: 'cancelled',
        cancelReason: input.reason,
        revision: task.revision + 1,
        updatedAt: now,
      }
      emit({ kind: 'task.cancelled', taskId: task.id, scopeId: task.scopeId, occurredAt: now, task: updated })
      return updated
    })
  }

  /** Fences stale execution leases and marks active runs/attempts whose outcome is unknown as `in-doubt`. */
  reconcileAfterRestart(options?: RestartReconcileOptions): RestartReconcileSummary {
    const nowMs = options?.nowMs ?? Date.now()
    const now = toIsoTimestamp(nowMs)
    const gens = options?.activeProviderGenerations ?? {}
    return withTransaction(this.db, () => {
      const leases = this.db.prepare('SELECT * FROM execution_leases').all() as unknown as LeaseRow[]
      const fencedLeaseIds: LeaseId[] = []
      const inDoubtRunIds: RunId[] = []
      const inDoubtAttemptIds: AttemptId[] = []

      for (const row of leases) {
        const lease = toLeaseRecord(row)
        const currentGen = gens[lease.sessionRef.providerInstanceId]
        const expired = Date.parse(lease.expiresAt) <= nowMs
        const staleGen = currentGen === undefined || lease.providerGeneration < currentGen
        if (!expired && !staleGen) continue

        fencedLeaseIds.push(lease.leaseId)
        this.db.prepare('DELETE FROM execution_leases WHERE lease_id = ?').run(lease.leaseId)
        this.db.prepare('UPDATE assignments SET lease_id = NULL, updated_at = ? WHERE id = ?').run(now, lease.assignmentId)
        this.db
          .prepare(`UPDATE attempts SET state = 'in-doubt', reason = ?, ended_at = ? WHERE id = ? AND state = 'running'`)
          .run('fenced after restart; execution outcome unknown', now, lease.attemptId)
        this.db
          .prepare(`UPDATE runs SET state = 'in-doubt', revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'running'`)
          .run(now, lease.runId)
        inDoubtRunIds.push(lease.runId)
        inDoubtAttemptIds.push(lease.attemptId)
      }
      return { fencedLeaseIds, inDoubtRunIds, inDoubtAttemptIds }
    })
  }

  /** Lists pending outbox rows in FIFO order for background drainage. */
  listPendingOutbox(): readonly CoordinationOutboxRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM coordination_outbox WHERE status = 'pending' ORDER BY created_at ASC, id ASC`)
      .all() as Array<{
      id: string
      kind: 'grant.revoke' | 'report.deliver'
      task_id: string
      payload_json: string
      status: 'pending' | 'completed' | 'failed'
      attempts: number
    }>
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      taskId: r.task_id as TaskId,
      payload: JSON.parse(r.payload_json) as Readonly<Record<string, unknown>>,
      status: r.status,
      attempts: r.attempts,
    }))
  }

  /** Marks an outbox row completed (and updates report delivery status when applicable). */
  markOutboxCompleted(outboxId: string, reportId?: ReportId): void {
    const now = nowIsoTimestamp()
    withTransaction(this.db, () => {
      this.db
        .prepare(`UPDATE coordination_outbox SET status = 'completed', attempts = attempts + 1, updated_at = ? WHERE id = ?`)
        .run(now, outboxId)
      if (reportId) {
        this.db.prepare(`UPDATE task_reports SET delivery_status = 'delivered' WHERE id = ?`).run(reportId)
      }
    })
  }

  private commitCommand<T>(
    ledger: LedgerContext,
    mutate: (
      now: IsoTimestamp,
      emit: (payload: DistributiveOmit<CoordinationEventV1, 'cursor'>) => void,
    ) => T,
  ): CoordinationCommandReceiptV1<T> {
    const published: CoordinationEventV1[] = []
    const receipt = withTransaction(this.db, () => {
      const existing = this.lookupLedger<T>(ledger)
      if (existing) return existing
      const now = nowIsoTimestamp()
      const data = mutate(now, (payload) => {
        const res = this.db
          .prepare('INSERT INTO coordination_events (task_id, scope_id, event_json) VALUES (?, ?, ?)')
          .run(payload.taskId, payload.scopeId, '{}')
        const seq = Number(res.lastInsertRowid)
        const event = { ...payload, cursor: asCursor(String(seq)) } as CoordinationEventV1
        this.db.prepare('UPDATE coordination_events SET event_json = ? WHERE seq = ?').run(JSON.stringify(event), seq)
        published.push(event)
      })
      const created: CoordinationCommandReceiptV1<T> = {
        requestId: ledger.requestId,
        replayed: false,
        data,
      }
      this.db
        .prepare(
          `INSERT INTO coordination_command_ledger (namespace, request_id, command_name, payload_digest, receipt_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(ledger.namespace, ledger.requestId, ledger.commandName, ledger.payloadDigest, JSON.stringify(created), now)
      return created
    })
    if (published.length > 0) this.onEvents?.(published)
    return receipt
  }

  private requireOpenOrActiveTask(taskId: TaskId): TaskRecordV1 {
    const task = this.getTask(taskId)
    if (!task) throw new CoordinationError('NOT_FOUND', 'task not found')
    if (task.state === 'completed' || task.state === 'cancelled') {
      throw new CoordinationError('CONFLICT', `task is already ${task.state}`)
    }
    return task
  }

  private insertLease(lease: ExecutionLeaseV1): void {
    try {
      this.db
        .prepare(
          `INSERT INTO execution_leases (lease_id, session_ref_id, session_ref_json, assignment_id, run_id, attempt_id, provider_generation, acquired_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          lease.leaseId,
          lease.sessionRef.id,
          JSON.stringify(lease.sessionRef),
          lease.assignmentId,
          lease.runId,
          lease.attemptId,
          lease.providerGeneration,
          lease.acquiredAt,
          lease.expiresAt,
        )
    } catch {
      throw new CoordinationError('CONFLICT', 'session already holds an active execution lease')
    }
  }

  private closeTaskAssignmentsAndEnqueueGrantRevokes(
    taskId: TaskId,
    terminalState: 'completed' | 'cancelled',
    now: IsoTimestamp,
  ): void {
    const assignments = this.db.prepare('SELECT id, grant_id FROM assignments WHERE task_id = ?').all(taskId) as Array<{
      id: string
      grant_id: string | null
    }>
    for (const row of assignments) {
      this.db.prepare('DELETE FROM execution_leases WHERE assignment_id = ?').run(row.id)
      this.db
        .prepare('UPDATE assignments SET state = ?, lease_id = NULL, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(terminalState, now, row.id)
      if (row.grant_id) {
        this.enqueueOutbox('grant.revoke', taskId, { grantId: row.grant_id, taskId }, now)
      }
    }
  }

  private enqueueOutbox(
    kind: 'grant.revoke' | 'report.deliver',
    taskId: TaskId,
    payload: Readonly<Record<string, unknown>>,
    now: IsoTimestamp,
  ): void {
    this.db
      .prepare(
        `INSERT INTO coordination_outbox (id, kind, task_id, payload_json, status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(`out_${randomUUID()}`, kind, taskId, JSON.stringify(payload), now, now)
  }
}
