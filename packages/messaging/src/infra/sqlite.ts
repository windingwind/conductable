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
const SCHEMA_VERSION = 1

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

function applySchemaV1(db: DatabaseSync): void {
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
      state TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at INTEGER,
      claimed_until INTEGER,
      external_receipt_id TEXT,
      last_error_code TEXT,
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
      woken_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_wakeup_participant_time ON wakeup_events(participant_id, woken_at DESC);

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      caller_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      request_id TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (caller_id, operation, request_id)
    ) STRICT;
  `)
}

function createOwnerOnlyFile(dbPath: string): void {
  try {
    const fd = openSync(dbPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600)
    closeSync(fd)
  } catch (err) {
    // Existing DB file preserves its contents and permissions.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
}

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
    if (row.user_version === 0) {
      db.exec('BEGIN IMMEDIATE')
      try {
        applySchemaV1(db)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
        db.exec('COMMIT')
      } catch (err) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw err
      }
      if (targetVersion > SCHEMA_VERSION && options?.migrations) {
        const backup = runMessagingMigrations(db, dbPath, SCHEMA_VERSION, targetVersion, options.migrations)
        if (backup) options.onBackupCreated?.(backup)
      }
    } else if (row.user_version < targetVersion) {
      const backup = runMessagingMigrations(db, dbPath, row.user_version, targetVersion, options?.migrations ?? [])
      if (backup) options?.onBackupCreated?.(backup)
    }
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

/** Execute `fn` inside one `BEGIN IMMEDIATE ... COMMIT` transaction, rolling back on throw. */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}
