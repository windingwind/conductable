/**
 * REC-01 (R08 / ADR-0012): Real-DSH-host Boot 1 -> restart -> Boot 2 restart recovery order.
 *
 * Boots two sequential pinned DSH 0.4.1-alpha.1 host processes against the same isolated
 * `DSH_HOME` and persistent SQLite databases with an explicitly labelled scripted model
 * (`rec-scripted-1`, `mode: 'scripted'`) and all five production plugins
 * (`@conductable/session`, `@conductable/organization`, `@conductable/messaging`,
 * `@conductable/coordination`, `@conductable/conductor`) with zero test-registered Stage 5/6 owners:
 *   migration-backup -> identity-grants -> provider-register-fence
 *   -> native-snapshot-reconcile -> outbox -> automation.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { writeProbeEvidence } from '../../probes/support/index.js'
import { RECOVERY_PLUGIN_PATHS, waitForRecoveryEvent } from './recovery-support.js'
import { resolveRec01AggregateStatus, runStartupGatesSuite } from './rec-startup-gates-runner.js'

const RESTART_DRIVER = resolve(import.meta.dirname, 'rec-01-restart-order-driver.mjs')

const EXPECTED_RESTART_ORDER = [
  'migration-backup',
  'identity-grants',
  'provider-register-fence',
  'native-snapshot-reconcile',
  'outbox',
  'automation',
] as const

function verifySqliteIntegrity(dbPath: string): boolean {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
    return row?.integrity_check === 'ok'
  } finally {
    db.close()
  }
}

function verifySeededOrgBackup(orgBackupPath: string): boolean {
  if (!verifySqliteIntegrity(orgBackupPath)) return false
  const db = new DatabaseSync(orgBackupPath, { readOnly: true })
  try {
    const pRow = db.prepare("SELECT id FROM participants WHERE id = 'p_worker'").get() as
      | { id?: string }
      | undefined
    const bRow = db
      .prepare("SELECT participant_id FROM bindings WHERE participant_id = 'p_worker' AND status = 'active'")
      .get() as { participant_id?: string } | undefined
    return pRow?.id === 'p_worker' && bRow?.participant_id === 'p_worker'
  } finally {
    db.close()
  }
}

function verifySeededMsgBackup(msgBackupPath: string, messageId: string): boolean {
  if (!verifySqliteIntegrity(msgBackupPath)) return false
  const db = new DatabaseSync(msgBackupPath, { readOnly: true })
  try {
    const row = db.prepare('SELECT id, content_json FROM messages WHERE id = ?').get(messageId) as
      | { id?: string; content_json?: string }
      | undefined
    return row?.id === messageId && Boolean(row.content_json?.includes('outbox durable across restart'))
  } finally {
    db.close()
  }
}

function verifySeededCoordBackup(coordBackupPath: string, taskId: string): boolean {
  if (!verifySqliteIntegrity(coordBackupPath)) return false
  const db = new DatabaseSync(coordBackupPath, { readOnly: true })
  try {
    const row = db.prepare('SELECT id, title FROM tasks WHERE id = ?').get(taskId) as
      | { id?: string; title?: string }
      | undefined
    return row?.id === taskId && row.title === 'REC-01 Boot 1 Durable Task'
  } finally {
    db.close()
  }
}

describe('REC-01 (R08): real-DSH-host restart recovery order (spec p.32)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('executes restart recovery in exact spec p.32 order with backup integrity, generation fencing, restored Stage 5 barriers, and production conductor start', async () => {
    const dshVersion = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'rec-01-order', profile: 'web' })
    hosts.push(host)

    const patchFile = join(host.homeDir, 'rec01-restart-patch.yml')
    writeFileSync(
      patchFile,
      [
        '- insert:',
        '    - id: conductable-rec01-restart-driver',
        `      name: ${JSON.stringify(RESTART_DRIVER)}`,
        '',
      ].join('\n'),
      'utf8',
    )

    const dbDir = join(host.homeDir, 'rec01-sqlite')
    const statePath = join(host.homeDir, 'rec01-state.json')
    const trace1Path = join(host.homeDir, 'rec01-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'rec01-boot2.jsonl')

    const baseEnv = {
      CONDUCTABLE_REC01_STATE: statePath,
      CONDUCTABLE_REC01_DB_DIR: dbDir,
      CONDUCTABLE_API_SESSION_MODULE: RECOVERY_PLUGIN_PATHS.apiSession,
      CONDUCTABLE_SESSION_MODULE: RECOVERY_PLUGIN_PATHS.session,
      CONDUCTABLE_ORG_MODULE: RECOVERY_PLUGIN_PATHS.org,
      CONDUCTABLE_MSG_MODULE: RECOVERY_PLUGIN_PATHS.msg,
      CONDUCTABLE_COORD_MODULE: RECOVERY_PLUGIN_PATHS.coord,
      CONDUCTABLE_CONDUCTOR_MODULE: RECOVERY_PLUGIN_PATHS.conductor,
      CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
    }

    // Boot 1: seed org/binding/outbox/coordination report + side-effecting turn 1 + pause mid-approval on turn 2.
    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { ...baseEnv, CONDUCTABLE_REC01_PHASE: 'boot1', CONDUCTABLE_REC01_TRACE: trace1Path },
    })
    const boot1Events = await waitForRecoveryEvent(trace1Path, 'rec01/boot1-ready-for-stop', 25_000)
    expect(boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    await boot1.shutdown()

    // Stage 1 (migration-backup): copy SQLite DBs offline BEFORE Boot 2 opens them, then open each
    // backup read-only to verify PRAGMA integrity_check === 'ok' and seeded org/msg/coord rows.
    const persistedState = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
    const backupDir = join(host.homeDir, 'backups', 'pre-recovery')
    mkdirSync(backupDir, { recursive: true })
    const sessionBackup = join(backupDir, 'session.sqlite')
    const orgBackup = join(backupDir, 'organization.sqlite')
    const msgBackup = join(backupDir, 'messaging.sqlite')
    const coordBackup = join(backupDir, 'coordination.sqlite')
    copyFileSync(join(dbDir, 'session.sqlite'), sessionBackup)
    copyFileSync(join(dbDir, 'organization.sqlite'), orgBackup)
    copyFileSync(join(dbDir, 'messaging.sqlite'), msgBackup)
    copyFileSync(join(dbDir, 'coordination.sqlite'), coordBackup)

    const backupsValid =
      verifySqliteIntegrity(sessionBackup) &&
      verifySeededOrgBackup(orgBackup) &&
      verifySeededMsgBackup(msgBackup, String(persistedState['messageId'] ?? '')) &&
      verifySeededCoordBackup(coordBackup, String(persistedState['taskId'] ?? ''))
    expect(backupsValid).toBe(true)
    persistedState['offlineBackup'] = { valid: backupsValid, completedAt: Date.now() }
    writeFileSync(statePath, JSON.stringify(persistedState, null, 2), 'utf8')

    // Boot 2: fresh OS host process mounting all 5 production plugins (zero test-registered Stage 5/6 owners).
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { ...baseEnv, CONDUCTABLE_REC01_PHASE: 'boot2', CONDUCTABLE_REC01_TRACE: trace2Path },
    })
    const boot2Events = await waitForRecoveryEvent(trace2Path, 'probe/done', 25_000)
    await boot2.shutdown()

    expect(boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const summary = boot2Events.find((e) => e.event === 'rec01/boot2-summary')
    expect(summary).toBeDefined()
    expect(summary?.observedOrder).toEqual([...EXPECTED_RESTART_ORDER])
    expect(summary?.strictOrder).toBe(true)
    expect(summary?.productionCoordinationAutomationGated).toBe(true)
    expect(summary?.zeroTestRegisteredGateOwners).toBe(true)
    expect(summary?.conductorSubscribeCalls).toBe(1)
    expect(summary?.conductorStartedAfterStage5).toBe(true)
    expect(summary?.outboxBarrierVerified).toBe(true)
    expect(summary?.stage5WhileCoordHeld).toBe('running')
    expect(summary?.stage6WhileCoordHeld).toBe('pending')
    expect(Number(summary?.boot2Generation)).toBeGreaterThan(Number(summary?.boot1Generation))
    expect(summary?.generationAdvanced).toBe(true)
    expect(summary?.generationFenced).toBe(true)
    expect(summary?.staleApprovalStatus).toBe('rejected')
    expect(summary?.staleApprovalRejected).toBe(true)
    expect(['EXPIRED', 'CONFLICT']).toContain(summary?.staleErrorCode)
    expect(summary?.backupsValid).toBe(true)
    expect(summary?.workerPresent).toBe(true)
    expect(summary?.bindingValid).toBe(true)
    expect(summary?.grantAllowed).toBe(true)
    expect(summary?.ownership).toBe('managed')
    expect(summary?.pendingRequests).toBe(0)
    expect(summary?.messageRecovered).toBe(true)
    expect(summary?.wakeStateBeforeOutbox).toBe('accepted')
    expect(summary?.wakeStateAfterOutbox).toBe('delivered')
    expect(summary?.externalWakeDelivered).toBe(1)
    expect(summary?.coordDeliveredCount).toBe(1)
    expect(summary?.sideEffects).toBe(1)
    expect(summary?.gatedSideEffects).toBe(0)

    // Execute all ADR-0012 §4.6 startup-gate barrier, revocation, degraded-provider, and
    // Stage 1/2 fail-closed negative controls in the same run.
    const gatesHost = await createIsolatedDshHost({ prefix: 'rec-01-order-gates', profile: 'web' })
    hosts.push(gatesHost)
    const { summary: startupGates, events: gatesEvents } = await runStartupGatesSuite(gatesHost)

    // ADR-0012 §§3–4: resolveRec01AggregateStatus requires affirmative evidence (missing/simulated
    // evidence returns NOT_VERIFIED; complete real Stage 1/2 failure + healthy positive control yields PASS).
    expect(resolveRec01AggregateStatus({})).toBe('NOT_VERIFIED')
    expect(resolveRec01AggregateStatus({ ...startupGates.failClosed, stage2SimulatedReporterFailure: true })).toBe(
      'NOT_VERIFIED',
    )
    expect(resolveRec01AggregateStatus({ ...startupGates.failClosed, stage2EndpointAuthCode: 'OK' })).toBe(
      'NOT_VERIFIED',
    )
    expect(resolveRec01AggregateStatus({ ...startupGates.failClosed, corruptCoordDelivered: 1 })).toBe('NOT_VERIFIED')
    expect(resolveRec01AggregateStatus({ ...startupGates.failClosed, healthyPreSeededDelivered: 0 })).toBe(
      'NOT_VERIFIED',
    )
    const rec01Status = resolveRec01AggregateStatus(startupGates.failClosed)
    expect(rec01Status).toBe('PASS')

    const evidence = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      status: rec01Status,
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-01-restart-order.test.ts',
      versions: { dsh: dshVersion },
      models: [{ provider: 'dsh', modelId: 'rec-scripted-1', kind: 'scripted' }],
      expected: {
        observedOrder: [...EXPECTED_RESTART_ORDER],
        strictOrder: true,
        productionCoordinationAutomationGated: true,
        zeroTestRegisteredGateOwners: true,
        conductorStartedAfterStage5: true,
        generationAdvanced: true,
        generationFenced: true,
        staleApprovalStatus: 'rejected',
        outboxBarrierVerified: true,
        sideEffects: 1,
        gatedSideEffects: 0,
        pendingRequests: 0,
        stage2SimulatedReporterFailure: false,
        corruptCoordStage1Status: 'failed',
      },
      actual: { ...summary, startupGates },
      sideEffects: { sideEffects: summary?.sideEffects, gatedSideEffects: summary?.gatedSideEffects },
      trace: [...boot1Events, ...boot2Events, ...gatesEvents],
      notes:
        'Full real-DSH-host Boot 1 -> restart -> Boot 2 recovery and ADR-0012 §4 startup-gate checks passed across all five production plugins (zero test-registered gate owners anywhere, verified backup integrity + seeded rows, persisted generation advancement, independent messaging + coordination Stage 5 barriers, production conductor runtime.start() subscription, revocation, degraded provider, Stage 1 bad-schema & corrupt-coordination-DB fail-closed, missing Stage 2 fail-closed, and real production @conductable/organization Stage 2 authority-load failure with queued wake).',
    })
    expect(evidence.manifest.mode).toBe('scripted')
    expect(evidence.manifest.status).toBe('PASS')
  }, 120_000)
})
