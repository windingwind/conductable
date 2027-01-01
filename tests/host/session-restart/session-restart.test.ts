/**
 * Real-DSH-host restart & SIGKILL crash-injection test for `@conductable/session` + `@conductable/provider-dsh`
 * (ADR-0005, directive §4, R08).
 *
 * Boots sequential pinned DSH 0.4.1-alpha.1 processes against one isolated `DSH_HOME`:
 * 1. Clean shutdown & reboot (asserting graceful first-signal exit 0): managed + adopted ownership
 *    and native IDs restored (not `'observed'`), same-`requestId` retries match every saved receipt
 *    field (`replayed: true`) with zero second dispatch.
 * 2. Real `SIGKILL` crash injection (asserting `signal === 'SIGKILL'` and pre-kill persisted
 *    `command_ledger.state`): between reservation & dispatch (`'reserved'`) and between dispatch &
 *    settlement (`'dispatched'` with scripted LLM `stream()` held open); both recover as `in-doubt`
 *    with exact receipt replay, zero additional LLM calls vs pre-kill baseline, plus same-process
 *    provider reload coverage for subscriber `request.closed` (`expired`) delivery.
 * 3. Profile-local `session.sqlite` (0600), `owner.secret` (0600), and verified pre-migration backup
 *    under the isolated `DSH_HOME`.
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SESSION_MIGRATIONS,
  SqliteSessionRepository,
  verifySqliteIntegrity,
} from '../../../packages/session/src/index.js'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
  type ShutdownResult,
} from '../../integration/support/index.js'
import {
  HOST_RESTART_PLUGINS,
  inspectProfileSessionStorage,
  killHostWithSigkill,
  waitForHostRestartEvent,
  writeHostRestartPatch,
} from '../support/index.js'

const DRIVER_PLUGIN = resolve(import.meta.dirname, 'session-restart-plugin.mjs')

function assertGracefulShutdown(res: ShutdownResult, label: string): void {
  expect(res.phase, `${label} must exit on first signal, not already-exited/escalated`).toBe('first-signal')
  expect(res.exitCode, `${label} exitCode`).toBe(0)
  expect(res.signal, `${label} signal`).toBeNull()
}

function assertSigkillTermination(res: ShutdownResult, label: string): void {
  expect(res.signal, `${label} must terminate via SIGKILL`).toBe('SIGKILL')
}

function readPersistedLedgerState(dbFile: string, requestId: string): string | undefined {
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    const row = db
      .prepare('SELECT state FROM command_ledger WHERE request_id = ?')
      .get(requestId) as { state?: string } | undefined
    return row?.state
  } finally {
    db.close()
  }
}

describe('Real-DSH-host session restart & SIGKILL crash recovery (@conductable/session + @conductable/provider-dsh)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('restores managed/adopted ownership on clean restart, recovers SIGKILL crashes as IN_DOUBT, and keeps profile-local SQLite + pre-migration backup', async () => {
    expect(getDshVersion()).toBe('0.4.1-alpha.1')
    const host = await createIsolatedDshHost({ prefix: 'session-restart', profile: 'web' })
    hosts.push(host)

    const patchFile = writeHostRestartPatch(host.homeDir, [
      { id: 'conductable-session', name: HOST_RESTART_PLUGINS.session },
      {
        id: 'conductable-provider-dsh',
        name: HOST_RESTART_PLUGINS.providerDsh,
        config: { defaultLlmProvider: 'probe', defaultLlmModel: 'sr-scripted-1' },
      },
      { id: 'conductable-session-restart-driver', name: DRIVER_PLUGIN },
    ])
    const statePath = join(host.homeDir, 'sr-state.json')

    // (1) Clean shutdown & reboot: create managed + adopt observed + send, then reboot cleanly.
    const trace1 = join(host.homeDir, 'boot1-clean.jsonl')
    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'clean-boot1', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace1 },
    })
    const b1Events = await waitForHostRestartEvent(trace1, 'clean-boot1-ready', 25_000)
    expect(b1Events.find(e => e.event === 'probe/error')).toBeUndefined()
    assertGracefulShutdown(await boot1.shutdown(), 'boot1')

    const trace2 = join(host.homeDir, 'boot2-clean.jsonl')
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'clean-boot2', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace2 },
    })
    const b2Events = await waitForHostRestartEvent(trace2, 'clean-boot2-done', 25_000)
    expect(b2Events.find(e => e.event === 'probe/error')).toBeUndefined()
    const b2Done = b2Events.find(e => e.event === 'clean-boot2-done')
    expect(b2Done?.status, JSON.stringify(b2Done)).toBe('PASS')
    expect(b2Done?.ownershipRestored).toBe(true)
    expect(b2Done?.replayOk).toBe(true)
    assertGracefulShutdown(await boot2.shutdown(), 'boot2')

    const storageLive = inspectProfileSessionStorage(host.homeDir, 'web')
    expect(storageLive.dbExists).toBe(true)

    // (2a) SIGKILL between reservation and dispatch: verify persisted SQLite state === 'reserved' BEFORE kill.
    const trace3 = join(host.homeDir, 'boot3-kill-reserved.jsonl')
    const boot3 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'sigkill-reserved', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace3 },
    })
    const b3Events = await waitForHostRestartEvent(trace3, 'ready-for-sigkill-reserved', 25_000)
    expect(b3Events.find(e => e.event === 'probe/error')).toBeUndefined()
    expect(readPersistedLedgerState(storageLive.dbFile, 'sr-kill-reserved')).toBe('reserved')
    assertSigkillTermination(await killHostWithSigkill(boot3), 'boot3')

    // (2b) SIGKILL between dispatch and settlement: require BOTH ready-for-sigkill-dispatched AND stream-holding-for-sigkill
    // plus persisted SQLite state === 'dispatched' BEFORE kill, and capture pre-kill llmCalls baseline.
    const trace4 = join(host.homeDir, 'boot4-kill-dispatched.jsonl')
    const boot4 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'sigkill-dispatched', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace4 },
    })
    const b4EventsReady = await waitForHostRestartEvent(trace4, 'ready-for-sigkill-dispatched', 25_000)
    expect(b4EventsReady.find(e => e.event === 'probe/error')).toBeUndefined()
    const b4EventsStream = await waitForHostRestartEvent(trace4, 'stream-holding-for-sigkill', 25_000)
    expect(b4EventsStream.find(e => e.event === 'probe/error')).toBeUndefined()
    expect(readPersistedLedgerState(storageLive.dbFile, 'sr-kill-dispatched')).toBe('dispatched')
    const preKillLlmCalls = (JSON.parse(readFileSync(statePath, 'utf8')) as { llmCalls: number }).llmCalls
    expect(preKillLlmCalls).toBeGreaterThan(0)
    assertSigkillTermination(await killHostWithSigkill(boot4), 'boot4')

    // (2c) Reboot after both SIGKILL crashes: verify IN_DOUBT, exact receipt replay, zero extra LLM calls vs pre-kill baseline,
    // plus same-process reload subscriber expiry notification.
    const trace5 = join(host.homeDir, 'boot5-verify.jsonl')
    const boot5 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_SR_PHASE: 'sigkill-verify',
        CONDUCTABLE_SR_STATE: statePath,
        CONDUCTABLE_SR_TRACE: trace5,
        CONDUCTABLE_SR_EXPECTED_LLM_CALLS: String(preKillLlmCalls),
      },
    })
    const b5Events = await waitForHostRestartEvent(trace5, 'sigkill-verify-done', 25_000)
    expect(b5Events.find(e => e.event === 'probe/error')).toBeUndefined()
    const b5Done = b5Events.find(e => e.event === 'sigkill-verify-done')
    expect(b5Done?.status, JSON.stringify(b5Done)).toBe('PASS')
    assertGracefulShutdown(await boot5.shutdown(), 'boot5')

    // (3) Verify profile-local SQLite DB + owner.secret (0600) and pre-migration backup under isolated DSH_HOME.
    const storageBefore = inspectProfileSessionStorage(host.homeDir, 'web')
    expect(storageBefore.dbExists).toBe(true)
    expect(storageBefore.secretExists).toBe(true)
    expect(storageBefore.dbMode).toBe(0o600)
    expect(storageBefore.secretMode).toBe(0o600)

    const preMigRepo = new SqliteSessionRepository({
      dbPath: storageBefore.dbFile,
      backupDir: storageBefore.backupDir,
      migrations: [
        ...SESSION_MIGRATIONS,
        { version: 2, up: db => { db.exec('CREATE TABLE IF NOT EXISTS session_host_mig_check (id INTEGER PRIMARY KEY) STRICT') } },
      ],
    })
    const backupPath = preMigRepo.lastMigrationBackupPath
    preMigRepo.close()
    expect(backupPath).toBeDefined()
    if (backupPath) verifySqliteIntegrity(backupPath)

    const storageAfter = inspectProfileSessionStorage(host.homeDir, 'web')
    expect(storageAfter.backupFiles.length).toBeGreaterThanOrEqual(1)
  }, 150_000)
})
