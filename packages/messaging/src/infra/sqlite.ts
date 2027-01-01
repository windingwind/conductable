/**
 * Profile-scoped SQLite storage and schema migrations for `@conductable/messaging`.
 *
 * Implements ADR-0005: owns an independent `node:sqlite` (`DatabaseSync`) database
 * under `$DSH_HOME/data/profiles/<profileName>/conductable-messaging/messaging.sqlite`,
 * failing closed if host `profileContext` or `dshPath` is unavailable unless an
 * explicit `dbPath` override is supplied.
 */
import { closeSync, constants, mkdirSync, openSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MessagingError } from '../domain/errors.js'
import {
  collectMessagingRowCounts,
  createVerifiedMessagingBackup,
  restoreMessagingBackup,
  runMessagingMigrations,
  type MessagingBackupSummary,
  type MessagingMigrationStep,
} from './migration-backup.js'

export {
  collectMessagingRowCounts,
  createVerifiedMessagingBackup,
  restoreMessagingBackup,
  type MessagingBackupSummary,
  type MessagingMigrationStep,
}

/** Optional migration overrides for opening the messaging database. */
export interface OpenMessagingDbOptions {
  readonly targetVersion?: number
  readonly migrations?: readonly MessagingMigrationStep[]
  readonly onBackupCreated?: (summary: MessagingBackupSummary) => void
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SCHEMA_VERSION = 5

/** Supported SQLite journal modes per ADR-0005. */
export type JournalMode = 'WAL' | 'DELETE' | 'TRUNCATE' | 'PERSIST'

/** Minimal host context surface needed for profile-scoped path resolution. */
export interface ProfilePathContext {
  get(key: string): unknown
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..')
}

/**
 * Resolve the database path for `@conductable/messaging`.
 * Uses `explicitDbPath` when provided; otherwise derives a profile-scoped path from
 * host `profileContext` and `dshPath`, failing closed if either is missing or invalid.
 */
export function resolveMessagingDbPath(ctx?: ProfilePathContext, explicitDbPath?: string): string {
  if (explicitDbPath !== undefined && explicitDbPath.trim().length > 0) return explicitDbPath
  const profileContext = ctx?.get('profileContext') as { name?: unknown; home?: unknown } | undefined
  const dshPath = ctx?.get('dshPath') as ((...segments: string[]) => string) | undefined
  if (!profileContext || typeof profileContext.name !== 'string' || typeof profileContext.home !== 'string') {
    throw new MessagingError('UNAVAILABLE', 'missing host profileContext for profile-scoped messaging DB')
  }
  if (typeof dshPath !== 'function') {
    throw new MessagingError('UNAVAILABLE', 'missing host dshPath for profile-scoped messaging DB')
  }
  if (!SAFE_SEGMENT_RE.test(profileContext.name) || profileContext.name.includes('..')) {
    throw new MessagingError('INVALID', `unsafe profile name: ${profileContext.name}`)
  }
  const dbPath = resolve(dshPath('data', 'profiles', profileContext.name, 'conductable-messaging', 'messaging.sqlite'))
  const expectedRoot = resolve(profileContext.home, 'data', 'profiles', profileContext.name)
  if (!isInsideDir(expectedRoot, dbPath)) {
    throw new MessagingError('INVALID', 'resolved messaging DB path escapes profile root')
  }
  return dbPath
}

function applySchemaCurrent(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      from_binding_epoch INTEGER NOT NULL,
      to_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      task_id TEXT,
      reply_to TEXT,
      correlation_id TEXT NOT NULL,
      causation_id TEXT,
      kind TEXT NOT NULL,
      content_json TEXT NOT NULL,
      delivery_mode TEXT NOT NULL,
      priority INTEGER NOT NULL,
      hop_count INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id),
      recipient_id TEXT NOT NULL,
      endpoint_ref TEXT,
      batch_parent_id TEXT,
      wake_requested INTEGER NOT NULL DEFAULT 0,
      wake_batch_id TEXT,
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at INTEGER,
      claimed_until INTEGER,
      external_receipt_id TEXT,
      last_error_code TEXT,
      suppressed_error_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_deliveries_recipient_state ON deliveries(recipient_id, state);

    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY,
      delivery_id TEXT NOT NULL REFERENCES deliveries(id),
      status TEXT NOT NULL,
      priority INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      claimed_until INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(status, priority DESC, next_attempt_at ASC);

    CREATE TABLE IF NOT EXISTS delivery_endpoints_sent (
      delivery_id TEXT NOT NULL REFERENCES deliveries(id),
      endpoint_key TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      PRIMARY KEY (delivery_id, endpoint_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS wakeup_events (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL,
      woken_at INTEGER NOT NULL,
      batch_id TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_wakeup_participant_time ON wakeup_events(participant_id, woken_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wakeup_batch_id ON wakeup_events(batch_id) WHERE batch_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      caller_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (caller_id, operation, request_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS inbox_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      state TEXT NOT NULL,
      occurred_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_inbox_events_participant_seq ON inbox_events(participant_id, seq ASC);
  `)
}

function createOwnerOnlyFile(dbPath: string): void {
  try {
    const fd = openSync(dbPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600)
    closeSync(fd)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return cols.some(c => c.name === column)
}

function migrateV1ToV2(db: DatabaseSync): void {
  if (!hasColumn(db, 'idempotency_keys', 'payload_hash')) {
    db.exec("ALTER TABLE idempotency_keys ADD COLUMN payload_hash TEXT NOT NULL DEFAULT ''")
  }
  if (!hasColumn(db, 'deliveries', 'batch_parent_id')) {
    db.exec('ALTER TABLE deliveries ADD COLUMN batch_parent_id TEXT')
  }
}

function migrateV2ToV3(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      participant_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      state TEXT NOT NULL,
      occurred_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_inbox_events_participant_seq ON inbox_events(participant_id, seq ASC);
  `)
}

function migrateV3ToV4(db: DatabaseSync): void {
  if (!hasColumn(db, 'deliveries', 'wake_requested')) {
    db.exec('ALTER TABLE deliveries ADD COLUMN wake_requested INTEGER NOT NULL DEFAULT 0')
  }
  if (!hasColumn(db, 'deliveries', 'wake_batch_id')) {
    db.exec('ALTER TABLE deliveries ADD COLUMN wake_batch_id TEXT')
  }
  if (!hasColumn(db, 'wakeup_events', 'batch_id')) {
    db.exec('ALTER TABLE wakeup_events ADD COLUMN batch_id TEXT')
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wakeup_batch_id ON wakeup_events(batch_id) WHERE batch_id IS NOT NULL')
}

function migrateV4ToV5(db: DatabaseSync): void {
  if (!hasColumn(db, 'deliveries', 'suppressed_error_json')) {
    db.exec('ALTER TABLE deliveries ADD COLUMN suppressed_error_json TEXT')
  }
}

const BUILTIN_MESSAGING_MIGRATIONS: readonly MessagingMigrationStep[] = [
  { toVersion: 2, apply: migrateV1ToV2 },
  { toVersion: 3, apply: migrateV2ToV3 },
  { toVersion: 4, apply: migrateV3ToV4 },
  { toVersion: 5, apply: migrateV4ToV5 },
]

/** Open and migrate the messaging SQLite database; takes a verified backup before any schema upgrade and rolls back on failure. */
export function openMessagingDb(
  dbPath: string,
  journalMode: JournalMode = 'WAL',
  options?: OpenMessagingDbOptions,
): DatabaseSync {
  const targetVersion = options?.targetVersion ?? SCHEMA_VERSION
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    createOwnerOnlyFile(dbPath)
  }
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    if (dbPath !== ':memory:') db.exec(`PRAGMA journal_mode = ${journalMode}`)
    const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (row.user_version > targetVersion) {
      throw new MessagingError('UNSUPPORTED', `unsupported messaging schema version ${row.user_version}`)
    }
    let currentVersion = row.user_version
    if (currentVersion === 0) {
      withTransaction(db, () => {
        applySchemaCurrent(db)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
      currentVersion = SCHEMA_VERSION
    }
    if (currentVersion < targetVersion) {
      const steps = [...BUILTIN_MESSAGING_MIGRATIONS, ...(options?.migrations ?? [])]
      const backup = runMessagingMigrations(db, dbPath, currentVersion, targetVersion, steps)
      if (backup) options?.onBackupCreated?.(backup)
    }
    return db
  } catch (err) {
    db.close()
    const mapped = mapSqliteError(err)
    if (mapped) throw mapped
    throw err
  }
}

/** Map raw `node:sqlite` errors to stable `MessagingError` v1 codes (audit m4). */
export function mapSqliteError(err: unknown): MessagingError | undefined {
  if (!err || typeof err !== 'object' || (err as { code?: unknown }).code !== 'ERR_SQLITE_ERROR') return undefined
  const errcode = typeof (err as { errcode?: unknown }).errcode === 'number' ? (err as { errcode: number }).errcode : 0
  if (errcode === 2067 || errcode === 1555) {
    return new MessagingError('CONFLICT', 'duplicate record conflict', { sqliteErrcode: errcode })
  }
  if (errcode === 787) {
    return new MessagingError('NOT_FOUND', 'referenced record not found', { sqliteErrcode: errcode })
  }
  if (errcode === 275 || errcode === 1299 || errcode === 3091) {
    return new MessagingError('INVALID', 'invalid record field constraint', { sqliteErrcode: errcode })
  }
  return new MessagingError('UNAVAILABLE', 'storage operation failed', { sqliteErrcode: errcode })
}

/** Execute a read/write SQLite operation mapping raw `ERR_SQLITE_ERROR` to `MessagingError`. */
export function withSqliteErrorMapping<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    const mapped = mapSqliteError(err)
    if (mapped) throw mapped
    throw err
  }
}

/** Execute `fn` inside one `BEGIN IMMEDIATE ... COMMIT` transaction, rolling back only if acquired and mapping SQLite errors. */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  let began = false
  try {
    db.exec('BEGIN IMMEDIATE')
    began = true
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    if (began && db.isTransaction) db.exec('ROLLBACK')
    const mapped = mapSqliteError(err)
    if (mapped) throw mapped
    throw err
  }
}
