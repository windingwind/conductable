/**
 * Pre-migration consistent backup, verified restore, and transactional rollback
 * for `@conductable/organization` (directive §8).
 *
 * Takes a consistent `VACUUM INTO` backup before any schema upgrade, verifies
 * restore readiness (`PRAGMA integrity_check` + `user_version` + per-table row
 * counts), checkpoints offline targets before replacement so failed restores
 * never discard committed WAL rows, validates the contiguous migration plan
 * before advancing `user_version`, and rolls back atomically on failure.
 */
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, openSync, readSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { OrganizationError } from '../domain/errors.js'

/** Single forward schema migration step applied inside one atomic transaction. */
export interface OrganizationMigrationStep {
  readonly toVersion: number
  apply(db: DatabaseSync): void
}

/** Verified backup metadata produced before migration or after restore. */
export interface OrganizationBackupSummary {
  readonly backupPath: string
  readonly schemaVersion: number
  readonly rowCounts: Readonly<Record<string, number>>
}

/** Optional hooks for `restoreOrganizationBackup` (e.g. injected replacement faults in tests). */
export interface RestoreOrganizationBackupOptions {
  readonly expectedCounts?: Readonly<Record<string, number>>
  readonly renameFile?: (from: string, to: string) => void
  readonly stagePath?: string
  readonly onStaged?: (stagedPath: string) => void
}

const SAFE_TABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Return exact row counts for every user table in `db`, ordered by table name. */
export function collectOrganizationRowCounts(db: DatabaseSync): Record<string, number> {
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
    throw new OrganizationError('UNAVAILABLE', `${context}: table list mismatch`)
  }
  for (const key of expectedKeys) {
    if (expected[key] !== actual[key]) {
      throw new OrganizationError('UNAVAILABLE', `${context}: row count mismatch for table ${key}`)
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
      throw new OrganizationError('UNAVAILABLE', `backup integrity_check failed for ${filePath}`)
    }
    const ver = (verifyDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (expectedVersion !== undefined && ver !== expectedVersion) {
      throw new OrganizationError('UNAVAILABLE', `backup schema version mismatch: expected ${expectedVersion}, got ${ver}`)
    }
    const rowCounts = collectOrganizationRowCounts(verifyDb)
    if (expectedCounts !== undefined) {
      assertCountsMatch(expectedCounts, rowCounts, 'backup verification')
    }
    return { schemaVersion: ver, rowCounts }
  } finally {
    verifyDb.close()
  }
}

function checkpointOfflineTarget(targetDbPath: string): void {
  if (!existsSync(targetDbPath)) return
  const targetDb = new DatabaseSync(targetDbPath)
  try {
    targetDb.exec('PRAGMA busy_timeout = 5000')
    const cp = targetDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined
    if (cp && cp.busy !== 0) {
      throw new OrganizationError('UNAVAILABLE', `cannot safely checkpoint target database before restore: ${targetDbPath}`)
    }
  } finally {
    targetDb.close()
  }
}

function validateMigrationPlan(
  fromVersion: number,
  targetVersion: number,
  steps: readonly OrganizationMigrationStep[],
): readonly OrganizationMigrationStep[] {
  const ordered = steps
    .filter(s => s.toVersion > fromVersion && s.toVersion <= targetVersion)
    .toSorted((a, b) => a.toVersion - b.toVersion)
  let expected = fromVersion + 1
  for (const step of ordered) {
    if (step.toVersion !== expected) {
      throw new OrganizationError(
        'INVALID',
        `invalid organization migration plan from v${fromVersion} to v${targetVersion}: expected step v${expected}, got v${step.toVersion}`,
      )
    }
    expected += 1
  }
  if (expected - 1 !== targetVersion) {
    throw new OrganizationError(
      'INVALID',
      `incomplete organization migration plan from v${fromVersion} to v${targetVersion}: missing step v${expected}`,
    )
  }
  return ordered
}

function createPrivateEmptyFile(filePath: string): void {
  const fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600)
  closeSync(fd)
}

function copyBytesToFd(srcPath: string, dstFd: number): void {
  let srcFd: number | undefined
  try {
    srcFd = openSync(srcPath, constants.O_RDONLY)
    const buf = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      const n = readSync(srcFd, buf, 0, buf.length, null)
      if (n === 0) break
      let written = 0
      while (written < n) {
        written += writeSync(dstFd, buf, written, n - written)
      }
    }
  } finally {
    if (srcFd !== undefined) closeSync(srcFd)
    closeSync(dstFd)
  }
}

/**
 * Create a consistent `VACUUM INTO` backup of `db` before migration into a pre-created
 * `0o600` file (closing any umask window before `chmod`), and verify that the backup
 * opens cleanly with `PRAGMA integrity_check` and identical per-table row counts.
 */
export function createVerifiedOrganizationBackup(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
): OrganizationBackupSummary {
  const expectedCounts = collectOrganizationRowCounts(db)
  const backupPath = `${dbPath}.v${fromVersion}-${Date.now()}-${randomUUID().slice(0, 8)}.bak`
  const escaped = backupPath.replace(/'/g, "''")
  createPrivateEmptyFile(backupPath)
  try {
    db.exec(`VACUUM INTO '${escaped}'`)
    chmodSync(backupPath, 0o600)
    const verified = verifySqliteFile(backupPath, fromVersion, expectedCounts)
    return { backupPath, schemaVersion: verified.schemaVersion, rowCounts: verified.rowCounts }
  } catch (err) {
    if (existsSync(backupPath)) {
      try {
        unlinkSync(backupPath)
      } catch {
        // Ignore cleanup failure when propagating original backup error.
      }
    }
    throw err
  }
}

/**
 * Verify `backupPath`, stage and verify a `0o600` copy, checkpoint any existing offline
 * target through SQLite before replacement so a failed rename never loses committed WAL
 * rows, atomically replace `targetDbPath`, clean up sidecars, and verify the restored file.
 */
export function restoreOrganizationBackup(
  backupPath: string,
  targetDbPath: string,
  expectedCountsOrOptions?: Readonly<Record<string, number>> | RestoreOrganizationBackupOptions,
): OrganizationBackupSummary {
  const isOptions =
    expectedCountsOrOptions !== undefined &&
    ('expectedCounts' in expectedCountsOrOptions
      || 'renameFile' in expectedCountsOrOptions
      || 'stagePath' in expectedCountsOrOptions
      || 'onStaged' in expectedCountsOrOptions)
  const opts = isOptions ? (expectedCountsOrOptions as RestoreOrganizationBackupOptions) : undefined
  const expectedCounts = isOptions
    ? opts?.expectedCounts
    : (expectedCountsOrOptions as Readonly<Record<string, number>> | undefined)
  const renameFile = opts?.renameFile ?? renameSync

  const source = verifySqliteFile(backupPath, undefined, expectedCounts)
  const tmpPath = opts?.stagePath ?? `${targetDbPath}.restore-${randomUUID().slice(0, 8)}.tmp`
  // Create exclusively BEFORE entering cleanup try so EEXIST never deletes an existing file.
  const dstFd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
  try {
    copyBytesToFd(backupPath, dstFd)
    opts?.onStaged?.(tmpPath)
    verifySqliteFile(tmpPath, source.schemaVersion, source.rowCounts)
    checkpointOfflineTarget(targetDbPath)
    renameFile(tmpPath, targetDbPath)
  } catch (err) {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // Ignore cleanup failure when propagating original restore error.
      }
    }
    throw err
  }
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${targetDbPath}${suffix}`
    if (existsSync(sidecar)) unlinkSync(sidecar)
  }
  const restored = verifySqliteFile(targetDbPath, source.schemaVersion, source.rowCounts)
  return { backupPath: targetDbPath, schemaVersion: restored.schemaVersion, rowCounts: restored.rowCounts }
}

/**
 * Validate the contiguous migration plan from `fromVersion` to `targetVersion`, take and
 * verify a backup for file-backed databases, and execute all steps inside one
 * `BEGIN IMMEDIATE ... COMMIT` transaction, rolling back cleanly on any failure.
 */
export function runOrganizationMigrations(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
  targetVersion: number,
  steps: readonly OrganizationMigrationStep[],
): OrganizationBackupSummary | undefined {
  const ordered = validateMigrationPlan(fromVersion, targetVersion, steps)
  let backup: OrganizationBackupSummary | undefined
  if (dbPath !== ':memory:') {
    backup = createVerifiedOrganizationBackup(db, dbPath, fromVersion)
  }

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
    if (err instanceof OrganizationError) throw err
    throw new OrganizationError('UNAVAILABLE', 'organization schema migration failed and was rolled back')
  }
}
