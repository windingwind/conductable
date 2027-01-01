/**
 * Real-DSH-host lifecycle, restart cursor safety, idempotent replay, and canary secret-isolation
 * gate for `@conductable/channel-telegram` and `@conductable/channel-discord` (ADR-0013 §5, R06, R08).
 *
 * Boots the unmodified pinned DSH 0.4.1-alpha.1 host twice over the same isolated `DSH_HOME`:
 * 1. Boot 1 activates `@conductable/session`, `@conductable/organization`, `@conductable/messaging`,
 *    `@conductable/channel-telegram`, `@conductable/channel-discord`, and the driver plugin;
 *    proves both host-installed channel plugins actually registered their ingress verifiers and
 *    endpoint transports (removing either plugin from the host patch fails the test); rejects bad
 *    webhook secrets before dedupe/cursor; settles mixed `delivered` + `in_doubt` batches with
 *    canary-bearing errors; and leaves an unsettled lower event (`502` / `602`) behind a later
 *    success (`503` / `603`).
 * 2. Boot 2 restarts DSH over the same `DSH_HOME` and verifies persisted SQLite correlations,
 *    cursors stay at `501` / `601` (not `503` / `603`), retrying `502` / `602` advances cursors to
 *    `503` / `603`, replaying `501`/`503`/`601`/`603` returns `duplicate`, and replaying an event
 *    after messaging commit without local dedupe produces exactly one durable inbox message.
 * 3. Runs the canary scan FIRST across every trace record and every file under `DSH_HOME`
 *    (excluding `owner.secret` itself) before asserting diagnostics so no canary can ever be echoed.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import {
  assertNoCanaryHits,
  expandCanaryForms,
  scanValueForCanaries,
  walkAndScanDirectory,
  type CanaryHit,
} from '../credentials/canary-scanner.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PLUGIN_PATHS = {
  session: resolve(REPO_ROOT, 'packages/session/lib/index.js'),
  org: resolve(REPO_ROOT, 'packages/organization/lib/index.js'),
  msg: resolve(REPO_ROOT, 'packages/messaging/lib/index.js'),
  tg: resolve(REPO_ROOT, 'packages/channel-telegram/lib/index.js'),
  dc: resolve(REPO_ROOT, 'packages/channel-discord/lib/index.js'),
  driver: resolve(import.meta.dirname, 'channel-host-driver.mjs'),
} as const

function writeChannelHostPatch(homeDir: string): string {
  const patchPath = join(homeDir, 'channels-host-patch.yml')
  const content = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(PLUGIN_PATHS.session)}`,
    '    - id: conductable-organization',
    `      name: ${JSON.stringify(PLUGIN_PATHS.org)}`,
    '    - id: conductable-messaging',
    `      name: ${JSON.stringify(PLUGIN_PATHS.msg)}`,
    '    - id: conductable-channel-telegram',
    `      name: ${JSON.stringify(PLUGIN_PATHS.tg)}`,
    '    - id: conductable-channel-discord',
    `      name: ${JSON.stringify(PLUGIN_PATHS.dc)}`,
    '    - id: conductable-channels-host-driver',
    `      name: ${JSON.stringify(PLUGIN_PATHS.driver)}`,
    '',
  ].join('\n')
  writeFileSync(patchPath, content, 'utf8')
  return patchPath
}

async function waitForDriverDone(
  tracePath: string,
  expectedPhase: string,
  timeoutMs = 35_000,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const records = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter(l => l.trim().length > 0)
        .map(l => JSON.parse(l) as Record<string, unknown>)
      const done = records.find(
        r => (r['event'] === 'probe/done' || r['event'] === 'probe/error') && r['phase'] === expectedPhase,
      )
      if (done) return records
    }
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for channel host driver (${expectedPhase})`)
}

describe('Real-DSH-host channels lifecycle, restart cursor safety, and canary secret isolation (ADR-0013)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()!.cleanup()
    }
  })

  it('verifies host-installed channel plugins, restart cursor watermark & idempotent replay, and leaks zero canary secrets', async () => {
    const tgCanary = `TG_HOST_CANARY_${randomBytes(12).toString('hex')}`
    const tgWebhookCanary = `TG_WH_CANARY_${randomBytes(12).toString('hex')}`
    const dcCanary = `DC_HOST_CANARY_${randomBytes(12).toString('hex')}`

    const host = await createIsolatedDshHost({ prefix: 'channels-host-w2', profile: 'web' })
    hosts.push(host)
    const ownerCanary = `conductable-ch-owner-${randomBytes(12).toString('hex')}`
    const ownerSecretDir = join(host.homeDir, 'data', 'profiles', 'web', 'conductable-session')
    mkdirSync(ownerSecretDir, { recursive: true, mode: 0o700 })
    const ownerSecretPath = join(ownerSecretDir, 'owner.secret')
    writeFileSync(ownerSecretPath, `${ownerCanary}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(ownerSecretPath, 0o600)
    const patchPath = writeChannelHostPatch(host.homeDir)
    const tracePath = join(host.homeDir, 'channels-host-trace.jsonl')

    const boot1 = await host.boot({
      patches: [patchPath],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_CHANNELS_HOST_TRACE: tracePath,
        CONDUCTABLE_CHANNELS_HOST_PHASE: 'boot1',
        CONDUCTABLE_HOST_TG_CANARY: tgCanary,
        CONDUCTABLE_HOST_TG_WEBHOOK_CANARY: tgWebhookCanary,
        CONDUCTABLE_HOST_DC_CANARY: dcCanary,
      },
    })

    const boot1Records = await waitForDriverDone(tracePath, 'boot1')
    await boot1.shutdown()

    const boot2 = await host.boot({
      patches: [patchPath],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_CHANNELS_HOST_TRACE: tracePath,
        CONDUCTABLE_CHANNELS_HOST_PHASE: 'boot2',
        CONDUCTABLE_HOST_TG_CANARY: tgCanary,
        CONDUCTABLE_HOST_TG_WEBHOOK_CANARY: tgWebhookCanary,
        CONDUCTABLE_HOST_DC_CANARY: dcCanary,
      },
    })

    const boot2Records = await waitForDriverDone(tracePath, 'boot2')
    await boot2.shutdown()

    // Minor: Run canary scan FIRST before asserting diagnostics so no canary can ever be echoed.
    const allCanaryForms = [
      ...expandCanaryForms('ownerSecret', ownerCanary),
      ...expandCanaryForms('tgCanary', tgCanary),
      ...expandCanaryForms('tgWebhookCanary', tgWebhookCanary),
      ...expandCanaryForms('dcCanary', dcCanary),
    ]
    const diskScan = walkAndScanDirectory(host.homeDir, [ownerSecretPath], allCanaryForms)
    const hits: CanaryHit[] = [
      ...scanValueForCanaries('trace:channels-host', boot2Records, allCanaryForms),
      ...diskScan.hits,
    ]
    assertNoCanaryHits(hits)

    expect(diskScan.scannedFiles.some(f => f.endsWith('conductable-channel-telegram/channel.sqlite'))).toBe(true)
    expect(diskScan.scannedFiles.some(f => f.endsWith('conductable-channel-discord/channel.sqlite'))).toBe(true)

    const boot1Err = boot1Records.find(r => r['event'] === 'probe/error' && r['phase'] === 'boot1')
    expect(boot1Err, `boot1 error code: ${String(boot1Err?.['errorCode'] ?? '')}`).toBeUndefined()
    const boot1Done = boot1Records.find(r => r['event'] === 'probe/done' && r['phase'] === 'boot1')!
    expect(boot1Done['hostPluginsVerified']).toBe(true)
    expect((boot1Done['tgBadSecret'] as { kind: string; code: string }).kind).toBe('rejected')
    expect((boot1Done['tgBadSecret'] as { kind: string; code: string }).code).toBe('FORBIDDEN')
    expect(boot1Done['tgIn']).toEqual({ kind: 'dispatched', requestId: 'ch:tg:501' })
    expect(boot1Done['dcIn']).toEqual({ kind: 'dispatched', requestId: 'ch:dc:host_dc_in_1' })
    expect(boot1Done['tgIn503']).toEqual({ kind: 'dispatched', requestId: 'ch:tg:503' })
    expect(boot1Done['dcIn603']).toEqual({ kind: 'dispatched', requestId: 'ch:dc:host_dc_in_603' })
    // Cursor MUST stay at 501/601 while 502/602 remain unresolved, even after 503/603 succeed!
    expect(boot1Done['tgCursor']).toBe(501)
    expect(boot1Done['dcCursor']).toBe(601)
    expect(boot1Done['caughtSafe']).toBe(true)

    const boot2Err = boot2Records.find(r => r['event'] === 'probe/error' && r['phase'] === 'boot2')
    expect(boot2Err, `boot2 error code: ${String(boot2Err?.['errorCode'] ?? '')}`).toBeUndefined()
    const boot2Done = boot2Records.find(r => r['event'] === 'probe/done' && r['phase'] === 'boot2')!
    expect(boot2Done['hostPluginsVerified']).toBe(true)
    expect(boot2Done['tgCursorBeforeRetry']).toBe(501)
    expect(boot2Done['dcCursorBeforeRetry']).toBe(601)
    expect(boot2Done['tgRec1']).toEqual({ kind: 'delivered', externalReceiptId: 'host_tg_msg_1' })
    expect((boot2Done['tgRec2'] as { kind: string; reason: string }).kind).toBe('in_doubt')
    expect((boot2Done['tgRec2'] as { kind: string; reason: string }).reason).toContain('[REDACTED]')
    expect(boot2Done['dcRec1']).toEqual({ kind: 'delivered', externalReceiptId: 'host_dc_msg_1' })
    expect((boot2Done['dcRec2'] as { kind: string; reason: string }).kind).toBe('in_doubt')
    expect((boot2Done['dcRec2'] as { kind: string; reason: string }).reason).toContain('[REDACTED]')
    expect(boot2Done['tgRetry502']).toEqual({ kind: 'dispatched', requestId: 'ch:tg:502' })
    expect(boot2Done['dcRetry602']).toEqual({ kind: 'dispatched', requestId: 'ch:dc:host_dc_gap_602' })
    expect(boot2Done['tgCursorAfterRetry']).toBe(503)
    expect(boot2Done['dcCursorAfterRetry']).toBe(603)
    expect(boot2Done['tgDup501']).toEqual({ kind: 'duplicate', eventId: 'upd:501' })
    expect(boot2Done['tgDup503']).toEqual({ kind: 'duplicate', eventId: 'upd:503' })
    expect(boot2Done['dcDup601']).toEqual({ kind: 'duplicate', eventId: 'msg:host_dc_in_1' })
    expect(boot2Done['dcDup603']).toEqual({ kind: 'duplicate', eventId: 'msg:host_dc_in_603' })
    expect(boot2Done['tgIn599First']).toEqual({ kind: 'dispatched', requestId: 'ch:tg:599' })
    expect(boot2Done['tgIn599Replay']).toEqual({ kind: 'dispatched', requestId: 'ch:tg:599' })

    // Verify messaging.sqlite has EXACTLY ONE durable message for 'idempotent 599' despite replay
    // from a fresh channel DB (simulating crash after messaging commit, before local dedupe commit).
    const msgDbPath = join(host.homeDir, 'data', 'profiles', 'web', 'conductable-messaging', 'messaging.sqlite')
    const msgDb = new DatabaseSync(msgDbPath, { readOnly: true })
    try {
      const row = msgDb
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE content_json LIKE '%idempotent 599%'")
        .get() as { c: number }
      expect(row.c).toBe(1)
    } finally {
      msgDb.close()
    }
  }, 120_000)
})
