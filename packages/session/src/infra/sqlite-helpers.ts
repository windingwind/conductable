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

/** Verifies that `sqliteFile` passes `PRAGMA integrity_check` (`'ok'`), closing the handle in `finally`. */
export function verifySqliteIntegrity(sqliteFile: string): void {
  const checkDb = new DatabaseSync(sqliteFile, { readOnly: true })
  try {
    const row = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined
    if (row?.integrity_check !== 'ok') {
      throw conductableError('UNAVAILABLE', 'Session SQLite integrity check failed')
    }
  } catch (err) {
    throw mapSqliteError(err, 'integrity check')
  } finally {
    checkDb.close()
  }
}

/**
 * Creates a consistent snapshot backup of `db` via `VACUUM INTO ?`, tightens permissions to `0o600`,
 * and verifies integrity on the resulting backup file.
 */
export function createConsistentBackup(db: DatabaseSync, backupPath: string): string {
  const target = resolve(backupPath)
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    if (existsSync(target)) unlinkSync(target)
    db.prepare('VACUUM INTO ?').run(target)
    chmodSync(target, 0o600)
    verifySqliteIntegrity(target)
    return target
  } catch (err) {
    throw mapSqliteError(err, 'backup')
  }
}

/**
 * Restores `dbPath` from a verified `backupPath`, removing stale `-wal`/`-shm` sidecars,
 * replacing `dbPath` atomically with mode `0o600`, and verifying the restored database passes
 * `PRAGMA integrity_check`. Caller must close any open handle on `dbPath` before restoring.
 */
export function restoreSessionBackup(dbPath: string, backupPath: string): void {
  const target = resolve(dbPath)
  const source = resolve(backupPath)
  if (!existsSync(source)) {
    throw conductableError('NOT_FOUND', 'Session backup file does not exist')
  }
  verifySqliteIntegrity(source)
  const tmpPath = `${target}.restore.${process.pid}.${Date.now()}`
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    copyFileSync(source, tmpPath)
    chmodSync(tmpPath, 0o600)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${target}${suffix}`
      if (existsSync(sidecar)) unlinkSync(sidecar)
    }
    renameSync(tmpPath, target)
    verifySqliteIntegrity(target)
  } catch (err) {
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath) } catch { /* ignore cleanup error */ }
    }
    throw mapSqliteError(err, 'restore')
  }
}

/**
 * Runs versioned `PRAGMA user_version` forward migrations inside `BEGIN IMMEDIATE ... COMMIT`.
 * When migrating an existing on-disk database (`currentVersion > 0`), creates a verified
 * `VACUUM INTO` backup in `backupDir` before applying any migration step.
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
  if (dbPath !== ':memory:' && currentVersion > 0 && backupDir) {
    backupPath = createConsistentBackup(
      db,
      join(backupDir, `session-pre-v${targetVersion}-from-v${currentVersion}-${Date.now()}.sqlite`),
    )
  }

  for (const step of migrations) {
    if (step.version <= currentVersion) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      step.up(db)
      db.exec(`PRAGMA user_version = ${step.version}`)
      db.exec('COMMIT')
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw mapSqliteError(err, `migration to v${step.version}`)
    }
  }
  return backupPath ? { version: targetVersion, backupPath } : { version: targetVersion }
}
