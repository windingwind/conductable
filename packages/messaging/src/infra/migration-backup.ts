/**
 * Pre-migration consistent backup, verified restore, and transactional rollback
 * for `@conductable/messaging` (directive §8).
 *
 * Takes a consistent `VACUUM INTO` backup before any schema upgrade, verifies
 * restore readiness (`PRAGMA integrity_check` + `user_version` + per-table row
 * counts), and rolls back atomically if any migration step fails.
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, renameSync, unlinkSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { MessagingError } from '../domain/errors.js'

/** Single forward schema migration step applied inside one atomic transaction. */
export interface MessagingMigrationStep {
  readonly toVersion: number
  apply(db: DatabaseSync): void
}

/** Verified backup metadata produced before migration or after restore. */
export interface MessagingBackupSummary {
  readonly backupPath: string
  readonly schemaVersion: number
  readonly rowCounts: Readonly<Record<string, number>>
}

const SAFE_TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Return exact row counts for every user table in `db`, ordered by table name. */
export function collectMessagingRowCounts(db: DatabaseSync): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
    .all() as Array<{ name: string }>
  const counts: Record<string, number> = {}
  for (const { name } of tables) {
    if (!SAFE_TABLE_RE.test(name)) continue
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM "${name}"`).get() as { cnt: number }
    counts[name] = row.cnt
  }
  return counts
}

function assertCountsMatch(
  expected: Readonly<Record<string, number>>,
  actual: Readonly<Record<string, number>>,
  context: string,
): void {
  const expectedKeys = Object.keys(expected).toSorted()
  const actualKeys = Object.keys(actual).toSorted()
  if (expectedKeys.length !== actualKeys.length || expectedKeys.some((k, i) => k !== actualKeys[i])) {
    throw new MessagingError('UNAVAILABLE', `${context}: table list mismatch`)
  }
  for (const key of expectedKeys) {
    if (expected[key] !== actual[key]) {
      throw new MessagingError('UNAVAILABLE', `${context}: row count mismatch for table ${key}`)
    }
  }
}

function verifySqliteFile(
  filePath: string,
  expectedVersion?: number,
  expectedCounts?: Readonly<Record<string, number>>,
): { schemaVersion: number; rowCounts: Record<string, number> } {
  const verifyDb = new DatabaseSync(filePath, { readOnly: true })
  try {
    const checks = verifyDb.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check?: string }>
    if (checks.length !== 1 || checks[0]?.integrity_check !== 'ok') {
      throw new MessagingError('UNAVAILABLE', `backup integrity_check failed for ${filePath}`)
    }
    const ver = (verifyDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (expectedVersion !== undefined && ver !== expectedVersion) {
      throw new MessagingError('UNAVAILABLE', `backup schema version mismatch: expected ${expectedVersion}, got ${ver}`)
    }
    const rowCounts = collectMessagingRowCounts(verifyDb)
    if (expectedCounts !== undefined) {
      assertCountsMatch(expectedCounts, rowCounts, 'backup verification')
    }
    return { schemaVersion: ver, rowCounts }
  } finally {
    verifyDb.close()
  }
}

/**
 * Create a consistent `VACUUM INTO` backup of `db` before migration, enforce `0o600`
 * permissions, and verify that the backup opens cleanly with `PRAGMA integrity_check`
 * and identical per-table row counts.
 */
export function createVerifiedMessagingBackup(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
): MessagingBackupSummary {
  const expectedCounts = collectMessagingRowCounts(db)
  const backupPath = `${dbPath}.v${fromVersion}-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
  const escaped = backupPath.replace(/'/g, "''")
  db.exec(`VACUUM INTO '${escaped}'`)
  chmodSync(backupPath, 0o600)
  const verified = verifySqliteFile(backupPath, fromVersion, expectedCounts)
  return { backupPath, schemaVersion: verified.schemaVersion, rowCounts: verified.rowCounts }
}

/**
 * Verify `backupPath`, atomically restore it to `targetDbPath` (clearing stale WAL/SHM
 * sidecars and enforcing `0o600`), and verify the restored database's integrity and row counts.
 */
export function restoreMessagingBackup(
  backupPath: string,
  targetDbPath: string,
  expectedCounts?: Readonly<Record<string, number>>,
): MessagingBackupSummary {
  const source = verifySqliteFile(backupPath, undefined, expectedCounts)
  const tmpPath = `${targetDbPath}.restore-${randomUUID().slice(0, 8)}.tmp`
  copyFileSync(backupPath, tmpPath)
  chmodSync(tmpPath, 0o600)
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${targetDbPath}${suffix}`
    if (existsSync(sidecar)) unlinkSync(sidecar)
  }
  renameSync(tmpPath, targetDbPath)
  const restored = verifySqliteFile(targetDbPath, source.schemaVersion, source.rowCounts)
  return { backupPath: targetDbPath, schemaVersion: restored.schemaVersion, rowCounts: restored.rowCounts }
}

/**
 * Execute forward migration steps from `fromVersion` to `targetVersion` inside one
 * `BEGIN IMMEDIATE ... COMMIT` transaction, taking and verifying a backup first for
 * file-backed databases and rolling back cleanly on any failure.
 */
export function runMessagingMigrations(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
  targetVersion: number,
  steps: readonly MessagingMigrationStep[],
): MessagingBackupSummary | undefined {
  let backup: MessagingBackupSummary | undefined
  if (dbPath !== ':memory:') {
    backup = createVerifiedMessagingBackup(db, dbPath, fromVersion)
  }
  const ordered = steps
    .filter(s => s.toVersion > fromVersion && s.toVersion <= targetVersion)
    .toSorted((a, b) => a.toVersion - b.toVersion)

  let began = false
  try {
    db.exec('BEGIN IMMEDIATE')
    began = true
    for (const step of ordered) {
      step.apply(db)
    }
    db.exec(`PRAGMA user_version = ${targetVersion}`)
    db.exec('COMMIT')
    return backup
  } catch (err) {
    if (began && db.isTransaction) db.exec('ROLLBACK')
    if (err instanceof MessagingError) throw err
    throw new MessagingError('UNAVAILABLE', 'messaging schema migration failed and was rolled back')
  }
}
