/**
 * REC-02 (R08): Real-DSH-host pre-migration SQLite backup, multi-point SIGKILL crash
 * injection, stale-approval/epoch fencing, and observable `IN_DOUBT` no-blind-resend.
 *
 * Uses the pinned DSH 0.4.1-alpha.1 host with a clearly labelled scripted model (`rec-scripted-1`,
 * `mode: 'scripted'`) and writes redacted evidence to `artifacts/evidence/REC-02/<timestamp>/`.
 *
 * Sub-criteria verified against the real host:
 *   1. `preMigrationBackup`: product `@conductable/messaging` automatically creates a `0o600`
 *      consistent `VACUUM INTO` backup BEFORE upgrading a seeded v3 SQLite DB to v4.
 *   2. `crashBeforeOutboxWrite`: `SIGKILL` before SQLite outbox write leaves zero partial rows
 *      and zero external deliveries; clean retry succeeds once after restart.
 *   3. `crashAfterWriteBeforeTransport`: `SIGKILL` after outbox write (and worker claim) but
 *      before external transport leaves zero external deliveries before crash; after restart
 *      the expired outbox lease is reclaimed and delivered once cleanly.
 *   4. `crashAfterTransportBeforeAck`: `SIGKILL` mid-flight after 1 external transport side
 *      effect and before ack leaves the delivery `IN_DOUBT`; after restart, stale approval and
 *      stale epoch are rejected before side effects, and observable Boot 2 sentinel delivery +
 *      `reconcileInDoubt` prove the worker drained without blindly resending the `IN_DOUBT` item.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { writeProbeEvidence } from '../../probes/support/index.js'
import {
  RECOVERY_PLUGIN_PATHS,
  waitForRecoveryEvent,
  writeRecoveryPatchFile,
  type RecoveryTraceEvent,
} from './recovery-support.js'

const MESSAGING_DB_REL = join('data', 'profiles', 'web', 'conductable-messaging', 'messaging.sqlite')

function seedMessagingV3Database(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA journal_mode = WAL')
    db.exec(`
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
      CREATE INDEX idx_deliveries_recipient_state ON deliveries(recipient_id, state);

      CREATE TABLE outbox (
        id TEXT PRIMARY KEY,
        delivery_id TEXT NOT NULL REFERENCES deliveries(id),
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        claimed_until INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX idx_outbox_due ON outbox(status, priority DESC, next_attempt_at ASC);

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
      CREATE INDEX idx_wakeup_participant_time ON wakeup_events(participant_id, woken_at DESC);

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
      CREATE INDEX idx_inbox_events_participant_seq ON inbox_events(participant_id, seq ASC);

      INSERT INTO messages (
        id, from_id, from_binding_epoch, to_id, scope_id, task_id, reply_to,
        correlation_id, causation_id, kind, content_json, delivery_mode, priority, hop_count, created_at
      ) VALUES (
        'msg_pre_mig_1', 'owner', 0, 'owner', 'personal', NULL, NULL,
        'corr_pre_mig_1', NULL, 'direct', '[{"kind":"text","text":"seeded before v3->v4 migration"}]',
        'inbox', 0, 0, 1700000000000
      );

      INSERT INTO deliveries (
        id, message_id, recipient_id, endpoint_ref, batch_parent_id, state,
        attempts, next_attempt_at, claimed_until, external_receipt_id, last_error_code, created_at, updated_at
      ) VALUES (
        'del_pre_mig_1', 'msg_pre_mig_1', 'owner', 'inbox:owner', NULL, 'delivered',
        1, NULL, NULL, NULL, NULL, 1700000000000, 1700000000000
      );

      PRAGMA user_version = 3;
    `)
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
  }
}

function inspectMessagingDb(dbPath: string): {
  readonly integrityOk: boolean
  readonly schemaVersion: number
  readonly v4Columns: {
    readonly deliveriesWakeRequested: boolean
    readonly deliveriesWakeBatchId: boolean
    readonly wakeupEventsBatchId: boolean
  }
  readonly seededRowsIntact: boolean
  readonly messageCount: number
  readonly deliveryCount: number
  readonly outboxCount: number
  readonly deliveryStates: readonly string[]
  readonly outboxStatuses: readonly string[]
  readonly outboxClaimedCount: number
} {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check?: string }>
    const integrityOk = integrity.length === 1 && integrity[0]?.integrity_check === 'ok'
    const schemaVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    const deliveryCols = (db.prepare('PRAGMA table_info(deliveries)').all() as Array<{ name: string }>).map((c) => c.name)
    const wakeupCols = (db.prepare('PRAGMA table_info(wakeup_events)').all() as Array<{ name: string }>).map((c) => c.name)
    const v4Columns = {
      deliveriesWakeRequested: deliveryCols.includes('wake_requested'),
      deliveriesWakeBatchId: deliveryCols.includes('wake_batch_id'),
      wakeupEventsBatchId: wakeupCols.includes('batch_id'),
    }
    const seededMsg = db.prepare("SELECT id FROM messages WHERE id = 'msg_pre_mig_1'").get() as { id?: string } | undefined
    const seededDel = db.prepare("SELECT id, state FROM deliveries WHERE id = 'del_pre_mig_1'").get() as { id?: string; state?: string } | undefined
    const seededRowsIntact = seededMsg?.id === 'msg_pre_mig_1' && seededDel?.id === 'del_pre_mig_1' && seededDel?.state === 'delivered'
    const messageCount = (db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number }).cnt
    const deliveryCount = (db.prepare('SELECT COUNT(*) AS cnt FROM deliveries').get() as { cnt: number }).cnt
    const outboxCount = (db.prepare('SELECT COUNT(*) AS cnt FROM outbox').get() as { cnt: number }).cnt
    const deliveryStates = (db.prepare('SELECT state FROM deliveries ORDER BY id ASC').all() as Array<{ state: string }>).map((r) => r.state)
    const outboxStatuses = (db.prepare('SELECT status FROM outbox ORDER BY id ASC').all() as Array<{ status: string }>).map((r) => r.status)
    const outboxClaimedCount = (db.prepare('SELECT COUNT(*) AS cnt FROM outbox WHERE claimed_until IS NOT NULL').get() as { cnt: number }).cnt
    return {
      integrityOk,
      schemaVersion,
      v4Columns,
      seededRowsIntact,
      messageCount,
      deliveryCount,
      outboxCount,
      deliveryStates,
      outboxStatuses,
      outboxClaimedCount,
    }
  } finally {
    db.close()
  }
}

/**
 * Copies a post-SIGKILL SQLite DB (including any `-wal`/`-shm` sidecars) to a scratch path so
 * we can inspect WAL-recovered rows without modifying the live DB files before Boot 2 starts.
 */
function inspectPostCrashSnapshot(liveDbPath: string, scratchDir: string, label: string) {
  mkdirSync(scratchDir, { recursive: true })
  const snapPath = join(scratchDir, `${label}.sqlite`)
  copyFileSync(liveDbPath, snapPath)
  for (const suffix of ['-wal', '-shm']) {
    const src = `${liveDbPath}${suffix}`
    if (existsSync(src)) copyFileSync(src, `${snapPath}${suffix}`)
  }
  const db = new DatabaseSync(snapPath)
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
  }
  return inspectMessagingDb(snapPath)
}

describe('REC-02 (R08): pre-migration backup, multi-point crash injection, and IN_DOUBT no-blind-resend', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('verifies product pre-migration backup, 3 SIGKILL crash points, and observable IN_DOUBT no-blind-resend', async () => {
    const dshVersion = getDshVersion()
    const allTrace: RecoveryTraceEvent[] = []

    // -------------------------------------------------------------------------
    // Sub-criterion 1: Product pre-migration SQLite backup (v3 -> v4 on boot)
    // -------------------------------------------------------------------------
    const migHost = await createIsolatedDshHost({ prefix: 'rec-02-mig', profile: 'web' })
    hosts.push(migHost)
    const migPatch = writeRecoveryPatchFile(migHost.homeDir)
    const migStatePath = join(migHost.homeDir, 'rec02-mig-state.json')
    const migTracePath = join(migHost.homeDir, 'rec02-mig-boot.jsonl')
    const migDbPath = join(migHost.homeDir, MESSAGING_DB_REL)
    const migDir = dirname(migDbPath)

    seedMessagingV3Database(migDbPath)
    expect(readdirSync(migDir).filter((f) => f.endsWith('.bak'))).toHaveLength(0)

    const migBoot = await migHost.boot({
      patches: [migPatch],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02-migration',
        CONDUCTABLE_REC_PHASE: 'boot1',
        CONDUCTABLE_REC_STATE: migStatePath,
        CONDUCTABLE_REC_TRACE: migTracePath,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const migEvents = await waitForRecoveryEvent(migTracePath, 'probe/done', 25_000)
    await migBoot.shutdown()
    allTrace.push(...migEvents)
    expect(migEvents.find((e) => e.event === 'probe/error')).toBeUndefined()
    expect(migEvents.find((e) => e.event === 'rec02/migration-boot-ready')?.messagingReady).toBe(true)

    const backupFiles = readdirSync(migDir).filter((f) => f.startsWith('messaging.sqlite.v3-') && f.endsWith('.bak'))
    expect(backupFiles).toHaveLength(1)
    const backupPath = join(migDir, backupFiles[0]!)
    const backupModeOctal = `0${(statSync(backupPath).mode & 0o777).toString(8)}`
    const backupCheck = inspectMessagingDb(backupPath)
    const liveCheck = inspectMessagingDb(migDbPath)

    expect(backupModeOctal).toBe('0600')
    expect(backupCheck.integrityOk).toBe(true)
    expect(backupCheck.schemaVersion).toBe(3)
    expect(backupCheck.v4Columns).toEqual({
      deliveriesWakeRequested: false,
      deliveriesWakeBatchId: false,
      wakeupEventsBatchId: false,
    })
    expect(backupCheck.seededRowsIntact).toBe(true)
    expect(liveCheck.integrityOk).toBe(true)
    expect(liveCheck.schemaVersion).toBe(4)
    expect(liveCheck.v4Columns).toEqual({
      deliveriesWakeRequested: true,
      deliveriesWakeBatchId: true,
      wakeupEventsBatchId: true,
    })
    expect(liveCheck.seededRowsIntact).toBe(true)

    const preMigrationBackupActual = {
      backupCreated: backupFiles.length === 1,
      backupFileMode: backupModeOctal,
      backupIntegrityOk: backupCheck.integrityOk,
      backupSchemaVersion: backupCheck.schemaVersion,
      backupV4Columns: backupCheck.v4Columns,
      backupSeededRowsIntact: backupCheck.seededRowsIntact,
      liveIntegrityOk: liveCheck.integrityOk,
      liveSchemaVersion: liveCheck.schemaVersion,
      liveV4Columns: liveCheck.v4Columns,
      liveSeededRowsIntact: liveCheck.seededRowsIntact,
    }

    // -------------------------------------------------------------------------
    // Sub-criterion 2: Crash Point 1 — SIGKILL before outbox write
    // -------------------------------------------------------------------------
    const cp1Host = await createIsolatedDshHost({ prefix: 'rec-02-cp1', profile: 'web' })
    hosts.push(cp1Host)
    const cp1Boot1Patch = writeRecoveryPatchFile(cp1Host.homeDir, {
      filename: 'recovery-patch-cp1-boot1.yml',
      messagingPluginPath: RECOVERY_PLUGIN_PATHS.cp1MessagingWrapper,
    })
    const cp1Boot2Patch = writeRecoveryPatchFile(cp1Host.homeDir, {
      filename: 'recovery-patch-cp1-boot2.yml',
    })
    const cp1StatePath = join(cp1Host.homeDir, 'rec02-cp1-state.json')
    const cp1StartPath = join(cp1Host.homeDir, 'rec02-cp1.start')
    const cp1Trace1Path = join(cp1Host.homeDir, 'rec02-cp1-boot1.jsonl')
    const cp1Trace2Path = join(cp1Host.homeDir, 'rec02-cp1-boot2.jsonl')

    const cp1Boot1 = await cp1Host.boot({
      patches: [cp1Boot1Patch],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02-cp1',
        CONDUCTABLE_REC_PHASE: 'boot1',
        CONDUCTABLE_REC_STATE: cp1StatePath,
        CONDUCTABLE_REC_TRACE: cp1Trace1Path,
        CONDUCTABLE_REC_CP1_START_FILE: cp1StartPath,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    writeFileSync(cp1StartPath, 'start\n', 'utf8')
    const cp1Boot1Events = await waitForRecoveryEvent(cp1Trace1Path, 'rec02/cp1-before-outbox-insert', 25_000)
    expect(cp1Boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    expect(cp1Boot1Events.find((e) => e.event === 'rec02/cp1-send-invoked')?.requestId).toBe('rec02-cp1-msg')
    expect(cp1Boot1Events.find((e) => e.event === 'rec02/cp1-before-outbox-insert')?.outboxCommitted).toBe(false)
    await cp1Boot1.shutdown({ signal: 'SIGKILL' })
    allTrace.push(...cp1Boot1Events)

    const cp1PostCrash = inspectPostCrashSnapshot(
      join(cp1Host.homeDir, MESSAGING_DB_REL),
      join(cp1Host.homeDir, 'inspect'),
      'cp1-post-crash',
    )
    expect(cp1PostCrash.integrityOk).toBe(true)
    expect(cp1PostCrash.messageCount).toBe(0)
    expect(cp1PostCrash.deliveryCount).toBe(0)
    expect(cp1PostCrash.outboxCount).toBe(0)

    const cp1Boot2 = await cp1Host.boot({
      patches: [cp1Boot2Patch],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02-cp1',
        CONDUCTABLE_REC_PHASE: 'boot2',
        CONDUCTABLE_REC_STATE: cp1StatePath,
        CONDUCTABLE_REC_TRACE: cp1Trace2Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const cp1Boot2Events = await waitForRecoveryEvent(cp1Trace2Path, 'probe/done', 25_000)
    await cp1Boot2.shutdown()
    allTrace.push(...cp1Boot2Events)
    expect(cp1Boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()

    const cp1Summary = cp1Boot2Events.find((e) => e.event === 'rec02/cp1-boot2-summary')
    expect(cp1Summary).toBeDefined()
    expect(cp1Summary?.externalDeliveriesBeforeRetry).toBe(0)
    expect(cp1Summary?.retryDeliveryState).toBe('delivered')
    expect(cp1Summary?.externalDeliveriesAfterRetry).toBe(1)

    const crashBeforeOutboxWriteActual = {
      boot1SendInvoked: cp1Boot1Events.some((e) => e.event === 'rec02/cp1-send-invoked'),
      boot1BarrierHitBeforeOutboxInsert: cp1Boot1Events.some((e) => e.event === 'rec02/cp1-before-outbox-insert'),
      sqliteIntegrityOk: cp1PostCrash.integrityOk,
      sqliteMessagesBeforeRetry: cp1PostCrash.messageCount,
      sqliteDeliveriesBeforeRetry: cp1PostCrash.deliveryCount,
      sqliteOutboxBeforeRetry: cp1PostCrash.outboxCount,
      externalDeliveriesBeforeRetry: cp1Summary?.externalDeliveriesBeforeRetry,
      retryDeliveryState: cp1Summary?.retryDeliveryState,
      externalDeliveriesAfterRetry: cp1Summary?.externalDeliveriesAfterRetry,
    }

    // -------------------------------------------------------------------------
    // Sub-criterion 3: Crash Point 2 — SIGKILL after outbox write, before transport
    // -------------------------------------------------------------------------
    const cp2Host = await createIsolatedDshHost({ prefix: 'rec-02-cp2', profile: 'web' })
    hosts.push(cp2Host)
    const cp2Patch = writeRecoveryPatchFile(cp2Host.homeDir)
    const cp2StatePath = join(cp2Host.homeDir, 'rec02-cp2-state.json')
    const cp2Trace1Path = join(cp2Host.homeDir, 'rec02-cp2-boot1.jsonl')
    const cp2Trace2Path = join(cp2Host.homeDir, 'rec02-cp2-boot2.jsonl')

    const cp2Boot1 = await cp2Host.boot({
      patches: [cp2Patch],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02-cp2',
        CONDUCTABLE_REC_PHASE: 'boot1',
        CONDUCTABLE_REC_STATE: cp2StatePath,
        CONDUCTABLE_REC_TRACE: cp2Trace1Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const cp2Boot1Events = await waitForRecoveryEvent(cp2Trace1Path, 'rec02/cp2-ready-after-write-before-transport', 25_000)
    expect(cp2Boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    await cp2Boot1.shutdown({ signal: 'SIGKILL' })
    allTrace.push(...cp2Boot1Events)

    const cp2PostCrash = inspectPostCrashSnapshot(
      join(cp2Host.homeDir, MESSAGING_DB_REL),
      join(cp2Host.homeDir, 'inspect'),
      'cp2-post-crash',
    )
    expect(cp2PostCrash.integrityOk).toBe(true)
    expect(cp2PostCrash.messageCount).toBe(1)
    expect(cp2PostCrash.deliveryStates).toEqual(['accepted'])
    expect(cp2PostCrash.outboxStatuses).toEqual(['pending'])
    expect(cp2PostCrash.outboxClaimedCount).toBe(1)

    const cp2Boot2 = await cp2Host.boot({
      patches: [cp2Patch],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02-cp2',
        CONDUCTABLE_REC_PHASE: 'boot2',
        CONDUCTABLE_REC_STATE: cp2StatePath,
        CONDUCTABLE_REC_TRACE: cp2Trace2Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const cp2Boot2Events = await waitForRecoveryEvent(cp2Trace2Path, 'probe/done', 30_000)
    await cp2Boot2.shutdown()
    allTrace.push(...cp2Boot2Events)
    expect(cp2Boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()

    const cp2Summary = cp2Boot2Events.find((e) => e.event === 'rec02/cp2-boot2-summary')
    expect(cp2Summary).toBeDefined()
    expect(cp2Summary?.deliveryStateBoot1).toBe('accepted')
    expect(cp2Summary?.deliveryStateBoot2).toBe('delivered')
    expect(cp2Summary?.externalDeliveriesBoot1).toBe(0)
    expect(cp2Summary?.externalDeliveriesBoot2).toBe(1)

    const crashAfterWriteBeforeTransportActual = {
      sqliteIntegrityOk: cp2PostCrash.integrityOk,
      sqliteDeliveryStatesAfterCrash: cp2PostCrash.deliveryStates,
      sqliteOutboxStatusesAfterCrash: cp2PostCrash.outboxStatuses,
      sqliteOutboxClaimedAfterCrash: cp2PostCrash.outboxClaimedCount,
      deliveryStateBoot1: cp2Summary?.deliveryStateBoot1,
      deliveryStateBoot2: cp2Summary?.deliveryStateBoot2,
      externalDeliveriesBoot1: cp2Summary?.externalDeliveriesBoot1,
      externalDeliveriesBoot2: cp2Summary?.externalDeliveriesBoot2,
    }

    // -------------------------------------------------------------------------
    // Sub-criterion 4: Crash Point 3 — SIGKILL after transport, before ack
    // (IN_DOUBT + stale approval + stale epoch + observable sentinel & reconcile)
    // -------------------------------------------------------------------------
    const cp3Host = await createIsolatedDshHost({ prefix: 'rec-02-indoubt', profile: 'web' })
    hosts.push(cp3Host)
    const cp3Patch = writeRecoveryPatchFile(cp3Host.homeDir)
    const cp3StatePath = join(cp3Host.homeDir, 'rec02-state.json')
    const cp3Trace1Path = join(cp3Host.homeDir, 'rec02-boot1.jsonl')
    const cp3Trace2Path = join(cp3Host.homeDir, 'rec02-boot2.jsonl')

    const cp3Boot1 = await cp3Host.boot({
      patches: [cp3Patch],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02',
        CONDUCTABLE_REC_PHASE: 'boot1',
        CONDUCTABLE_REC_STATE: cp3StatePath,
        CONDUCTABLE_REC_TRACE: cp3Trace1Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const cp3Boot1Events = await waitForRecoveryEvent(cp3Trace1Path, 'rec02/boot1-ready-for-stop', 25_000)
    expect(cp3Boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    await cp3Boot1.shutdown({ signal: 'SIGKILL' })
    allTrace.push(...cp3Boot1Events)

    const cp3PostCrash = inspectPostCrashSnapshot(
      join(cp3Host.homeDir, MESSAGING_DB_REL),
      join(cp3Host.homeDir, 'inspect'),
      'cp3-post-crash',
    )
    expect(cp3PostCrash.integrityOk).toBe(true)
    expect(cp3PostCrash.deliveryStates).toEqual(['IN_DOUBT'])

    const cp3Boot2 = await cp3Host.boot({
      patches: [cp3Patch],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02',
        CONDUCTABLE_REC_PHASE: 'boot2',
        CONDUCTABLE_REC_STATE: cp3StatePath,
        CONDUCTABLE_REC_TRACE: cp3Trace2Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const cp3Boot2Events = await waitForRecoveryEvent(cp3Trace2Path, 'probe/done', 25_000)
    await cp3Boot2.shutdown()
    allTrace.push(...cp3Boot2Events)
    expect(cp3Boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()

    const cp3Summary = cp3Boot2Events.find((e) => e.event === 'rec02/boot2-summary')
    expect(cp3Summary).toBeDefined()
    expect(cp3Summary?.rotatedEpoch).toBe(2)
    expect(cp3Summary?.staleApprovalStatus).toBe('rejected')
    expect(cp3Summary?.staleEpochCode).toBe('FORBIDDEN')
    expect(cp3Summary?.deliveryStateBoot1).toBe('IN_DOUBT')
    expect(cp3Summary?.deliveryStateBoot2).toBe('IN_DOUBT')
    expect(cp3Summary?.externalDeliveries).toBe(1)
    expect(cp3Summary?.sentinelDeliveryState).toBe('delivered')
    expect(cp3Summary?.sentinelDeliveries).toBe(1)
    expect(cp3Summary?.reconcileObserved).toBe(true)
    expect(cp3Summary?.gatedSideEffects).toBe(0)

    const crashAfterTransportBeforeAckActual = {
      sqliteIntegrityOk: cp3PostCrash.integrityOk,
      sqliteDeliveryStatesAfterCrash: cp3PostCrash.deliveryStates,
      rotatedEpoch: cp3Summary?.rotatedEpoch,
      staleApprovalStatus: cp3Summary?.staleApprovalStatus,
      staleEpochCode: cp3Summary?.staleEpochCode,
      deliveryStateBoot1: cp3Summary?.deliveryStateBoot1,
      deliveryStateBoot2: cp3Summary?.deliveryStateBoot2,
      externalDeliveries: cp3Summary?.externalDeliveries,
      sentinelDeliveryState: cp3Summary?.sentinelDeliveryState,
      sentinelDeliveries: cp3Summary?.sentinelDeliveries,
      reconcileObserved: cp3Summary?.reconcileObserved,
      reconcileCalls: cp3Summary?.reconcileCalls,
      gatedSideEffects: cp3Summary?.gatedSideEffects,
    }

    const evidence = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-02',
      status: 'PASS',
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-02-crash-in-doubt.test.ts',
      versions: { dsh: dshVersion },
      models: [{ provider: 'dsh', modelId: 'rec-scripted-1', kind: 'scripted' }],
      expected: {
        preMigrationBackup: {
          backupCreated: true,
          backupFileMode: '0600',
          backupIntegrityOk: true,
          backupSchemaVersion: 3,
          backupV4Columns: {
            deliveriesWakeRequested: false,
            deliveriesWakeBatchId: false,
            wakeupEventsBatchId: false,
          },
          backupSeededRowsIntact: true,
          liveIntegrityOk: true,
          liveSchemaVersion: 4,
          liveV4Columns: {
            deliveriesWakeRequested: true,
            deliveriesWakeBatchId: true,
            wakeupEventsBatchId: true,
          },
          liveSeededRowsIntact: true,
        },
        crashBeforeOutboxWrite: {
          boot1SendInvoked: true,
          boot1BarrierHitBeforeOutboxInsert: true,
          sqliteIntegrityOk: true,
          sqliteMessagesBeforeRetry: 0,
          sqliteDeliveriesBeforeRetry: 0,
          sqliteOutboxBeforeRetry: 0,
          externalDeliveriesBeforeRetry: 0,
          retryDeliveryState: 'delivered',
          externalDeliveriesAfterRetry: 1,
        },
        crashAfterWriteBeforeTransport: {
          sqliteIntegrityOk: true,
          sqliteDeliveryStatesAfterCrash: ['accepted'],
          sqliteOutboxStatusesAfterCrash: ['pending'],
          sqliteOutboxClaimedAfterCrash: 1,
          deliveryStateBoot1: 'accepted',
          deliveryStateBoot2: 'delivered',
          externalDeliveriesBoot1: 0,
          externalDeliveriesBoot2: 1,
        },
        crashAfterTransportBeforeAck: {
          sqliteIntegrityOk: true,
          sqliteDeliveryStatesAfterCrash: ['IN_DOUBT'],
          rotatedEpoch: 2,
          staleApprovalStatus: 'rejected',
          staleEpochCode: 'FORBIDDEN',
          deliveryStateBoot1: 'IN_DOUBT',
          deliveryStateBoot2: 'IN_DOUBT',
          externalDeliveries: 1,
          sentinelDeliveryState: 'delivered',
          sentinelDeliveries: 1,
          reconcileObserved: true,
          gatedSideEffects: 0,
        },
      },
      actual: {
        preMigrationBackup: preMigrationBackupActual,
        crashBeforeOutboxWrite: crashBeforeOutboxWriteActual,
        crashAfterWriteBeforeTransport: crashAfterWriteBeforeTransportActual,
        crashAfterTransportBeforeAck: crashAfterTransportBeforeAckActual,
      },
      sideEffects: {
        cp1ExternalDeliveriesBeforeRetry: cp1Summary?.externalDeliveriesBeforeRetry,
        cp1ExternalDeliveriesAfterRetry: cp1Summary?.externalDeliveriesAfterRetry,
        cp2ExternalDeliveriesBoot1: cp2Summary?.externalDeliveriesBoot1,
        cp2ExternalDeliveriesBoot2: cp2Summary?.externalDeliveriesBoot2,
        cp3ExternalDeliveries: cp3Summary?.externalDeliveries,
        cp3SentinelDeliveries: cp3Summary?.sentinelDeliveries,
        cp3GatedSideEffects: cp3Summary?.gatedSideEffects,
      },
      trace: allTrace,
      notes:
        'Real pinned DSH host verification of product pre-migration SQLite backup (v3->v4), 3 SIGKILL crash points (before outbox write, after outbox write before transport, after transport before ack), stale approval/epoch fencing, and observable sentinel+reconcile IN_DOUBT no-blind-resend.',
    })
    expect(evidence.manifest.mode).toBe('scripted')
    expect(evidence.manifest.status).toBe('PASS')
  }, 180_000)
})
