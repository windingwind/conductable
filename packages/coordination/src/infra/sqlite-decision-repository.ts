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
  type Revision,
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
  DecisionLedgerWrite,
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
      CREATE INDEX IF NOT EXISTS idx_decisions_session_native
        ON decisions (session_id, native_request_id, session_generation);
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
        expected_payload_digest TEXT NOT NULL,
        dispatchable INTEGER NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      PRAGMA user_version = ${DECISION_SCHEMA_VERSION};
      COMMIT;
    `)
  }
}

interface OutboxRow {
  decision_id: string
  apply_request_id: string
  approver_namespace: string
  expected_payload_digest: string
  dispatchable: number
  created_at: string
}

function rowToOutbox(r: OutboxRow): DecisionOutboxEntry {
  return {
    decisionId: r.decision_id as DecisionId,
    applyRequestId: r.apply_request_id as RequestId,
    approverNamespace: r.approver_namespace as IdentityNamespace,
    expectedPayloadDigest: r.expected_payload_digest as PayloadDigest,
    dispatchable: r.dispatchable === 1,
    createdAt: r.created_at as IsoTimestamp,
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

  findBySessionNativeRequest(
    sessionId: SessionId,
    nativeRequestId: string,
    sessionGeneration: number,
  ): readonly DecisionV1[] {
    try {
      const rows = this.db
        .prepare(
          'SELECT payload_json FROM decisions WHERE session_id = ? AND native_request_id = ? AND session_generation = ?',
        )
        .all(sessionId, nativeRequestId, sessionGeneration) as Array<{ payload_json: string }>
      return rows.map(r => JSON.parse(r.payload_json) as DecisionV1)
    } catch (err) {
      throw mapStorageError('findBySessionNativeRequest', err)
    }
  }

  listAllMatching(filter: Pick<ListDecisionsFilter, 'scopeId' | 'approverId' | 'status'>): readonly DecisionV1[] {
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
      return rows
        .map(r => JSON.parse(r.payload_json) as DecisionV1)
        .filter(d => filter.approverId === undefined || d.route.some(s => s.approverId === filter.approverId))
    } catch (err) {
      throw mapStorageError('listAllMatching', err)
    }
  }

  listDecisions(filter: ListDecisionsFilter): PageV1<DecisionV1> {
    const all = this.listAllMatching(filter)
    const offset = filter.cursor ? Math.max(0, Number.parseInt(filter.cursor, 10) || 0) : 0
    const limit = filter.limit ?? 50
    const items = all.slice(offset, offset + limit)
    const nextOffset = offset + items.length
    return {
      items,
      total: all.length,
      ...(nextOffset < all.length ? { nextCursor: String(nextOffset) as Cursor } : {}),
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

  getApplyCorrelation(decisionId: DecisionId): DecisionOutboxEntry | undefined {
    try {
      const row = this.db
        .prepare(
          'SELECT decision_id, apply_request_id, approver_namespace, expected_payload_digest, dispatchable, created_at FROM decision_outbox WHERE decision_id = ?',
        )
        .get(decisionId) as OutboxRow | undefined
      return row ? rowToOutbox(row) : undefined
    } catch (err) {
      throw mapStorageError('getApplyCorrelation', err)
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

  recordLedgerAtomic(ledger: DecisionLedgerWrite, decisionId: DecisionId): ResultV1<DecisionCommandReceiptV1> {
    return this.runTx('recordLedgerAtomic', () => {
      const hit = this.lookupLedgerInTx(ledger.namespace, ledger.requestId, ledger.payloadDigest)
      if (hit !== undefined) return hit
      const decision = this.getDecision(decisionId)
      if (!decision) return fail(conductableError('NOT_FOUND', `Decision not found: ${decisionId}`))
      this.db
        .prepare('INSERT INTO decision_ledger (namespace, request_id, payload_digest, decision_id) VALUES (?, ?, ?, ?)')
        .run(ledger.namespace, ledger.requestId, ledger.payloadDigest, decisionId)
      return ok({ decision, replayed: false })
    })
  }

  private upsertOutboxInTx(outbox: DecisionOutboxEntry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO decision_outbox
          (decision_id, apply_request_id, approver_namespace, expected_payload_digest, dispatchable, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        outbox.decisionId,
        outbox.applyRequestId,
        outbox.approverNamespace,
        outbox.expectedPayloadDigest,
        outbox.dispatchable ? 1 : 0,
        outbox.createdAt,
      )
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
      if (input.outbox) this.upsertOutboxInTx(input.outbox)
      return ok({ decision: input.decision, replayed: false })
    })
  }

  updateDecisionCasAtomic(input: UpdateDecisionCasInput): ResultV1<DecisionCommandReceiptV1> {
    return this.runTx('updateDecisionCasAtomic', () => {
      const hit = this.lookupLedgerInTx(input.ledger.namespace, input.ledger.requestId, input.ledger.payloadDigest)
      if (hit !== undefined) return hit
      const current = this.getDecision(input.decisionId)
      if (!current) return fail(conductableError('NOT_FOUND', `Decision not found: ${input.decisionId}`))
      if (current.status !== 'pending' || current.applyState === 'in-doubt') {
        return fail(conductableError('CONFLICT', `Decision '${input.decisionId}' cannot transition from ${current.status}/${current.applyState}`))
      }
      const updated = this.db
        .prepare(
          `UPDATE decisions
             SET status = ?, apply_state = ?, revision = ?, payload_json = ?, updated_at = ?
           WHERE decision_id = ? AND revision = ? AND status = 'pending' AND apply_state != 'in-doubt'`,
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
      if (input.outbox) this.upsertOutboxInTx(input.outbox)
      return ok({ decision: input.next, replayed: false })
    })
  }

  updateApplyStateAtomic(
    decisionId: DecisionId,
    applyState: DecisionApplyState,
    updatedAt: IsoTimestamp,
    options?: {
      readonly status?: DecisionStatus
      readonly fenceDispatch?: boolean
      readonly expectedRevision?: Revision
      readonly allowedStatuses?: readonly DecisionStatus[]
      readonly allowedApplyStates?: readonly DecisionApplyState[]
    },
  ): DecisionV1 | undefined {
    return this.runTx('updateApplyStateAtomic', () => {
      const current = this.getDecision(decisionId)
      if (!current) return undefined
      if (options?.expectedRevision !== undefined && current.revision !== options.expectedRevision) return undefined
      if (options?.allowedStatuses !== undefined && !options.allowedStatuses.includes(current.status)) return undefined
      if (options?.allowedApplyStates !== undefined && !options.allowedApplyStates.includes(current.applyState)) return undefined
      const statusChanged = options?.status !== undefined && options.status !== current.status
      const nextRev = (statusChanged ? current.revision + 1 : current.revision) as Revision
      const next: DecisionV1 = {
        ...current,
        revision: nextRev,
        applyState,
        updatedAt,
        ...(options?.status !== undefined ? { status: options.status } : {}),
      }
      this.db
        .prepare('UPDATE decisions SET status = ?, apply_state = ?, revision = ?, payload_json = ?, updated_at = ? WHERE decision_id = ?')
        .run(next.status, next.applyState, next.revision, JSON.stringify(next), next.updatedAt, decisionId)
      if (applyState !== 'pending' || options?.fenceDispatch) {
        this.db.prepare('UPDATE decision_outbox SET dispatchable = 0 WHERE decision_id = ?').run(decisionId)
      }
      return next
    })
  }

  listPendingOutbox(): readonly DecisionOutboxEntry[] {
    try {
      const rows = this.db
        .prepare(
          'SELECT decision_id, apply_request_id, approver_namespace, expected_payload_digest, dispatchable, created_at FROM decision_outbox WHERE dispatchable = 1 ORDER BY created_at ASC',
        )
        .all() as unknown as OutboxRow[]
      return rows.map(rowToOutbox)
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
