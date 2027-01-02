/**
 * Profile-scoped SQLite storage and schema migrations for `@conductable/organization`.
 *
 * Implements ADR-0005: owns an independent `node:sqlite` (`DatabaseSync`) database
 * under `$DSH_HOME/data/profiles/<profileName>/conductable-organization/organization.sqlite`,
 * failing closed if host `profileContext` or `dshPath` is unavailable unless an explicit
 * `dbPath` override is supplied.
 */
import { closeSync, constants, mkdirSync, openSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { OrganizationError } from '../domain/errors.js'
import {
  collectOrganizationRowCounts,
  createVerifiedOrganizationBackup,
  restoreOrganizationBackup,
  runOrganizationMigrations,
  type OrganizationBackupSummary,
  type OrganizationMigrationStep,
} from './migration-backup.js'

export {
  collectOrganizationRowCounts,
  createVerifiedOrganizationBackup,
  restoreOrganizationBackup,
  type OrganizationBackupSummary,
  type OrganizationMigrationStep,
}

/** Optional migration overrides for opening the organization database. */
export interface OpenOrganizationDbOptions {
  readonly targetVersion?: number
  readonly migrations?: readonly OrganizationMigrationStep[]
  readonly onBackupCreated?: (summary: OrganizationBackupSummary) => void
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SCHEMA_VERSION = 4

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
 * Resolve the database path for `@conductable/organization`.
 * Uses `explicitDbPath` when provided; otherwise derives a profile-scoped path from
 * host `profileContext` and `dshPath`, failing closed if either is missing or invalid.
 */
export function resolveOrganizationDbPath(ctx?: ProfilePathContext, explicitDbPath?: string): string {
  if (explicitDbPath !== undefined && explicitDbPath.trim().length > 0) return explicitDbPath
  const profileContext = ctx?.get('profileContext') as { name?: unknown; home?: unknown } | undefined
  const dshPath = ctx?.get('dshPath') as ((...segments: string[]) => string) | undefined
  if (!profileContext || typeof profileContext.name !== 'string' || typeof profileContext.home !== 'string') {
    throw new OrganizationError('UNAVAILABLE', 'missing host profileContext for profile-scoped organization DB')
  }
  if (typeof dshPath !== 'function') {
    throw new OrganizationError('UNAVAILABLE', 'missing host dshPath for profile-scoped organization DB')
  }
  if (!SAFE_SEGMENT_RE.test(profileContext.name) || profileContext.name.includes('..')) {
    throw new OrganizationError('INVALID', `unsafe profile name: ${profileContext.name}`)
  }
  const dbPath = resolve(dshPath('data', 'profiles', profileContext.name, 'conductable-organization', 'organization.sqlite'))
  const expectedRoot = resolve(profileContext.home, 'data', 'profiles', profileContext.name)
  if (!isInsideDir(expectedRoot, dbPath)) {
    throw new OrganizationError('INVALID', 'resolved organization DB path escapes profile root')
  }
  return dbPath
}

function applySchemaV1(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS org_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      rev INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO org_meta (id, rev) VALUES (1, 0);

    CREATE TABLE IF NOT EXISTS participants (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      rev INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS scopes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_unit_id TEXT REFERENCES scopes(id),
      workspace_ref TEXT,
      rev INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS bindings (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id),
      endpoint_ref TEXT NOT NULL,
      is_primary INTEGER NOT NULL,
      epoch INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      UNIQUE(participant_id, endpoint_ref, epoch)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS relations (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL REFERENCES participants(id),
      kind TEXT NOT NULL,
      to_id TEXT NOT NULL,
      scope_id TEXT NOT NULL REFERENCES scopes(id),
      rev INTEGER NOT NULL,
      metadata_json TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_relations_scope_kind ON relations(scope_id, kind);

    CREATE TABLE IF NOT EXISTS grants (
      id TEXT PRIMARY KEY,
      principal_id TEXT NOT NULL REFERENCES participants(id),
      capability TEXT NOT NULL,
      scope_id TEXT NOT NULL REFERENCES scopes(id),
      resource_ref TEXT,
      effect TEXT NOT NULL,
      expires_at INTEGER,
      granted_by TEXT NOT NULL,
      rev INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_grants_principal_scope ON grants(principal_id, scope_id);

    CREATE TABLE IF NOT EXISTS audit_records (
      id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      caller_id TEXT NOT NULL,
      caller_epoch INTEGER NOT NULL,
      action TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      resource_ref TEXT,
      decision TEXT NOT NULL,
      reason TEXT NOT NULL,
      matched_rule_id TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY,
      event_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      caller_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (caller_id, operation, request_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS applied_templates (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL,
      template_revision INTEGER NOT NULL,
      plan_digest TEXT NOT NULL,
      applied_at INTEGER NOT NULL,
      applied_by TEXT NOT NULL,
      organization_revision INTEGER NOT NULL,
      managed_entities_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_applied_templates_tid ON applied_templates(template_id, applied_at);

    CREATE TABLE IF NOT EXISTS pairing_codes (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id),
      channel TEXT NOT NULL,
      code_hash TEXT NOT NULL UNIQUE,
      is_primary INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      redeemed_at INTEGER,
      redeemed_endpoint_ref TEXT,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_pairing_codes_participant ON pairing_codes(participant_id, channel);

    CREATE TABLE IF NOT EXISTS pairing_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_ref TEXT NOT NULL,
      attempted_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_pairing_attempts_endpoint_time ON pairing_attempts(endpoint_ref, attempted_at);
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

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return cols.some(c => c.name === column)
}

function migrateV1ToV2(db: DatabaseSync): void {
  if (!hasColumn(db, 'idempotency_keys', 'payload_hash')) {
    db.exec("ALTER TABLE idempotency_keys ADD COLUMN payload_hash TEXT NOT NULL DEFAULT ''")
  }
}

function migrateV2ToV3(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS applied_templates (
      id TEXT PRIMARY KEY,
      template_id TEXT NOT NULL,
      template_revision INTEGER NOT NULL,
      plan_digest TEXT NOT NULL,
      applied_at INTEGER NOT NULL,
      applied_by TEXT NOT NULL,
      organization_revision INTEGER NOT NULL,
      managed_entities_json TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_applied_templates_tid ON applied_templates(template_id, applied_at);

    CREATE TABLE IF NOT EXISTS pairing_codes (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id),
      channel TEXT NOT NULL,
      code_hash TEXT NOT NULL UNIQUE,
      is_primary INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      redeemed_at INTEGER,
      redeemed_endpoint_ref TEXT,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_pairing_codes_participant ON pairing_codes(participant_id, channel);

    CREATE TABLE IF NOT EXISTS pairing_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_ref TEXT NOT NULL,
      attempted_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_pairing_attempts_endpoint_time ON pairing_attempts(endpoint_ref, attempted_at);
  `)
}

function migrateV3ToV4(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pairing_codes (
      id TEXT PRIMARY KEY,
      participant_id TEXT NOT NULL REFERENCES participants(id),
      channel TEXT NOT NULL,
      code_hash TEXT NOT NULL UNIQUE,
      is_primary INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      redeemed_at INTEGER,
      redeemed_endpoint_ref TEXT,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_pairing_codes_participant ON pairing_codes(participant_id, channel);

    CREATE TABLE IF NOT EXISTS pairing_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint_ref TEXT NOT NULL,
      attempted_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_pairing_attempts_endpoint_time ON pairing_attempts(endpoint_ref, attempted_at);
  `)
}

const BUILTIN_ORGANIZATION_MIGRATIONS: readonly OrganizationMigrationStep[] = [
  { toVersion: 2, apply: migrateV1ToV2 },
  { toVersion: 3, apply: migrateV2ToV3 },
  { toVersion: 4, apply: migrateV3ToV4 },
]

/** Open and migrate the organization SQLite database; takes a verified backup before any schema upgrade and rolls back on failure. */
export function openOrganizationDb(
  dbPath: string,
  journalMode: JournalMode = 'WAL',
  options?: OpenOrganizationDbOptions,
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
      throw new OrganizationError('UNSUPPORTED', `unsupported organization schema version ${row.user_version}`)
    }
    let currentVersion = row.user_version
    if (currentVersion === 0) {
      withTransaction(db, () => {
        applySchemaV1(db)
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
      currentVersion = SCHEMA_VERSION
    }
    if (currentVersion < targetVersion) {
      const steps = [...BUILTIN_ORGANIZATION_MIGRATIONS, ...(options?.migrations ?? [])]
      const backup = runOrganizationMigrations(db, dbPath, currentVersion, targetVersion, steps)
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

/** Map raw `node:sqlite` errors to stable `OrganizationError` v1 codes (audit m4). */
export function mapSqliteError(err: unknown): OrganizationError | undefined {
  if (!err || typeof err !== 'object' || (err as { code?: unknown }).code !== 'ERR_SQLITE_ERROR') return undefined
  const errcode = typeof (err as { errcode?: unknown }).errcode === 'number' ? (err as { errcode: number }).errcode : 0
  if (errcode === 2067 || errcode === 1555) {
    return new OrganizationError('CONFLICT', 'duplicate record conflict', { sqliteErrcode: errcode })
  }
  if (errcode === 787) {
    return new OrganizationError('NOT_FOUND', 'referenced entity not found', { sqliteErrcode: errcode })
  }
  if (errcode === 275 || errcode === 1299 || errcode === 3091) {
    return new OrganizationError('INVALID', 'invalid entity field constraint', { sqliteErrcode: errcode })
  }
  return new OrganizationError('UNAVAILABLE', 'storage operation failed', { sqliteErrcode: errcode })
}

/** Execute a read/write SQLite operation mapping raw `ERR_SQLITE_ERROR` to `OrganizationError`. */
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
