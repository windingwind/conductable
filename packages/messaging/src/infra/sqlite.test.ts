/**
 * Colocated unit tests for `@conductable/messaging` pre-migration consistent
 * backup, verified restore (`PRAGMA integrity_check` + row counts), and rollback
 * on injected migration failure (directive §8).
 */
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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

  it('upgrades a historical v3 schema to v4 with wake columns and unique wake batch index (Codex Major)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-v3-to-v4-'))
    const dbPath = join(dir, 'messaging.sqlite')
    try {
      // Seed historical v3 schema (has batch_parent_id and inbox_events, lacks wake_requested / wake_batch_id / wakeup_events.batch_id)
      const v3 = new DatabaseSync(dbPath)
      try {
        v3.exec(`
          CREATE TABLE messages (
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
          CREATE TABLE deliveries (
            id TEXT PRIMARY KEY,
            message_id TEXT NOT NULL REFERENCES messages(id),
            recipient_id TEXT NOT NULL,
            endpoint_ref TEXT,
            batch_parent_id TEXT,
            state TEXT NOT NULL,
            attempts INTEGER NOT NULL,
            next_attempt_at INTEGER,
            claimed_until INTEGER,
            external_receipt_id TEXT,
            last_error_code TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE outbox (
            id TEXT PRIMARY KEY,
            delivery_id TEXT NOT NULL REFERENCES deliveries(id),
            status TEXT NOT NULL,
            priority INTEGER NOT NULL,
            next_attempt_at INTEGER NOT NULL,
            claimed_until INTEGER,
            created_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE delivery_endpoints_sent (
            delivery_id TEXT NOT NULL REFERENCES deliveries(id),
            endpoint_key TEXT NOT NULL,
            sent_at INTEGER NOT NULL,
            PRIMARY KEY (delivery_id, endpoint_key)
          ) STRICT;
          CREATE TABLE wakeup_events (
            id TEXT PRIMARY KEY,
            participant_id TEXT NOT NULL,
            woken_at INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE idempotency_keys (
            caller_id TEXT NOT NULL,
            operation TEXT NOT NULL,
            request_id TEXT NOT NULL,
            payload_hash TEXT NOT NULL,
            receipt_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (caller_id, operation, request_id)
          ) STRICT;
          CREATE TABLE inbox_events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            participant_id TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            delivery_id TEXT NOT NULL,
            state TEXT NOT NULL,
            occurred_at INTEGER NOT NULL
          ) STRICT;
          PRAGMA user_version = 3;
        `)
      } finally {
        v3.close()
      }

      const upgraded = openMessagingDb(dbPath, 'WAL')
      try {
        expect((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4)

        // Verify pre-dispatch beginExternalAttempt write works on the upgraded v3->v4 database
        const repo = new MessagingRepository(upgraded, () => 4_000)
        const sent = repo.send('owner:local' as IdentityNamespace, 'owner', 0, undefined, {
          requestId: asRequestId('v3-upgrade-wake'),
          to: 'p_target',
          scopeId: 'personal',
          kind: 'direct',
          content: [{ kind: 'text', text: 'after v3->v4 upgrade' }],
          delivery: 'wake',
        })
        const claimed = repo.claimNextOutbox(4_000, 10_000)
        expect(claimed?.delivery.id).toBe(sent.deliveryId)
        if (!claimed) throw new Error('expected claimed outbox item')
        const began = repo.beginExternalAttempt(
          claimed.delivery.id,
          claimed.outboxId,
          claimed.claimedUntil,
          '{"providerId":"codex","accountId":"local"}',
          4_000,
          undefined,
          true,
          'wkb_v3_upgrade_1',
        )
        expect(began).toBe(true)

        // Verify unique wake batch index exists and deduplicates batch_id
        const idx = upgraded
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_wakeup_batch_id'")
          .get() as { name: string } | undefined
        expect(idx?.name).toBe('idx_wakeup_batch_id')
        upgraded
          .prepare("INSERT OR IGNORE INTO wakeup_events (id, participant_id, woken_at, batch_id) VALUES ('wk_1', 'p_target', 4000, 'wkb_v3_upgrade_1')")
          .run()
        upgraded
          .prepare("INSERT OR IGNORE INTO wakeup_events (id, participant_id, woken_at, batch_id) VALUES ('wk_2', 'p_target', 4001, 'wkb_v3_upgrade_1')")
          .run()
        const count = upgraded
          .prepare("SELECT COUNT(*) AS cnt FROM wakeup_events WHERE batch_id = 'wkb_v3_upgrade_1'")
          .get() as { cnt: number }
        expect(count.cnt).toBe(1)
      } finally {
        upgraded.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves existing file on stage-path collision and stages 0644 backups directly as 0600 (PR #75 Majors 1-2)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-msg-stage-'))
    const dbPath = join(dir, 'messaging.sqlite')
    const sentinelStage = join(dir, 'existing-sentinel.tmp')
    const restoreTarget = join(dir, 'restored.sqlite')
    try {
      const db = openMessagingDb(dbPath, 'WAL')
      let backupPath: string
      try {
        backupPath = createVerifiedMessagingBackup(db, dbPath, 4).backupPath
      } finally {
        db.close()
      }

      // Major 1: EEXIST collision on stagePath must NOT delete the existing sentinel file
      writeFileSync(sentinelStage, 'sentinel-bytes-must-survive')
      expect(() =>
        restoreMessagingBackup(backupPath, restoreTarget, { stagePath: sentinelStage }),
      ).toThrow(/EEXIST/)
      expect(readFileSync(sentinelStage, 'utf8')).toBe('sentinel-bytes-must-survive')

      // Major 2: even if source backup is 0644, staged file is created directly as 0600 before rename
      chmodSync(backupPath, 0o644)
      let observedStageMode: number | undefined
      restoreMessagingBackup(backupPath, restoreTarget, {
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
