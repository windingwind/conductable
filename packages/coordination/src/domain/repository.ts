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
  type ConductableErrorV1,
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
import {
  mutateAttachTurn,
  mutateRecordAttemptOutcome,
  mutateRetryAttempt,
  mutateStartRun,
  mutateSubmitReport,
  type CoordinationEventPayload,
  type RunMutationHost,
} from './run-mutations.js'
import {
  mutateCancelTask,
  mutateClaimAssignment,
  mutateCompleteTask,
  mutateCreateTask,
  mutateDelegate,
  type TaskMutationHost,
} from './task-mutations.js'

import {
  completeOutboxRow,
  lookupLedgerEntry,
  queryPendingOutbox,
  recordFailedLedgerEntry,
  recordOutboxAttemptFailure,
  reserveLedgerCommand,
  runReconcileAfterRestart,
  type CoordinationOutboxRow,
  type FailedLedgerRecordResult,
  type RestartReconcileOptions,
  type RestartReconcileSummary,
} from './reconcile-outbox.js'
export type { CoordinationOutboxRow, RestartReconcileOptions, RestartReconcileSummary }

/** Caller-partitioned ledger metadata for idempotent command commits. */
export interface LedgerContext {
  readonly namespace: IdentityNamespace
  readonly requestId: RequestId
  readonly commandName: string
  readonly payloadDigest: string
}

/** SQLite-backed persistence and transactional state machine for `@conductable/coordination`. */
export class CoordinationRepository {
  private readonly runHost: RunMutationHost
  private readonly taskHost: TaskMutationHost

  constructor(
    private readonly db: DatabaseSync,
    private readonly onEvents?: (events: readonly CoordinationEventV1[]) => void,
  ) {
    this.runHost = {
      db: this.db,
      getTask: (id) => this.getTask(id),
      requireOpenOrActiveTask: (id) => this.requireOpenOrActiveTask(id),
      getAssignment: (id) => this.getAssignment(id),
      getRun: (id) => this.getRun(id),
      getAttempt: (id) => this.getAttempt(id),
      listAttemptsForRun: (runId) => this.listAttempts({ runId }).items,
      insertLease: (lease) => this.insertLease(lease),
      enqueueOutbox: (kind, taskId, payload, now) => this.enqueueOutbox(kind, taskId, payload, now),
    }
    this.taskHost = {
      db: this.db,
      requireOpenOrActiveTask: (id) => this.requireOpenOrActiveTask(id),
      getAssignment: (id) => this.getAssignment(id),
      closeTaskAssignmentsAndEnqueueGrantRevokes: (taskId, terminalState, now) =>
        this.closeTaskAssignmentsAndEnqueueGrantRevokes(taskId, terminalState, now),
    }
  }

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

  /** Snapshots the IDs of all execution leases currently persisted in SQLite. */
  listExecutionLeaseIds(): ReadonlySet<string> {
    const rows = this.db.prepare('SELECT lease_id FROM execution_leases').all() as Array<{ lease_id: string }>
    return new Set(rows.map((r) => r.lease_id))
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
  lookupLedger<T>(
    ledger: LedgerContext,
    opts?: { readonly allowReserved?: boolean },
  ): CoordinationCommandReceiptV1<T> | undefined {
    return lookupLedgerEntry<T>(this.db, ledger, opts)
  }

  /** Durably reserves a command in the ledger before external side effects (e.g., grant issuance). */
  reserveCommand<T>(ledger: LedgerContext): CoordinationCommandReceiptV1<T> | undefined {
    return reserveLedgerCommand<T>(this.db, ledger)
  }

  /** Atomically creates a task, records ledger receipt, and emits `task.created`. */
  createTask(ledger: LedgerContext, actorId: ParticipantId, input: CreateTaskInputV1): CoordinationCommandReceiptV1<TaskRecordV1> {
    return this.commitCommand<TaskRecordV1>(ledger, (now, emit) => mutateCreateTask(this.taskHost, actorId, input, now, emit))
  }

  /** Atomically delegates a task to a participant, storing optional cross-team `grantId`. */
  delegate(ledger: LedgerContext, input: DelegateTaskInputV1, grantId?: GrantId, opts?: { readonly allowReserved?: boolean }): CoordinationCommandReceiptV1<AssignmentRecordV1> {
    return this.commitCommand<AssignmentRecordV1>(ledger, (now, emit) => mutateDelegate(this.taskHost, input, grantId, now, emit), opts)
  }

  /** Atomically claims an exclusive task (CAS via unique partial index) or accepts a collaborative assignment. */
  claimAssignment(ledger: LedgerContext, actorId: ParticipantId, input: ClaimAssignmentInputV1): CoordinationCommandReceiptV1<AssignmentRecordV1> {
    return this.commitCommand<AssignmentRecordV1>(ledger, (now, emit) => mutateClaimAssignment(this.taskHost, actorId, input, now, emit))
  }

  /** Atomically acquires a per-session execution lease and starts Run + Attempt #1. */
  startRun(
    ledger: LedgerContext,
    actorId: ParticipantId,
    input: StartRunInputV1,
    providerGeneration = 1,
  ): CoordinationCommandReceiptV1<RunAttemptLeaseResultV1> {
    return this.commitCommand<RunAttemptLeaseResultV1>(ledger, (now, emit) =>
      mutateStartRun(this.runHost, ledger, actorId, input, providerGeneration, now, emit),
    )
  }

  /** Links a harness `ExecutionRef` (Turn) onto an attempt without completing the task. */
  attachTurn(ledger: LedgerContext, input: AttachTurnInputV1): CoordinationCommandReceiptV1<AttemptRecordV1> {
    return this.commitCommand<AttemptRecordV1>(ledger, (now, emit) => mutateAttachTurn(this.runHost, input, now, emit))
  }

  /** Records an outcome on the active running attempt; rejects late/fenced updates with `CONFLICT`. */
  recordAttemptOutcome(
    ledger: LedgerContext,
    input: RecordAttemptOutcomeInputV1,
  ): CoordinationCommandReceiptV1<AttemptRecordV1> {
    return this.commitCommand<AttemptRecordV1>(ledger, (now, emit) =>
      mutateRecordAttemptOutcome(this.runHost, input, now, emit),
    )
  }

  /** Allocates a bounded retry attempt with new `AttemptId`; rejects `in-doubt` with `IN_DOUBT`. */
  retryAttempt(
    ledger: LedgerContext,
    input: RetryAttemptInputV1,
    providerGeneration = 1,
  ): CoordinationCommandReceiptV1<RunAttemptLeaseResultV1> {
    return this.commitCommand<RunAttemptLeaseResultV1>(ledger, (now, emit) =>
      mutateRetryAttempt(this.runHost, ledger, input, providerGeneration, now, emit),
    )
  }

  /** Persists an independent report and enqueues a `report.deliver` outbox entry when recipients exist. */
  submitReport(
    ledger: LedgerContext,
    actorId: ParticipantId,
    input: SubmitReportInputV1,
    recipients: readonly ParticipantId[],
    deliveryStatus: ReportDeliveryStatus,
  ): CoordinationCommandReceiptV1<TaskReportRecordV1> {
    return this.commitCommand<TaskReportRecordV1>(ledger, (now, emit) =>
      mutateSubmitReport(this.runHost, actorId, input, recipients, deliveryStatus, now, emit),
    )
  }

  /** Explicitly completes a task with evidence + revision CAS, immediately fencing grants and enqueuing `grant.revoke`. */
  completeTask(ledger: LedgerContext, input: CompleteTaskInputV1): CoordinationCommandReceiptV1<TaskRecordV1> {
    return this.commitCommand<TaskRecordV1>(ledger, (now, emit) => mutateCompleteTask(this.taskHost, input, now, emit))
  }

  /** Explicitly cancels a task with revision CAS, immediately fencing grants and enqueuing `grant.revoke`. */
  cancelTask(ledger: LedgerContext, input: CancelTaskInputV1): CoordinationCommandReceiptV1<TaskRecordV1> {
    return this.commitCommand<TaskRecordV1>(ledger, (now, emit) => mutateCancelTask(this.taskHost, input, now, emit))
  }

  /** Fences stale execution leases and marks active runs/attempts whose outcome is unknown as `in-doubt`. */
  reconcileAfterRestart(options?: RestartReconcileOptions): RestartReconcileSummary {
    return runReconcileAfterRestart(this.db, options)
  }

  /** Lists pending outbox rows in FIFO order for background drainage. */
  listPendingOutbox(): readonly CoordinationOutboxRow[] {
    return queryPendingOutbox(this.db)
  }

  /** Marks an outbox row completed (and updates report delivery status when applicable). */
  markOutboxCompleted(outboxId: string, reportId?: ReportId): void { completeOutboxRow(this.db, outboxId, reportId) }
  /** Increments outbox attempt count on failure while keeping the row pending; returns attempt count. */
  recordOutboxFailure(outboxId: string): number { return recordOutboxAttemptFailure(this.db, outboxId) }

  /** Atomically records a failed command outcome (never overwriting a committed success) and optional `grant.revoke` row. */
  recordFailedCommand(
    ledger: LedgerContext,
    code: ConductableErrorV1['code'],
    message: string,
    grantRevoke?: { readonly taskId: TaskId; readonly grantId: GrantId },
  ): FailedLedgerRecordResult {
    return recordFailedLedgerEntry(this.db, ledger, code, message, grantRevoke)
  }

  private commitCommand<T>(
    ledger: LedgerContext,
    mutate: (now: IsoTimestamp, emit: (payload: CoordinationEventPayload) => void) => T,
    opts?: { readonly allowReserved?: boolean },
  ): CoordinationCommandReceiptV1<T> {
    const published: CoordinationEventV1[] = []
    const receipt = withTransaction(this.db, () => {
      const existing = this.lookupLedger<T>(ledger, opts)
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
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(namespace, request_id) DO UPDATE SET receipt_json = excluded.receipt_json
           WHERE payload_digest = excluded.payload_digest`,
        )
        .run(ledger.namespace, ledger.requestId, ledger.commandName, ledger.payloadDigest, JSON.stringify(created), now)
      return created
    })
    if (published.length > 0 && this.onEvents) {
      try {
        this.onEvents(published)
      } catch {
        // Post-commit event publication errors must never roll back or trigger compensation
        // for an already-committed ledger transaction.
      }
    }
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
