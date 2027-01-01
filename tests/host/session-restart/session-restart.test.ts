/**
 * Real-DSH-host restart & SIGKILL crash-injection test for `@conductable/session` + `@conductable/provider-dsh`
 * (ADR-0005, directive §4, R08).
 *
 * Boots sequential pinned DSH 0.4.1-alpha.1 processes against one isolated `DSH_HOME`:
 * 1. Clean shutdown & reboot: managed + adopted ownership and native IDs restored (not `'observed'`),
 *    same-`requestId` retry returns stored receipt (`replayed: true`) with zero second dispatch.
 * 2. Real `SIGKILL` crash injection between reservation & dispatch and between dispatch & settlement:
 *    both recover as `in-doubt` with zero blind resend and subscriber expiry notifications.
 * 3. Profile-local `session.sqlite` (0600), `owner.secret` (0600), and verified pre-migration backup
 *    under the isolated `DSH_HOME`.
 */
import { join, resolve } from 'node:path'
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
} from '../../integration/support/index.js'
import {
  HOST_RESTART_PLUGINS,
  inspectProfileSessionStorage,
  killHostWithSigkill,
  waitForHostRestartEvent,
  writeHostRestartPatch,
} from '../support/index.js'

const DRIVER_PLUGIN = resolve(import.meta.dirname, 'session-restart-plugin.mjs')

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
    await boot1.shutdown()

    const trace2 = join(host.homeDir, 'boot2-clean.jsonl')
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'clean-boot2', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace2 },
    })
    const b2Events = await waitForHostRestartEvent(trace2, 'clean-boot2-done', 25_000)
    expect(b2Events.find(e => e.event === 'probe/error')).toBeUndefined()
    const b2Done = b2Events.find(e => e.event === 'clean-boot2-done')
    expect(b2Done?.status).toBe('PASS')
    expect(b2Done?.ownershipRestored).toBe(true)
    expect(b2Done?.replayOk).toBe(true)
    await boot2.shutdown()

    // (2a) SIGKILL between reservation and dispatch.
    const trace3 = join(host.homeDir, 'boot3-kill-reserved.jsonl')
    const boot3 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'sigkill-reserved', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace3 },
    })
    const b3Events = await waitForHostRestartEvent(trace3, 'ready-for-sigkill-reserved', 25_000)
    expect(b3Events.find(e => e.event === 'probe/error')).toBeUndefined()
    await killHostWithSigkill(boot3)

    // (2b) SIGKILL between dispatch and settlement (mid-approval on real dsh:local).
    const trace4 = join(host.homeDir, 'boot4-kill-dispatched.jsonl')
    const boot4 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'sigkill-dispatched', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace4 },
    })
    const b4Events = await waitForHostRestartEvent(trace4, 'ready-for-sigkill-dispatched', 25_000)
    expect(b4Events.find(e => e.event === 'probe/error')).toBeUndefined()
    await killHostWithSigkill(boot4)

    // (2c) Reboot after both SIGKILL crashes: verify IN_DOUBT, no blind resend, and subscriber expiry notification.
    const trace5 = join(host.homeDir, 'boot5-verify.jsonl')
    const boot5 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: { CONDUCTABLE_SR_PHASE: 'sigkill-verify', CONDUCTABLE_SR_STATE: statePath, CONDUCTABLE_SR_TRACE: trace5 },
    })
    const b5Events = await waitForHostRestartEvent(trace5, 'sigkill-verify-done', 25_000)
    expect(b5Events.find(e => e.event === 'probe/error')).toBeUndefined()
    const b5Done = b5Events.find(e => e.event === 'sigkill-verify-done')
    expect(b5Done?.status, JSON.stringify(b5Done)).toBe('PASS')
    await boot5.shutdown()

    // (3) Verify profile-local SQLite DB + owner.secret (0600) and pre-migration backup under isolated DSH_HOME.
    const storageBefore = inspectProfileSessionStorage(host.homeDir, 'web')
    expect(storageBefore.dbExists).toBe(true)
    expect(storageBefore.secretExists).toBe(true)
    expect(storageBefore.dbMode).toBe(0o600)
    expect(storageBefore.secretMode).toBe(0o600)

    // Exercise pre-migration backup creation in the profile backup directory on the real host DB.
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
