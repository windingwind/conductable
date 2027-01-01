/**
 * Colocated unit tests for `@conductable/organization` pre-migration consistent
 * backup, verified restore (`PRAGMA integrity_check` + row counts), and rollback
 * on injected migration failure (directive §8).
 */
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { OrganizationError } from '../domain/errors.js'
import { OrganizationRepository } from '../domain/repository.js'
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
        targetVersion: 2,
        migrations: [
          {
            toVersion: 2,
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
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
        expect(collectOrganizationRowCounts(migrated)).toEqual(expectedCounts)
      } finally {
        migrated.close()
      }

      expect(backupSummary).toBeDefined()
      if (!backupSummary) throw new Error('expected backupSummary')
      expect(statSync(backupSummary.backupPath).mode & 0o777).toBe(0o600)
      expect(backupSummary.schemaVersion).toBe(1)
      expect(backupSummary.rowCounts).toEqual(expectedCounts)

      // Verified restore to a fresh path preserves integrity_check, version 1, and exact row counts
      const restored = restoreOrganizationBackup(backupSummary.backupPath, restorePath, expectedCounts)
      expect(statSync(restorePath).mode & 0o777).toBe(0o600)
      expect(restored.schemaVersion).toBe(1)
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
          targetVersion: 2,
          migrations: [
            {
              toVersion: 2,
              apply(db) {
                db.exec("INSERT INTO participants (id, kind, name, rev, created_at, updated_at) VALUES ('p_partial', 'agent', 'Partial', 1, 2000, 2000)")
                throw new Error('injected-migration-failure')
              },
            },
          ],
        }),
      ).toThrowError(OrganizationError)

      // Reopen original DB: still user_version=1, partial row rolled back, original rows intact
      const reopened = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
        expect(collectOrganizationRowCounts(reopened)).toEqual(expectedCounts)
        expect(reopened.prepare("SELECT id FROM participants WHERE id = 'p_partial'").get()).toBeUndefined()
      } finally {
        reopened.close()
      }

      // Backup file exists and is valid
      const backups = readdirSync(dir).filter(f => f.startsWith('organization.sqlite.v1-') && f.endsWith('.bak'))
      expect(backups).toHaveLength(1)

      // Corrupted backup file fails closed on restore
      const corruptPath = join(dir, 'corrupt.bak')
      writeFileSync(corruptPath, 'not a sqlite file')
      expect(() => restoreOrganizationBackup(corruptPath, join(dir, 'never-written.sqlite'))).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
