/**
 * Colocated unit tests for `@conductable/organization` pre-migration consistent
 * backup, verified restore (`PRAGMA integrity_check` + row counts), and rollback
 * on injected migration failure (directive §8).
 */
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { OrganizationError } from '../domain/errors.js'
import { OrganizationRepository } from '../domain/repository.js'
import { createVerifiedOrganizationBackup } from './migration-backup.js'
import {
  collectOrganizationRowCounts,
  openOrganizationDb,
  restoreOrganizationBackup,
  type OrganizationBackupSummary,
} from './sqlite.js'

describe('organization SQLite backup before migration, verified restore, and rollback', () => {
  it('takes a 0600 consistent backup, verifies integrity + row counts, migrates forward, and restores cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-org-bak-ok-'))
    const dbPath = join(dir, 'organization.sqlite')
    const restorePath = join(dir, 'restored.sqlite')
    try {
      const seedDb = openOrganizationDb(dbPath)
      let expectedCounts: Record<string, number>
      try {
        const repo = new OrganizationRepository(seedDb, () => 1_000)
        repo.ensureDefaultPersonalOrg()
        seedDb
          .prepare("INSERT INTO participants (id, kind, name, rev, created_at, updated_at) VALUES ('p_1', 'agent', 'A1', 1, 1000, 1000)")
          .run()
        expectedCounts = collectOrganizationRowCounts(seedDb)
      } finally {
        seedDb.close()
      }

      let backupSummary: OrganizationBackupSummary | undefined
      const migrated = openOrganizationDb(dbPath, 'WAL', {
        targetVersion: 3,
        migrations: [
          {
            toVersion: 3,
            apply(db) {
              db.exec('ALTER TABLE participants ADD COLUMN migrated_note TEXT')
            },
          },
        ],
        onBackupCreated(summary) {
          backupSummary = summary
        },
      })
      try {
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(3)
        expect(collectOrganizationRowCounts(migrated)).toEqual(expectedCounts)
      } finally {
        migrated.close()
      }

      expect(backupSummary).toBeDefined()
      if (!backupSummary) throw new Error('expected backupSummary')
      expect(statSync(backupSummary.backupPath).mode & 0o777).toBe(0o600)
      expect(backupSummary.schemaVersion).toBe(2)
      expect(backupSummary.rowCounts).toEqual(expectedCounts)

      // Verified restore to a fresh path preserves integrity_check, version 2, and exact row counts
      const restored = restoreOrganizationBackup(backupSummary.backupPath, restorePath, expectedCounts)
      expect(statSync(restorePath).mode & 0o777).toBe(0o600)
      expect(restored.schemaVersion).toBe(2)
      expect(restored.rowCounts).toEqual(expectedCounts)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rolls back schema + data on injected migration failure while keeping the verified backup intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-org-bak-fail-'))
    const dbPath = join(dir, 'organization.sqlite')
    try {
      const seedDb = openOrganizationDb(dbPath)
      let expectedCounts: Record<string, number>
      try {
        const repo = new OrganizationRepository(seedDb, () => 2_000)
        repo.ensureDefaultPersonalOrg()
        expectedCounts = collectOrganizationRowCounts(seedDb)
      } finally {
        seedDb.close()
      }

      expect(() =>
        openOrganizationDb(dbPath, 'WAL', {
          targetVersion: 3,
          migrations: [
            {
              toVersion: 3,
              apply(db) {
                db.exec("INSERT INTO participants (id, kind, name, rev, created_at, updated_at) VALUES ('p_partial', 'agent', 'Partial', 1, 2000, 2000)")
                throw new Error('injected-migration-failure')
              },
            },
          ],
        }),
      ).toThrowError(OrganizationError)

      // Reopen original DB: still user_version=2, partial row rolled back, original rows intact
      const reopened = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
        expect(collectOrganizationRowCounts(reopened)).toEqual(expectedCounts)
        expect(reopened.prepare("SELECT id FROM participants WHERE id = 'p_partial'").get()).toBeUndefined()
      } finally {
        reopened.close()
      }

      // Backup file exists and is valid
      const backups = readdirSync(dir).filter(f => f.startsWith('organization.sqlite.v2-') && f.endsWith('.bak'))
      expect(backups).toHaveLength(1)

      // Corrupted backup file fails closed on restore
      const corruptPath = join(dir, 'corrupt.bak')
      writeFileSync(corruptPath, 'not a sqlite file')
      expect(() => restoreOrganizationBackup(corruptPath, join(dir, 'never-written.sqlite'))).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves WAL-committed rows on failed restore replacement (Codex Major 1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-org-wal-restore-'))
    const livePath = join(dir, 'live.sqlite')
    const targetPath = join(dir, 'offline-target.sqlite')
    try {
      // Seed an empty v1 DB, checkpoint it, create a valid backup, then commit a WAL-only row
      const db = openOrganizationDb(livePath, 'WAL')
      let backupPath: string
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        backupPath = createVerifiedOrganizationBackup(db, livePath, 2).backupPath
        db.exec('PRAGMA wal_autocheckpoint = 0')
        db.exec("INSERT INTO participants (id, kind, name, rev, created_at, updated_at) VALUES ('p_wal_row', 'agent', 'WAL Row', 1, 3000, 3000)")
        // Copy main file + WAL sidecar to an offline target while the committed row lives only in WAL
        copyFileSync(livePath, targetPath)
        if (existsSync(`${livePath}-wal`)) copyFileSync(`${livePath}-wal`, `${targetPath}-wal`)
      } finally {
        db.close()
      }

      // Inject rename failure during restore -> target must NOT lose the WAL-committed row
      expect(() =>
        restoreOrganizationBackup(backupPath, targetPath, {
          renameFile: () => {
            throw new Error('injected-rename-failure')
          },
        }),
      ).toThrow('injected-rename-failure')

      const verify = new DatabaseSync(targetPath, { readOnly: true })
      try {
        const row = verify.prepare("SELECT id FROM participants WHERE id = 'p_wal_row'").get() as { id: string } | undefined
        expect(row?.id).toBe('p_wal_row')
      } finally {
        verify.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects missing migration steps without advancing user_version and runs subsequent valid migration (Codex Major 2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-org-plan-'))
    const dbPath = join(dir, 'organization.sqlite')
    try {
      // Fresh open with targetVersion: 3 and no migrations rejects and leaves v2
      expect(() => openOrganizationDb(dbPath, 'WAL', { targetVersion: 3 })).toThrowError(OrganizationError)
      const check1 = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((check1.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
      } finally {
        check1.close()
      }

      // Reopen with targetVersion: 3 and no migrations STILL rejects and leaves v2
      expect(() => openOrganizationDb(dbPath, 'WAL', { targetVersion: 3 })).toThrowError(OrganizationError)
      const check2 = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((check2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
      } finally {
        check2.close()
      }

      // Subsequent reopen with actual v3 migration runs apply() and advances to v3
      let applied = false
      const migrated = openOrganizationDb(dbPath, 'WAL', {
        targetVersion: 3,
        migrations: [
          {
            toVersion: 3,
            apply(db) {
              applied = true
              db.exec('CREATE TABLE IF NOT EXISTS org_plan_marker (id TEXT PRIMARY KEY) STRICT')
            },
          },
        ],
      })
      try {
        expect(applied).toBe(true)
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(3)
        expect(
          migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'org_plan_marker'").get(),
        ).toBeTruthy()
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves existing file on stage-path collision and stages 0644 backups directly as 0600 (PR #75 Majors 1-2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-org-stage-'))
    const dbPath = join(dir, 'organization.sqlite')
    const sentinelStage = join(dir, 'existing-sentinel.tmp')
    const restoreTarget = join(dir, 'restored.sqlite')
    try {
      const db = openOrganizationDb(dbPath, 'WAL')
      let backupPath: string
      try {
        backupPath = createVerifiedOrganizationBackup(db, dbPath, 2).backupPath
      } finally {
        db.close()
      }

      // Major 1: EEXIST collision on stagePath must NOT delete the existing sentinel file
      writeFileSync(sentinelStage, 'sentinel-bytes-must-survive')
      expect(() =>
        restoreOrganizationBackup(backupPath, restoreTarget, { stagePath: sentinelStage }),
      ).toThrow(/EEXIST/)
      expect(readFileSync(sentinelStage, 'utf8')).toBe('sentinel-bytes-must-survive')

      // Major 2: even if source backup is 0644, staged file is created directly as 0600 before rename
      chmodSync(backupPath, 0o644)
      let observedStageMode: number | undefined
      restoreOrganizationBackup(backupPath, restoreTarget, {
        onStaged: (staged) => {
          observedStageMode = statSync(staged).mode & 0o777
        },
      })
      expect(observedStageMode).toBe(0o600)
      expect(statSync(restoreTarget).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
