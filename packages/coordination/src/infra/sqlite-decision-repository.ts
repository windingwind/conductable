/**
 * Durable SQLite `DecisionRepository` built on Node's built-in `node:sqlite` (ADR-0005, ADR-0011 §4).
 * Uses `WAL`, `busy_timeout = 5000`, `STRICT` tables, `BEGIN IMMEDIATE` atomic transactions,
 * owner-only `0700`/`0600` file modes, and safe `ConductableErrorV1` mapping (no raw SQLite text).
 */
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  conductableError,
  fail,
  isConductableErrorV1,
  ok,
  type ConductableErrorV1,
  type Cursor,
  type IdentityNamespace,
  type IsoTimestamp,
  type PageV1,
  type PayloadDigest,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import type {
  DecisionApplyState,
  DecisionCommandReceiptV1,
  DecisionId,
  DecisionRouteExplanationV1,
  DecisionStatus,
  DecisionV1,
} from '@conductable/api-v1/coordination'
import type { SessionId } from '@conductable/api-v1/session'
import type {
  CreateDecisionAtomicInput,
  DecisionOutboxEntry,
  DecisionRepository,
  ListDecisionsFilter,
  UpdateDecisionCasInput,
} from './decision-repository.js'

/** Current schema version of `coordination.sqlite` Decision tables. */
export const DECISION_SCHEMA_VERSION = 1 as const

/** Options for opening `SqliteDecisionRepository`. */
export interface SqliteDecisionRepositoryOptions {
  /** Absolute file path or `':memory:'`. */
  readonly dbPath: string
}

function mapStorageError(op: string, err: unknown): ConductableErrorV1 {
  if (isConductableErrorV1(err)) return err
  return conductableError('UNAVAILABLE', `Coordination storage error during ${op}`)
}

function initSchema(db: DatabaseSync): void {
  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const version = versionRow?.user_version ?? 0
  if (version > DECISION_SCHEMA_VERSION) {
    throw conductableError('UNSUPPORTED', `Unsupported coordination schema version ${version}`)
  }
  if (version === 0) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS decisions (
        decision_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        native_request_id TEXT NOT NULL,
        session_generation INTEGER NOT NULL,
        action_digest TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        status TEXT NOT NULL,
        apply_state TEXT NOT NULL,
        revision INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_decisions_native_req
        ON decisions (session_id, native_request_id, session_generation, action_digest);
      CREATE TABLE IF NOT EXISTS decision_explanations (
        decision_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS decision_ledger (
        namespace TEXT NOT NULL,
        request_id TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        PRIMARY KEY (namespace, request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS decision_outbox (
        decision_id TEXT PRIMARY KEY,
        apply_request_id TEXT NOT NULL,
        approver_namespace TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      PRAGMA user_version = ${DECISION_SCHEMA_VERSION};
      COMMIT;
    `)
  }
}

/** Durable SQLite implementation of `DecisionRepository`. */
export class SqliteDecisionRepository implements DecisionRepository {
  private readonly db: DatabaseSync

  constructor(options: SqliteDecisionRepositoryOptions) {
    try {
      if (options.dbPath !== ':memory:') {
        mkdirSync(dirname(options.dbPath), { recursive: true, mode: 0o700 })
      }
      this.db = new DatabaseSync(options.dbPath)
      this.db.exec('PRAGMA busy_timeout = 5000')
      if (options.dbPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL')
        chmodSync(options.dbPath, 0o600)
      }
      initSchema(this.db)
    } catch (err) {
      throw mapStorageError('open', err)
    }
  }

  private runTx<T>(op: string, fn: () => T): T {
    try {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const res = fn()
        this.db.exec('COMMIT')
        return res
      } catch (inner) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // Ignore rollback error when handle is already closed or aborted.
        }
        throw inner
      }
    } catch (err) {
      throw mapStorageError(op, err)
    }
  }

  getDecision(id: DecisionId): DecisionV1 | undefined {
    try {
      const row = this.db.prepare('SELECT payload_json FROM decisions WHERE decision_id = ?').get(id) as
        | { payload_json: string }
        | undefined
      return row ? (JSON.parse(row.payload_json) as DecisionV1) : undefined
    } catch (err) {
      throw mapStorageError('getDecision', err)
    }
  }

  findByNativeRequest(
    sessionId: SessionId,
    nativeRequestId: string,
    sessionGeneration: number,
    actionDigest: string,
  ): DecisionV1 | undefined {
    try {
      const row = this.db
        .prepare(
          'SELECT payload_json FROM decisions WHERE session_id = ? AND native_request_id = ? AND session_generation = ? AND action_digest = ?',
        )
        .get(sessionId, nativeRequestId, sessionGeneration, actionDigest) as { payload_json: string } | undefined
      return row ? (JSON.parse(row.payload_json) as DecisionV1) : undefined
    } catch (err) {
      throw mapStorageError('findByNativeRequest', err)
    }
  }

  listDecisions(filter: ListDecisionsFilter): PageV1<DecisionV1> {
    try {
      const status = filter.status ?? 'pending'
      const rows = (
        filter.scopeId !== undefined
          ? this.db
              .prepare('SELECT payload_json FROM decisions WHERE status = ? AND scope_id = ? ORDER BY updated_at DESC, decision_id ASC')
              .all(status, filter.scopeId)
          : this.db
              .prepare('SELECT payload_json FROM decisions WHERE status = ? ORDER BY updated_at DESC, decision_id ASC')
              .all(status)
      ) as Array<{ payload_json: string }>
      const all = rows
        .map(r => JSON.parse(r.payload_json) as DecisionV1)
        .filter(d => filter.approverId === undefined || d.route.some(s => s.approverId === filter.approverId))
      const offset = filter.cursor ? Math.max(0, Number.parseInt(filter.cursor, 10) || 0) : 0
      const limit = filter.limit ?? 50
      const items = all.slice(offset, offset + limit)
      const nextOffset = offset + items.length
      return {
        items,
        total: all.length,
        ...(nextOffset < all.length ? { nextCursor: String(nextOffset) as Cursor } : {}),
      }
    } catch (err) {
      throw mapStorageError('listDecisions', err)
    }
  }

  getRouteExplanation(id: DecisionId): DecisionRouteExplanationV1 | undefined {
    try {
      const row = this.db.prepare('SELECT payload_json FROM decision_explanations WHERE decision_id = ?').get(id) as
        | { payload_json: string }
        | undefined
      return row ? (JSON.parse(row.payload_json) as DecisionRouteExplanationV1) : undefined
    } catch (err) {
      throw mapStorageError('getRouteExplanation', err)
    }
  }

  private lookupLedgerInTx(
    namespace: IdentityNamespace,
    requestId: RequestId,
    payloadDigest: PayloadDigest,
  ): ResultV1<DecisionCommandReceiptV1> | undefined {
    const row = this.db
      .prepare('SELECT payload_digest, decision_id FROM decision_ledger WHERE namespace = ? AND request_id = ?')
      .get(namespace, requestId) as { payload_digest: string; decision_id: string } | undefined
    if (!row) return undefined
    if (row.payload_digest !== payloadDigest) {
      return fail(conductableError('CONFLICT', 'requestId was already used with a different payload'))
    }
    const dec = this.getDecision(row.decision_id as DecisionId)
    if (!dec) return fail(conductableError('NOT_FOUND', 'Recorded decision no longer exists'))
    return ok({ decision: dec, replayed: true })
  }

  lookupLedger(
    namespace: IdentityNamespace,
    requestId: RequestId,
    payloadDigest: PayloadDigest,
  ): ResultV1<DecisionCommandReceiptV1> | undefined {
    try {
      return this.lookupLedgerInTx(namespace, requestId, payloadDigest)
    } catch (err) {
      throw mapStorageError('lookupLedger', err)
    }
  }

  createDecisionAtomic(input: CreateDecisionAtomicInput): ResultV1<DecisionCommandReceiptV1> {
    return this.runTx('createDecisionAtomic', () => {
      const hit = this.lookupLedgerInTx(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest)
      if (hit !== undefined) return hit
      const existing = this.findByNativeRequest(
        input.decision.target.id,
        input.decision.nativeRequestId,
        input.decision.sessionGeneration,
        input.decision.actionDigest,
      )
      if (existing) {
        this.db
          .prepare('INSERT INTO decision_ledger (namespace, request_id, payload_digest, decision_id) VALUES (?, ?, ?, ?)')
          .run(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest, existing.id)
        return ok({ decision: existing, replayed: false })
      }
      this.db
        .prepare(
          `INSERT INTO decisions
            (decision_id, session_id, native_request_id, session_generation, action_digest, scope_id, status, apply_state, revision, payload_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.decision.id,
          input.decision.target.id,
          input.decision.nativeRequestId,
          input.decision.sessionGeneration,
          input.decision.actionDigest,
          input.decision.scopeId,
          input.decision.status,
          input.decision.applyState,
          input.decision.revision,
          JSON.stringify(input.decision),
          input.decision.updatedAt,
        )
      this.db
        .prepare('INSERT INTO decision_explanations (decision_id, payload_json) VALUES (?, ?)')
        .run(input.decision.id, JSON.stringify(input.explanation))
      this.db
        .prepare('INSERT INTO decision_ledger (namespace, request_id, payload_digest, decision_id) VALUES (?, ?, ?, ?)')
        .run(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest, input.decision.id)
      if (input.outbox) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO decision_outbox (decision_id, apply_request_id, approver_namespace, created_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(input.outbox.decisionId, input.outbox.applyRequestId, input.outbox.approverNamespace, input.outbox.createdAt)
      }
      return ok({ decision: input.decision, replayed: false })
    })
  }

  updateDecisionCasAtomic(input: UpdateDecisionCasInput): ResultV1<DecisionCommandReceiptV1> {
    return this.runTx('updateDecisionCasAtomic', () => {
      const hit = this.lookupLedgerInTx(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest)
      if (hit !== undefined) return hit
      const current = this.getDecision(input.decisionId)
      if (!current) return fail(conductableError('NOT_FOUND', `Decision not found: ${input.decisionId}`))
      const updated = this.db
        .prepare(
          `UPDATE decisions
             SET status = ?, apply_state = ?, revision = ?, payload_json = ?, updated_at = ?
           WHERE decision_id = ? AND revision = ?`,
        )
        .run(
          input.next.status,
          input.next.applyState,
          input.next.revision,
          JSON.stringify(input.next),
          input.next.updatedAt,
          input.decisionId,
          input.expectedRevision,
        )
      if (Number(updated.changes) === 0) {
        return fail(conductableError('CONFLICT', `Decision revision mismatch for ${input.decisionId}`))
      }
      this.db
        .prepare('INSERT INTO decision_ledger (namespace, request_id, payload_digest, decision_id) VALUES (?, ?, ?, ?)')
        .run(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest, input.decisionId)
      if (input.outbox) {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO decision_outbox (decision_id, apply_request_id, approver_namespace, created_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(input.outbox.decisionId, input.outbox.applyRequestId, input.outbox.approverNamespace, input.outbox.createdAt)
      }
      return ok({ decision: input.next, replayed: false })
    })
  }

  updateApplyStateAtomic(
    decisionId: DecisionId,
    applyState: DecisionApplyState,
    updatedAt: IsoTimestamp,
    status?: DecisionStatus,
  ): DecisionV1 | undefined {
    return this.runTx('updateApplyStateAtomic', () => {
      const current = this.getDecision(decisionId)
      if (!current) return undefined
      const next: DecisionV1 = {
        ...current,
        applyState,
        updatedAt,
        ...(status !== undefined ? { status } : {}),
      }
      this.db
        .prepare('UPDATE decisions SET status = ?, apply_state = ?, payload_json = ?, updated_at = ? WHERE decision_id = ?')
        .run(next.status, next.applyState, JSON.stringify(next), next.updatedAt, decisionId)
      if (applyState !== 'pending') {
        this.db.prepare('DELETE FROM decision_outbox WHERE decision_id = ?').run(decisionId)
      }
      return next
    })
  }

  listPendingOutbox(): readonly DecisionOutboxEntry[] {
    try {
      const rows = this.db
        .prepare('SELECT decision_id, apply_request_id, approver_namespace, created_at FROM decision_outbox ORDER BY created_at ASC')
        .all() as Array<{
        decision_id: string
        apply_request_id: string
        approver_namespace: string
        created_at: string
      }>
      return rows.map(r => ({
        decisionId: r.decision_id as DecisionId,
        applyRequestId: r.apply_request_id as RequestId,
        approverNamespace: r.approver_namespace as IdentityNamespace,
        createdAt: r.created_at as IsoTimestamp,
      }))
    } catch (err) {
      throw mapStorageError('listPendingOutbox', err)
    }
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      // Ignore redundant close on an already-closed handle.
    }
  }
}
