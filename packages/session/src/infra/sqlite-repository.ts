/**
 * Durable profile-local SQLite implementation of `SessionRepository` using Node's built-in
 * `node:sqlite` (`DatabaseSync`) per ADR-0005 and directive §4.
 * Persists sessions (including managed/adopted ownership and native IDs/states), command ledger
 * reservations/settlements, and provider epochs in `BEGIN IMMEDIATE` transactions.
 */
import { DatabaseSync } from 'node:sqlite'
import type { IdentityNamespace, RequestId } from '@conductable/api-v1/common'
import type {
  ProviderInstanceId,
  SessionId,
  SessionObservation,
} from '@conductable/api-v1/session'
import type { LedgerRecord, SessionRepository } from './repository.js'
import {
  createConsistentBackup,
  ensureOwnerOnlyDbFile,
  mapSqliteError,
  runVersionedMigrations,
  type SessionJournalMode,
  type SessionMigrationStep,
} from './sqlite-helpers.js'

/** Current `@conductable/session` SQLite schema version (`PRAGMA user_version`). */
export const SESSION_SCHEMA_VERSION = 1

/** Configuration options for `SqliteSessionRepository`. */
export interface SqliteSessionRepositoryOptions {
  /** Database file path or `':memory:'` for deterministic unit tests. */
  readonly dbPath: string
  /** Directory for pre-migration consistent `VACUUM INTO` backups (ADR-0005). */
  readonly backupDir?: string
  /** SQLite journal mode; defaults to `'WAL'` (skipped for `':memory:'`). */
  readonly journalMode?: SessionJournalMode
  /** Busy timeout in milliseconds; defaults to `5000` (ADR-0005). */
  readonly busyTimeoutMs?: number
  /** Optional custom migration list for testing forward upgrades and rollback. */
  readonly migrations?: readonly SessionMigrationStep[]
}

function applySchemaV1(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      provider_instance_id TEXT NOT NULL,
      native_id TEXT NOT NULL,
      ownership TEXT NOT NULL,
      native_state TEXT NOT NULL,
      observation_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_sessions_provider ON sessions(provider_instance_id);

    CREATE TABLE IF NOT EXISTS command_ledger (
      namespace TEXT NOT NULL,
      request_id TEXT NOT NULL,
      correlation_id TEXT NOT NULL UNIQUE,
      provider_instance_id TEXT NOT NULL,
      dispatch_epoch INTEGER NOT NULL,
      state TEXT NOT NULL,
      record_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (namespace, request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_ledger_provider_state ON command_ledger(provider_instance_id, state);

    CREATE TABLE IF NOT EXISTS provider_generations (
      provider_instance_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL
    ) STRICT;
  `)
}

/** Default forward migrations for `@conductable/session`. */
export const SESSION_MIGRATIONS: readonly SessionMigrationStep[] = [
  { version: 1, up: applySchemaV1 },
]

/** Durable SQLite-backed `SessionRepository` (ADR-0005). */
export class SqliteSessionRepository implements SessionRepository {
  private readonly db: DatabaseSync
  private closed = false
  /** Path of the last pre-migration backup created on open, if an upgrade occurred. */
  readonly lastMigrationBackupPath: string | undefined

  constructor(options: SqliteSessionRepositoryOptions) {
    const dbPath = options.dbPath
    const journalMode = options.journalMode ?? 'WAL'
    const busyTimeoutMs = options.busyTimeoutMs ?? 5000
    let db: DatabaseSync | undefined
    try {
      if (dbPath !== ':memory:') ensureOwnerOnlyDbFile(dbPath)
      db = new DatabaseSync(dbPath)
      db.exec('PRAGMA foreign_keys = ON')
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`)
      if (dbPath !== ':memory:') db.exec(`PRAGMA journal_mode = ${journalMode}`)
      const mig = runVersionedMigrations(db, dbPath, options.migrations ?? SESSION_MIGRATIONS, options.backupDir)
      this.lastMigrationBackupPath = mig.backupPath
      this.db = db
    } catch (err) {
      db?.close()
      throw mapSqliteError(err, 'open')
    }
  }

  private inTransaction<T>(context: string, fn: () => T): T {
    try {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        const result = fn()
        this.db.exec('COMMIT')
        return result
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK')
        throw err
      }
    } catch (err) {
      throw mapSqliteError(err, context)
    }
  }

  getSession(sessionId: SessionId): SessionObservation | undefined {
    try {
      const row = this.db
        .prepare('SELECT observation_json FROM sessions WHERE session_id = ?')
        .get(sessionId) as { observation_json: string } | undefined
      return row ? (JSON.parse(row.observation_json) as SessionObservation) : undefined
    } catch (err) {
      throw mapSqliteError(err, 'getSession')
    }
  }

  listSessions(): SessionObservation[] {
    try {
      const rows = this.db
        .prepare('SELECT observation_json FROM sessions ORDER BY session_id ASC')
        .all() as Array<{ observation_json: string }>
      return rows.map(r => JSON.parse(r.observation_json) as SessionObservation)
    } catch (err) {
      throw mapSqliteError(err, 'listSessions')
    }
  }

  putSession(observation: SessionObservation): void {
    this.inTransaction('putSession', () => {
      this.db
        .prepare(
          `INSERT INTO sessions (session_id, provider_instance_id, native_id, ownership, native_state, observation_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             provider_instance_id = excluded.provider_instance_id,
             native_id = excluded.native_id,
             ownership = excluded.ownership,
             native_state = excluded.native_state,
             observation_json = excluded.observation_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          observation.ref.id,
          observation.ref.providerInstanceId,
          observation.ref.nativeId,
          observation.ownership,
          observation.nativeState ?? 'created',
          JSON.stringify(observation),
          observation.observedAt,
        )
    })
  }

  deleteSession(sessionId: SessionId): void {
    this.inTransaction('deleteSession', () => {
      this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId)
    })
  }

  getLedger(namespace: IdentityNamespace, requestId: RequestId): LedgerRecord | undefined {
    try {
      const row = this.db
        .prepare(
          `SELECT namespace, correlation_id, provider_instance_id, dispatch_epoch, record_json
           FROM command_ledger WHERE namespace = ? AND request_id = ?`,
        )
        .get(namespace, requestId) as
        | {
            namespace: string
            correlation_id: string
            provider_instance_id: string
            dispatch_epoch: number
            record_json: string
          }
        | undefined
      if (!row) return undefined
      return {
        namespace: row.namespace as IdentityNamespace,
        correlationId: row.correlation_id as RequestId,
        providerInstanceId: row.provider_instance_id as ProviderInstanceId,
        dispatchEpoch: row.dispatch_epoch,
        record: JSON.parse(row.record_json) as LedgerRecord['record'],
      }
    } catch (err) {
      throw mapSqliteError(err, 'getLedger')
    }
  }

  listLedger(): LedgerRecord[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT namespace, correlation_id, provider_instance_id, dispatch_epoch, record_json
           FROM command_ledger ORDER BY namespace ASC, request_id ASC`,
        )
        .all() as Array<{
        namespace: string
        correlation_id: string
        provider_instance_id: string
        dispatch_epoch: number
        record_json: string
      }>
      return rows.map(row => ({
        namespace: row.namespace as IdentityNamespace,
        correlationId: row.correlation_id as RequestId,
        providerInstanceId: row.provider_instance_id as ProviderInstanceId,
        dispatchEpoch: row.dispatch_epoch,
        record: JSON.parse(row.record_json) as LedgerRecord['record'],
      }))
    } catch (err) {
      throw mapSqliteError(err, 'listLedger')
    }
  }

  reserveLedger(
    entry: LedgerRecord,
  ): { readonly inserted: true } | { readonly inserted: false; readonly existing: LedgerRecord } {
    return this.inTransaction('reserveLedger', () => {
      const result = this.db
        .prepare(
          `INSERT OR IGNORE INTO command_ledger (namespace, request_id, correlation_id, provider_instance_id, dispatch_epoch, state, record_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.namespace,
          entry.record.requestId,
          entry.correlationId,
          entry.providerInstanceId,
          entry.dispatchEpoch,
          entry.record.state,
          JSON.stringify(entry.record),
          entry.record.updatedAt,
        )
      if (result.changes === 1) return { inserted: true }
      const existing = this.getLedger(entry.namespace, entry.record.requestId)
      if (!existing) throw new Error('missing existing ledger row after conflict')
      return { inserted: false, existing }
    })
  }

  putLedger(entry: LedgerRecord): void {
    this.inTransaction('putLedger', () => {
      this.db
        .prepare(
          `INSERT INTO command_ledger (namespace, request_id, correlation_id, provider_instance_id, dispatch_epoch, state, record_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(namespace, request_id) DO UPDATE SET
             correlation_id = excluded.correlation_id,
             provider_instance_id = excluded.provider_instance_id,
             dispatch_epoch = excluded.dispatch_epoch,
             state = excluded.state,
             record_json = excluded.record_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          entry.namespace,
          entry.record.requestId,
          entry.correlationId,
          entry.providerInstanceId,
          entry.dispatchEpoch,
          entry.record.state,
          JSON.stringify(entry.record),
          entry.record.updatedAt,
        )
    })
  }

  getProviderGeneration(providerId: ProviderInstanceId): number {
    try {
      const row = this.db
        .prepare('SELECT generation FROM provider_generations WHERE provider_instance_id = ?')
        .get(providerId) as { generation: number } | undefined
      return row?.generation ?? 0
    } catch (err) {
      throw mapSqliteError(err, 'getProviderGeneration')
    }
  }

  setProviderGeneration(providerId: ProviderInstanceId, generation: number): void {
    this.inTransaction('setProviderGeneration', () => {
      this.db
        .prepare(
          `INSERT INTO provider_generations (provider_instance_id, generation)
           VALUES (?, ?)
           ON CONFLICT(provider_instance_id) DO UPDATE SET generation = excluded.generation`,
        )
        .run(providerId, generation)
    })
  }

  /** Creates a consistent, integrity-verified `VACUUM INTO` backup at `backupPath`. */
  backupTo(backupPath: string): string {
    return createConsistentBackup(this.db, backupPath)
  }

  /** Flushes and truncates the WAL journal (`PRAGMA wal_checkpoint(TRUNCATE)`). */
  checkpoint(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch (err) {
      throw mapSqliteError(err, 'checkpoint')
    }
  }

  /** Closes the SQLite handle idempotently without deleting persisted files (ADR-0005). */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
