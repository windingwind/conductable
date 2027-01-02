/**
 * Restart reconciliation and durable outbox persistence helpers for `CoordinationRepository`.
 */
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { nowIsoTimestamp, toIsoTimestamp, type ConductableErrorV1 } from '@conductable/api-v1/common'
import type {
  AttemptId,
  CoordinationCommandReceiptV1,
  LeaseId,
  ReportId,
  RunId,
  TaskId,
} from '@conductable/api-v1/coordination'
import type { GrantId } from '@conductable/api-v1/organization'
import { CoordinationError, withTransaction } from '../infra/sqlite.js'
import { toLeaseRecord, type LeaseRow } from './repository-records.js'
import type { LedgerContext } from './repository.js'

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
  /**
   * Whether leases whose provider is absent from `activeProviderGenerations` are treated as stale
   * (defaults to `true` for Boot 2 full-host restart; set `false` for same-host plugin reload).
   */
  readonly fenceUnknownProviderGenerations?: boolean
  /**
   * Optional snapshot of lease IDs that already existed when the DB was opened on this boot.
   * When provided, `fenceUnknownProviderGenerations` applies only to leases in this set so live
   * leases created during the current boot are never fenced as pre-restart leases (expired or
   * explicitly older-generation leases are still reclaimed).
   */
  readonly restoredLeaseIds?: ReadonlySet<string>
}

/** Fences stale execution leases and marks active runs/attempts whose outcome is unknown as `in-doubt`. */
export function runReconcileAfterRestart(
  db: DatabaseSync,
  options?: RestartReconcileOptions,
): RestartReconcileSummary {
  const nowMs = options?.nowMs ?? Date.now()
  const now = toIsoTimestamp(nowMs)
  const gens = options?.activeProviderGenerations ?? {}
  return withTransaction(db, () => {
    const leases = db.prepare('SELECT * FROM execution_leases').all() as unknown as LeaseRow[]
    const fencedLeaseIds: LeaseId[] = []
    const inDoubtRunIds: RunId[] = []
    const inDoubtAttemptIds: AttemptId[] = []

    const fenceUnknown = options?.fenceUnknownProviderGenerations !== false
    const restoredIds = options?.restoredLeaseIds
    for (const row of leases) {
      const lease = toLeaseRecord(row)
      const currentGen = gens[lease.sessionRef.providerInstanceId]
      const expired = Date.parse(lease.expiresAt) <= nowMs
      const isRestored = restoredIds ? restoredIds.has(lease.leaseId) : true
      const staleGen =
        currentGen !== undefined
          ? lease.providerGeneration < currentGen
          : fenceUnknown && isRestored
      if (!expired && !staleGen) continue

      fencedLeaseIds.push(lease.leaseId)
      db.prepare('DELETE FROM execution_leases WHERE lease_id = ?').run(lease.leaseId)
      db.prepare('UPDATE assignments SET lease_id = NULL, updated_at = ? WHERE id = ? AND lease_id = ?').run(
        now,
        lease.assignmentId,
        lease.leaseId,
      )
      db.prepare(`UPDATE attempts SET state = 'in-doubt', reason = ?, ended_at = ? WHERE id = ? AND state = 'running'`).run(
        'fenced after restart; execution outcome unknown',
        now,
        lease.attemptId,
      )
      db.prepare(`UPDATE runs SET state = 'in-doubt', revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'running'`).run(
        now,
        lease.runId,
      )
      inDoubtRunIds.push(lease.runId)
      inDoubtAttemptIds.push(lease.attemptId)
    }
    return { fencedLeaseIds, inDoubtRunIds, inDoubtAttemptIds }
  })
}

/** Lists pending outbox rows in FIFO order for background drainage. */
export function queryPendingOutbox(db: DatabaseSync): readonly CoordinationOutboxRow[] {
  const rows = db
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
export function completeOutboxRow(db: DatabaseSync, outboxId: string, reportId?: ReportId): void {
  const now = nowIsoTimestamp()
  withTransaction(db, () => {
    db.prepare(`UPDATE coordination_outbox SET status = 'completed', attempts = attempts + 1, updated_at = ? WHERE id = ?`).run(
      now,
      outboxId,
    )
    if (reportId) {
      db.prepare(`UPDATE task_reports SET delivery_status = 'delivered' WHERE id = ?`).run(reportId)
    }
  })
}

/** Records a failed outbox delivery attempt while keeping the row pending for retry; returns new attempt count. */
export function recordOutboxAttemptFailure(db: DatabaseSync, outboxId: string): number {
  const now = nowIsoTimestamp()
  return withTransaction(db, () => {
    db.prepare(`UPDATE coordination_outbox SET attempts = attempts + 1, updated_at = ? WHERE id = ?`).run(now, outboxId)
    const row = db.prepare('SELECT attempts FROM coordination_outbox WHERE id = ?').get(outboxId) as
      | { attempts: number }
      | undefined
    return row?.attempts ?? 1
  })
}

/**
 * Looks up an existing command receipt in `coordination_command_ledger`, throwing `CONFLICT` on
 * digest mismatch or `CoordinationError` on a recorded failure/reservation (unless `allowReserved`).
 */
export function lookupLedgerEntry<T>(
  db: DatabaseSync,
  ledger: LedgerContext,
  opts?: { readonly allowReserved?: boolean },
): CoordinationCommandReceiptV1<T> | undefined {
  const row = db
    .prepare('SELECT payload_digest, receipt_json FROM coordination_command_ledger WHERE namespace = ? AND request_id = ?')
    .get(ledger.namespace, ledger.requestId) as { payload_digest: string; receipt_json: string } | undefined
  if (!row) return undefined
  if (row.payload_digest !== ledger.payloadDigest) {
    throw new CoordinationError('CONFLICT', 'requestId already used with a different payload')
  }
  const stored = JSON.parse(row.receipt_json) as
    | CoordinationCommandReceiptV1<T>
    | {
        readonly failed: true
        readonly reserved?: true
        readonly code: ConductableErrorV1['code']
        readonly message: string
      }
  if ('failed' in stored && stored.failed) {
    if (opts?.allowReserved && stored.reserved) return undefined
    throw new CoordinationError(stored.code, stored.message)
  }
  return { ...(stored as CoordinationCommandReceiptV1<T>), replayed: true }
}

/**
 * Durably reserves `(namespace, requestId, payloadDigest)` in `coordination_command_ledger` BEFORE
 * calling an external grant issuer. If the command was already committed, returns the cached
 * receipt; if already reserved/failed or mismatched, throws `CoordinationError`.
 */
export function reserveLedgerCommand<T>(
  db: DatabaseSync,
  ledger: LedgerContext,
): CoordinationCommandReceiptV1<T> | undefined {
  const now = nowIsoTimestamp()
  return withTransaction(db, () => {
    const existing = lookupLedgerEntry<T>(db, ledger)
    if (existing) return existing
    db.prepare(
      `INSERT INTO coordination_command_ledger (namespace, request_id, command_name, payload_digest, receipt_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      ledger.namespace,
      ledger.requestId,
      ledger.commandName,
      ledger.payloadDigest,
      JSON.stringify({
        failed: true,
        reserved: true,
        code: 'IN_DOUBT',
        message: 'delegate command reserved before external grant issuance; retry with a new requestId',
      }),
      now,
    )
    return undefined
  })
}

/** Result of `recordFailedLedgerEntry`. */
export interface FailedLedgerRecordResult {
  /** `true` when the command had already committed successfully (no failure recorded or revoke queued). */
  readonly alreadyCommitted: boolean
  /** Pending `grant.revoke` outbox row ID when enqueued. */
  readonly outboxId?: string
}

/**
 * Atomically records a failed command outcome in `coordination_command_ledger` (only when absent
 * or upgrading a matching reservation — NEVER overwriting a committed success) and optionally
 * enqueues a durable `grant.revoke` outbox row.
 */
export function recordFailedLedgerEntry(
  db: DatabaseSync,
  ledger: LedgerContext,
  code: ConductableErrorV1['code'],
  message: string,
  grantRevoke?: { readonly taskId: TaskId; readonly grantId: GrantId },
): FailedLedgerRecordResult {
  const now = nowIsoTimestamp()
  return withTransaction(db, () => {
    const existing = db
      .prepare('SELECT payload_digest, receipt_json FROM coordination_command_ledger WHERE namespace = ? AND request_id = ?')
      .get(ledger.namespace, ledger.requestId) as { payload_digest: string; receipt_json: string } | undefined
    if (existing) {
      if (existing.payload_digest !== ledger.payloadDigest) {
        return { alreadyCommitted: true }
      }
      const parsed = JSON.parse(existing.receipt_json) as { readonly failed?: boolean; readonly reserved?: boolean }
      if (!parsed.failed) {
        // Command already committed successfully; never overwrite receipt or schedule grant revocation.
        return { alreadyCommitted: true }
      }
      if (parsed.reserved) {
        db.prepare(
          'UPDATE coordination_command_ledger SET receipt_json = ? WHERE namespace = ? AND request_id = ? AND payload_digest = ?',
        ).run(JSON.stringify({ failed: true, code, message }), ledger.namespace, ledger.requestId, ledger.payloadDigest)
      }
    } else {
      db.prepare(
        `INSERT INTO coordination_command_ledger (namespace, request_id, command_name, payload_digest, receipt_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        ledger.namespace,
        ledger.requestId,
        ledger.commandName,
        ledger.payloadDigest,
        JSON.stringify({ failed: true, code, message }),
        now,
      )
    }
    if (!grantRevoke) return { alreadyCommitted: false }
    const outboxId = `out_${randomUUID()}`
    db.prepare(
      `INSERT INTO coordination_outbox (id, kind, task_id, payload_json, status, attempts, created_at, updated_at)
       VALUES (?, 'grant.revoke', ?, ?, 'pending', 0, ?, ?)`,
    ).run(
      outboxId,
      grantRevoke.taskId,
      JSON.stringify({ grantId: grantRevoke.grantId, taskId: grantRevoke.taskId }),
      now,
      now,
    )
    return { alreadyCommitted: false, outboxId }
  })
}
