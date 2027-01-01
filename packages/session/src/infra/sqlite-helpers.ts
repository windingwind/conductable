/**
 * ADR-0005 profile-scoped SQLite helpers for `@conductable/session`:
 * fail-closed path resolution, safe `ConductableErrorV1` error mapping (no raw SQLite text across
 * the boundary), consistent `VACUUM INTO` backup + verified `PRAGMA integrity_check` restore,
 * and versioned `PRAGMA user_version` forward migrations with backup-before-migrate.
 */
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  conductableError,
  isConductableErrorV1,
  type ConductableErrorV1,
} from '@conductable/api-v1/common'

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Supported SQLite journal modes per ADR-0005. */
export type SessionJournalMode = 'WAL' | 'DELETE' | 'TRUNCATE' | 'PERSIST'

/** Minimal host context surface needed for profile-scoped path resolution. */
export interface ProfilePathContext {
  /** Reads a host service by Cordis key (`profileContext`, `dshPath`). */
  get(key: string): unknown
}

/** One versioned forward SQLite schema migration step. */
export interface SessionMigrationStep {
  /** Target `PRAGMA user_version` achieved by this step (strictly increasing). */
  readonly version: number
  /** Applies schema DDL/DML inside the active `BEGIN IMMEDIATE` transaction. */
  readonly up: (db: DatabaseSync) => void
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath))
  return rel.length > 0 && !rel.startsWith('..')
}

function validateProfileScope(ctx?: ProfilePathContext): {
  readonly name: string
  readonly home: string
  readonly dshPath: (...segments: string[]) => string
} {
  const profileContext = ctx?.get('profileContext') as { name?: unknown; home?: unknown } | undefined
  const dshPath = ctx?.get('dshPath') as ((...segments: string[]) => string) | undefined
  if (!profileContext || typeof profileContext.name !== 'string' || typeof profileContext.home !== 'string') {
    throw conductableError('UNAVAILABLE', 'Missing host profileContext for profile-scoped session database')
  }
  if (typeof dshPath !== 'function') {
    throw conductableError('UNAVAILABLE', 'Missing host dshPath for profile-scoped session database')
  }
  if (!SAFE_SEGMENT_RE.test(profileContext.name) || profileContext.name.includes('..')) {
    throw conductableError('INVALID', 'Unsafe profile name for session database scope')
  }
  return { name: profileContext.name, home: profileContext.home, dshPath }
}

/**
 * Resolves the database path for `@conductable/session` (ADR-0005).
 * Uses `explicitDbPath` when provided; otherwise derives `$DSH_HOME/data/profiles/<profile>/conductable-session/session.sqlite`
 * and fails closed if `profileContext` or `dshPath` is missing, unsafe, or escapes the profile root.
 */
export function resolveSessionDbPath(ctx?: ProfilePathContext, explicitDbPath?: string): string {
  if (explicitDbPath !== undefined && explicitDbPath.trim().length > 0) return explicitDbPath
  const { name, home, dshPath } = validateProfileScope(ctx)
  const dbPath = resolve(dshPath('data', 'profiles', name, 'conductable-session', 'session.sqlite'))
  const expectedRoot = resolve(home, 'data', 'profiles', name)
  if (!isInsideDir(expectedRoot, dbPath)) {
    throw conductableError('INVALID', 'Resolved session database path escapes profile root')
  }
  return dbPath
}

/**
 * Resolves the backup directory for `@conductable/session` pre-migration backups (ADR-0005).
 */
export function resolveSessionBackupDir(
  ctx?: ProfilePathContext,
  explicitBackupDir?: string,
  dbPath?: string,
): string | undefined {
  if (explicitBackupDir !== undefined && explicitBackupDir.trim().length > 0) return resolve(explicitBackupDir)
  if (dbPath === ':memory:') return undefined
  if (ctx && (ctx.get('profileContext') !== undefined || ctx.get('dshPath') !== undefined)) {
    const { name, home, dshPath } = validateProfileScope(ctx)
    const dir = resolve(dshPath('backup', 'profiles', name, 'conductable-session'))
    const expectedRoot = resolve(home, 'backup', 'profiles', name)
    if (!isInsideDir(expectedRoot, dir)) {
      throw conductableError('INVALID', 'Resolved session backup directory escapes profile root')
    }
    return dir
  }
  return dbPath ? join(dirname(resolve(dbPath)), 'backups') : undefined
}

/**
 * Maps any SQLite or filesystem exception to a safe `ConductableErrorV1` without exposing raw
 * SQLite diagnostics, SQL statements, or filesystem paths across the boundary (directive §8).
 */
export function mapSqliteError(err: unknown, context: string): ConductableErrorV1 {
  if (isConductableErrorV1(err)) return err
  const errcode = typeof err === 'object' && err !== null && 'errcode' in err ? (err as { errcode?: unknown }).errcode : undefined
  if (errcode === 2067 || errcode === 1555) {
    return conductableError('CONFLICT', `Session storage uniqueness conflict during ${context}`)
  }
  return conductableError('UNAVAILABLE', `Session storage error during ${context}`)
}

/** Creates an owner-only (`0o600`) empty file inside an owner-only (`0o700`) directory if absent. */
export function ensureOwnerOnlyDbFile(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  try {
    const fd = openSync(dbPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600)
    closeSync(fd)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
  }
}

const REQUIRED_SESSION_TABLES = ['sessions', 'command_ledger', 'provider_generations'] as const

const REQUIRED_SESSION_PROJECTIONS = [
  'SELECT session_id, provider_instance_id, native_id, ownership, native_state, observation_json, updated_at FROM sessions LIMIT 0',
  'SELECT namespace, request_id, correlation_id, provider_instance_id, dispatch_epoch, state, record_json, updated_at FROM command_ledger LIMIT 0',
  'SELECT provider_instance_id, generation FROM provider_generations LIMIT 0',
] as const

/** Options for `restoreSessionBackup`. */
export interface RestoreSessionBackupOptions {
  /** Maximum supported schema `user_version`; defaults to `1`. */
  readonly maxSupportedVersion?: number
  /** Optional rename implementation (for deterministic fault-injection testing). */
  readonly rename?: typeof renameSync
}

/**
 * Verifies that `sqliteFile` passes `PRAGMA integrity_check` (`'ok'`), has a supported session
 * `PRAGMA user_version` (`1..maxSupportedVersion`), defines all required session tables (not views),
 * and exposes all required columns.
 */
export function verifySqliteIntegrity(sqliteFile: string, maxSupportedVersion = 1): void {
  let checkDb: DatabaseSync | undefined
  try {
    checkDb = new DatabaseSync(sqliteFile, { readOnly: true })
    const row = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined
    if (row?.integrity_check !== 'ok') {
      throw conductableError('UNAVAILABLE', 'Session SQLite integrity check failed')
    }
    const verRow = checkDb.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined
    const version = typeof verRow?.user_version === 'number' ? verRow.user_version : 0
    if (version < 1 || version > maxSupportedVersion) {
      throw conductableError('UNAVAILABLE', 'Session SQLite backup has an unsupported or uninitialized schema version')
    }
    const tableRows = checkDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name?: unknown }>
    const tableNames = new Set(tableRows.map(r => (typeof r.name === 'string' ? r.name : '')))
    for (const reqTable of REQUIRED_SESSION_TABLES) {
      if (!tableNames.has(reqTable)) {
        throw conductableError('UNAVAILABLE', 'Session SQLite backup is missing required schema tables')
      }
    }
    for (const sql of REQUIRED_SESSION_PROJECTIONS) {
      checkDb.prepare(sql).all()
    }
  } catch (err) {
    throw mapSqliteError(err, 'integrity check')
  } finally {
    checkDb?.close()
  }
}

function checkpointOfflineTarget(dbPath: string): void {
  if (!existsSync(dbPath)) return
  let targetDb: DatabaseSync | undefined
  try {
    targetDb = new DatabaseSync(dbPath)
    const row = targetDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: unknown } | undefined
    if (row && row.busy !== 0) {
      throw conductableError('UNAVAILABLE', 'Target session database is busy and cannot be checkpointed for restore')
    }
  } catch (err) {
    throw mapSqliteError(err, 'restore checkpoint')
  } finally {
    targetDb?.close()
  }
}

/**
 * Creates a consistent snapshot backup of `db` via `VACUUM INTO ?`, tightens permissions to `0o600`,
 * and verifies integrity + schema on the resulting backup file.
 */
export function createConsistentBackup(db: DatabaseSync, backupPath: string, maxSupportedVersion = 1): string {
  const target = resolve(backupPath)
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    if (existsSync(target)) unlinkSync(target)
    db.prepare('VACUUM INTO ?').run(target)
    chmodSync(target, 0o600)
    verifySqliteIntegrity(target, maxSupportedVersion)
    return target
  } catch (err) {
    throw mapSqliteError(err, 'backup')
  }
}

/**
 * Restores `dbPath` from a verified `backupPath`.
 * Verifies the staged backup (integrity, schema version, required tables) BEFORE checkpointing the
 * offline target via SQLite (`PRAGMA wal_checkpoint(TRUNCATE)`, checking `busy === 0`). Only removes
 * leftover `-wal`/`-shm` sidecars after the atomic rename succeeds, so a failed rename preserves all
 * committed data in the original database.
 */
export function restoreSessionBackup(
  dbPath: string,
  backupPath: string,
  options?: RestoreSessionBackupOptions,
): void {
  const target = resolve(dbPath)
  const source = resolve(backupPath)
  const maxVersion = options?.maxSupportedVersion ?? 1
  const rename = options?.rename ?? renameSync
  if (!existsSync(source)) {
    throw conductableError('NOT_FOUND', 'Session backup file does not exist')
  }
  verifySqliteIntegrity(source, maxVersion)
  const tmpPath = `${target}.restore.${process.pid}.${Date.now()}`
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    copyFileSync(source, tmpPath)
    chmodSync(tmpPath, 0o600)
    verifySqliteIntegrity(tmpPath, maxVersion)
    // Fold any committed WAL frames into the existing target BEFORE renaming so a failed rename never loses data.
    checkpointOfflineTarget(target)
    rename(tmpPath, target)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${target}${suffix}`
      if (existsSync(sidecar)) unlinkSync(sidecar)
    }
    verifySqliteIntegrity(target, maxVersion)
  } catch (err) {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath) } catch { /* ignore cleanup error */ }
    }
    throw mapSqliteError(err, 'restore')
  }
}

/**
 * Runs all pending versioned `PRAGMA user_version` forward migrations atomically inside ONE
 * `BEGIN IMMEDIATE ... COMMIT` transaction so a failed multi-step upgrade leaves the original
 * version and data intact. When migrating an existing on-disk database (`currentVersion > 0`),
 * always creates a verified `VACUUM INTO` backup before applying migrations (deriving a sibling
 * `backups/` directory when `backupDir` is omitted).
 */
export function runVersionedMigrations(
  db: DatabaseSync,
  dbPath: string,
  migrations: readonly SessionMigrationStep[],
  backupDir?: string,
): { readonly version: number; readonly backupPath?: string } {
  const lastStep = migrations[migrations.length - 1]
  const targetVersion = lastStep ? lastStep.version : 0
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
  const currentVersion = row.user_version
  if (currentVersion > targetVersion) {
    throw conductableError('UNSUPPORTED', 'Unsupported session database schema version')
  }
  if (currentVersion === targetVersion) return { version: currentVersion }

  let backupPath: string | undefined
  if (dbPath !== ':memory:' && currentVersion > 0) {
    const resolvedBackupDir = backupDir ?? join(dirname(resolve(dbPath)), 'backups')
    backupPath = createConsistentBackup(
      db,
      join(resolvedBackupDir, `session-pre-v${targetVersion}-from-v${currentVersion}-${Date.now()}.sqlite`),
      currentVersion,
    )
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    for (const step of migrations) {
      if (step.version <= currentVersion) continue
      step.up(db)
    }
    db.exec(`PRAGMA user_version = ${targetVersion}`)
    db.exec('COMMIT')
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw mapSqliteError(err, `migration to v${targetVersion}`)
  }
  return backupPath ? { version: targetVersion, backupPath } : { version: targetVersion }
}
