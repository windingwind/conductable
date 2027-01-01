/**
 * Colocated unit tests for `@conductable/messaging` pre-migration consistent
 * backup, verified restore (`PRAGMA integrity_check` + row counts), and rollback
 * on injected migration failure (directive §8).
 */
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { MessagingError } from '../domain/errors.js'
import { MessagingRepository } from '../domain/repository.js'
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
        repo.send(
          { participantId: 'owner', endpointRef: 'local:owner', epoch: 1 },
          {
            requestId: 'bak-seed-1',
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'seed message' }],
            delivery: 'inbox',
          },
        )
        expectedCounts = collectMessagingRowCounts(seedDb)
        expect(expectedCounts['messages']).toBe(1)
        expect(expectedCounts['deliveries']).toBe(1)
      } finally {
        seedDb.close()
      }

      let backupSummary: MessagingBackupSummary | undefined
      const migrated = openMessagingDb(dbPath, 'WAL', {
        targetVersion: 2,
        migrations: [
          {
            toVersion: 2,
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
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
        expect(collectMessagingRowCounts(migrated)).toEqual(expectedCounts)
      } finally {
        migrated.close()
      }

      expect(backupSummary).toBeDefined()
      if (!backupSummary) throw new Error('expected backupSummary')
      expect(statSync(backupSummary.backupPath).mode & 0o777).toBe(0o600)
      expect(backupSummary.schemaVersion).toBe(1)
      expect(backupSummary.rowCounts).toEqual(expectedCounts)

      // Verified restore to a fresh path preserves integrity_check, version 1, and exact row counts
      const restored = restoreMessagingBackup(backupSummary.backupPath, restorePath, expectedCounts)
      expect(statSync(restorePath).mode & 0o777).toBe(0o600)
      expect(restored.schemaVersion).toBe(1)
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
        repo.send(
          { participantId: 'owner', endpointRef: 'local:owner', epoch: 1 },
          {
            requestId: 'bak-fail-seed-1',
            to: 'owner',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'must survive failed migration' }],
            delivery: 'inbox',
          },
        )
        expectedCounts = collectMessagingRowCounts(seedDb)
      } finally {
        seedDb.close()
      }

      expect(() =>
        openMessagingDb(dbPath, 'WAL', {
          targetVersion: 2,
          migrations: [
            {
              toVersion: 2,
              apply(db) {
                db.exec("INSERT INTO wakeup_events (id, participant_id, woken_at) VALUES ('wk_partial', 'owner', 2000)")
                throw new Error('injected-migration-failure')
              },
            },
          ],
        }),
      ).toThrowError(MessagingError)

      // Reopen original DB: still user_version=1, partial row rolled back, original rows intact
      const reopened = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(1)
        expect(collectMessagingRowCounts(reopened)).toEqual(expectedCounts)
        expect(reopened.prepare("SELECT id FROM wakeup_events WHERE id = 'wk_partial'").get()).toBeUndefined()
      } finally {
        reopened.close()
      }

      // Backup file exists and is valid
      const backups = readdirSync(dir).filter(f => f.startsWith('messaging.sqlite.v1-') && f.endsWith('.bak'))
      expect(backups).toHaveLength(1)

      // Corrupted backup file fails closed on restore
      const corruptPath = join(dir, 'corrupt.bak')
      writeFileSync(corruptPath, 'not a sqlite file')
      expect(() => restoreMessagingBackup(corruptPath, join(dir, 'never-written.sqlite'))).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
