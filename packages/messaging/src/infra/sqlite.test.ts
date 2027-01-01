/**
 * Colocated unit tests for `@conductable/messaging` pre-migration consistent
 * backup, verified restore (`PRAGMA integrity_check` + row counts), and rollback
 * on injected migration failure (directive §8).
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { asRequestId, type IdentityNamespace } from '@conductable/api-v1/common'
import { describe, expect, it } from 'vitest'
import { MessagingError } from '../domain/errors.js'
import { MessagingRepository } from '../domain/repository.js'
import { createVerifiedMessagingBackup } from './migration-backup.js'
import {
  collectMessagingRowCounts,
  openMessagingDb,
  restoreMessagingBackup,
  type MessagingBackupSummary,
} from './sqlite.js'

describe('messaging SQLite backup before migration, verified restore, and rollback', () => {
  it('takes a 0600 consistent backup, verifies integrity + row counts, migrates forward, and restores cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-bak-ok-'))
    const dbPath = join(dir, 'messaging.sqlite')
    const restorePath = join(dir, 'restored.sqlite')
    try {
      const seedDb = openMessagingDb(dbPath)
      let expectedCounts: Record<string, number>
      try {
        const repo = new MessagingRepository(seedDb, () => 1_000)
        repo.send('owner:local' as IdentityNamespace, 'owner', 1, undefined, {
          requestId: asRequestId('bak-seed-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'seed message' }],
          delivery: 'inbox',
        })
        expectedCounts = collectMessagingRowCounts(seedDb)
        expect(expectedCounts['messages']).toBe(1)
        expect(expectedCounts['deliveries']).toBe(1)
      } finally {
        seedDb.close()
      }

      let backupSummary: MessagingBackupSummary | undefined
      const migrated = openMessagingDb(dbPath, 'WAL', {
        targetVersion: 5,
        migrations: [
          {
            toVersion: 5,
            apply(db) {
              db.exec('ALTER TABLE deliveries ADD COLUMN migrated_tag TEXT')
            },
          },
        ],
        onBackupCreated(summary) {
          backupSummary = summary
        },
      })
      try {
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(5)
        expect(collectMessagingRowCounts(migrated)).toEqual(expectedCounts)
      } finally {
        migrated.close()
      }

      expect(backupSummary).toBeDefined()
      if (!backupSummary) throw new Error('expected backupSummary')
      expect(statSync(backupSummary.backupPath).mode & 0o777).toBe(0o600)
      expect(backupSummary.schemaVersion).toBe(4)
      expect(backupSummary.rowCounts).toEqual(expectedCounts)

      // Verified restore to a fresh path preserves integrity_check, version 4, and exact row counts
      const restored = restoreMessagingBackup(backupSummary.backupPath, restorePath, expectedCounts)
      expect(statSync(restorePath).mode & 0o777).toBe(0o600)
      expect(restored.schemaVersion).toBe(4)
      expect(restored.rowCounts).toEqual(expectedCounts)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rolls back schema + data on injected migration failure while keeping the verified backup intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-bak-fail-'))
    const dbPath = join(dir, 'messaging.sqlite')
    try {
      const seedDb = openMessagingDb(dbPath)
      let expectedCounts: Record<string, number>
      try {
        const repo = new MessagingRepository(seedDb, () => 2_000)
        repo.send('owner:local' as IdentityNamespace, 'owner', 1, undefined, {
          requestId: asRequestId('bak-fail-seed-1'),
          to: 'owner',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'must survive failed migration' }],
          delivery: 'inbox',
        })
        expectedCounts = collectMessagingRowCounts(seedDb)
      } finally {
        seedDb.close()
      }

      expect(() =>
        openMessagingDb(dbPath, 'WAL', {
          targetVersion: 5,
          migrations: [
            {
              toVersion: 5,
              apply(db) {
                db.exec("INSERT INTO wakeup_events (id, participant_id, woken_at) VALUES ('wk_partial', 'owner', 2000)")
                throw new Error('injected-migration-failure')
              },
            },
          ],
        }),
      ).toThrowError(MessagingError)

      // Reopen original DB: still user_version=4, partial row rolled back, original rows intact
      const reopened = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4)
        expect(collectMessagingRowCounts(reopened)).toEqual(expectedCounts)
        expect(reopened.prepare("SELECT id FROM wakeup_events WHERE id = 'wk_partial'").get()).toBeUndefined()
      } finally {
        reopened.close()
      }

      // Backup file exists and is valid
      const backups = readdirSync(dir).filter(f => f.startsWith('messaging.sqlite.v4-') && f.endsWith('.bak'))
      expect(backups).toHaveLength(1)

      // Corrupted backup file fails closed on restore
      const corruptPath = join(dir, 'corrupt.bak')
      writeFileSync(corruptPath, 'not a sqlite file')
      expect(() => restoreMessagingBackup(corruptPath, join(dir, 'never-written.sqlite'))).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves WAL-committed rows on failed restore replacement (Codex Major 1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-wal-restore-'))
    const livePath = join(dir, 'live.sqlite')
    const targetPath = join(dir, 'offline-target.sqlite')
    try {
      const db = openMessagingDb(livePath, 'WAL')
      let backupPath: string
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        backupPath = createVerifiedMessagingBackup(db, livePath, 4).backupPath
        db.exec('PRAGMA wal_autocheckpoint = 0')
        db.exec("INSERT INTO wakeup_events (id, participant_id, woken_at) VALUES ('wk_wal_row', 'owner', 3000)")
        copyFileSync(livePath, targetPath)
        if (existsSync(`${livePath}-wal`)) copyFileSync(`${livePath}-wal`, `${targetPath}-wal`)
      } finally {
        db.close()
      }

      expect(() =>
        restoreMessagingBackup(backupPath, targetPath, {
          renameFile: () => {
            throw new Error('injected-rename-failure')
          },
        }),
      ).toThrow('injected-rename-failure')

      const verify = new DatabaseSync(targetPath, { readOnly: true })
      try {
        const row = verify.prepare("SELECT id FROM wakeup_events WHERE id = 'wk_wal_row'").get() as { id: string } | undefined
        expect(row?.id).toBe('wk_wal_row')
      } finally {
        verify.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects missing migration steps without advancing user_version and runs subsequent valid migration (Codex Major 2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-plan-'))
    const dbPath = join(dir, 'messaging.sqlite')
    try {
      expect(() => openMessagingDb(dbPath, 'WAL', { targetVersion: 5 })).toThrowError(MessagingError)
      const check1 = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((check1.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4)
      } finally {
        check1.close()
      }

      expect(() => openMessagingDb(dbPath, 'WAL', { targetVersion: 5 })).toThrowError(MessagingError)
      const check2 = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((check2.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4)
      } finally {
        check2.close()
      }

      let applied = false
      const migrated = openMessagingDb(dbPath, 'WAL', {
        targetVersion: 5,
        migrations: [
          {
            toVersion: 5,
            apply(db) {
              applied = true
              db.exec('CREATE TABLE IF NOT EXISTS msg_plan_marker (id TEXT PRIMARY KEY) STRICT')
            },
          },
        ],
      })
      try {
        expect(applied).toBe(true)
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(5)
        expect(
          migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'msg_plan_marker'").get(),
        ).toBeTruthy()
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
