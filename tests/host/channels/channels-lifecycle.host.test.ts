/**
 * Real-DSH-host lifecycle, restart SQLite continuity, and canary secret-isolation gate for
 * `@conductable/channel-telegram` and `@conductable/channel-discord` (ADR-0013 §5, R06, R08).
 *
 * Boots the unmodified pinned DSH 0.4.1-alpha.1 host twice over the same isolated `DSH_HOME`:
 * 1. Boot 1 activates `@conductable/session`, `@conductable/organization`, `@conductable/messaging`,
 *    `@conductable/channel-telegram`, `@conductable/channel-discord`, and the driver plugin; settles
 *    mixed `delivered` + `in_doubt` batches whose upstream errors echo canary bot tokens & webhook
 *    secrets, and dispatches inbound events.
 * 2. Boot 2 restarts DSH over the same `DSH_HOME` and verifies persisted SQLite correlations
 *    (both `delivered` and redacted `in_doubt`), cursors, and inbound deduplication survive restart.
 * 3. Scans every trace record and every file under the isolated `DSH_HOME` (including both
 *    `channel.sqlite` DBs, `organization.sqlite`, `messaging.sqlite`, `session.sqlite`, and logs)
 *    for raw, base64 (all 3 alignments), base64url, hex, and URL-encoded forms of the canary secrets.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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
  throw new Error(`Timed out waiting for channel host driver (${expectedPhase}) at ${tracePath}`)
}

describe('Real-DSH-host channels lifecycle, restart continuity, and canary secret isolation (ADR-0013)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()!.cleanup()
    }
  })

  it('loads channel-telegram & channel-discord in real DSH host, preserves SQLite state across restart, and leaks zero canary secrets', async () => {
    const tgCanary = `TG_HOST_CANARY_${randomBytes(12).toString('hex')}`
    const tgWebhookCanary = `TG_WH_CANARY_${randomBytes(12).toString('hex')}`
    const dcCanary = `DC_HOST_CANARY_${randomBytes(12).toString('hex')}`

    // Boot 1: create isolated DSH_HOME, plant mode-0600 owner.secret, and run initial deliveries + inbound events.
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

    const boot1Err = boot1Records.find(r => r['event'] === 'probe/error' && r['phase'] === 'boot1')
    expect(boot1Err, `boot1 error: ${JSON.stringify(boot1Err)}`).toBeUndefined()
    const boot1Done = boot1Records.find(r => r['event'] === 'probe/done' && r['phase'] === 'boot1')!
    expect(boot1Done['tgCursor']).toBe(501)
    expect(boot1Done['dcCursor']).toBe(601)
    expect(boot1Done['tgIn']).toEqual({ kind: 'dispatched', requestId: 'ch:tg:501' })
    expect(boot1Done['dcIn']).toEqual({ kind: 'dispatched', requestId: 'ch:dc:host_dc_in_1' })

    // Boot 2: restart unmodified DSH over the SAME isolated DSH_HOME!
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

    const boot2Err = boot2Records.find(r => r['event'] === 'probe/error' && r['phase'] === 'boot2')
    expect(boot2Err, `boot2 error: ${JSON.stringify(boot2Err)}`).toBeUndefined()
    const boot2Done = boot2Records.find(r => r['event'] === 'probe/done' && r['phase'] === 'boot2')!

    expect(boot2Done['tgRec1']).toEqual({ kind: 'delivered', externalReceiptId: 'host_tg_msg_1' })
    expect((boot2Done['tgRec2'] as { kind: string; reason: string }).kind).toBe('in_doubt')
    expect((boot2Done['tgRec2'] as { kind: string; reason: string }).reason).toContain('[REDACTED]')
    expect(boot2Done['dcRec1']).toEqual({ kind: 'delivered', externalReceiptId: 'host_dc_msg_1' })
    expect((boot2Done['dcRec2'] as { kind: string; reason: string }).kind).toBe('in_doubt')
    expect((boot2Done['dcRec2'] as { kind: string; reason: string }).reason).toContain('[REDACTED]')
    expect(boot2Done['tgDup']).toEqual({ kind: 'duplicate', eventId: 'upd:501' })
    expect(boot2Done['dcDup']).toEqual({ kind: 'duplicate', eventId: 'msg:host_dc_in_1' })
    expect(boot2Done['tgCursor']).toBe(501)
    expect(boot2Done['dcCursor']).toBe(601)

    // Canary scan across every trace record and every file under the isolated DSH_HOME (excluding owner.secret itself).
    const allCanaryForms = [
      ...expandCanaryForms('ownerSecret', ownerCanary),
      ...expandCanaryForms('tgCanary', tgCanary),
      ...expandCanaryForms('tgWebhookCanary', tgWebhookCanary),
      ...expandCanaryForms('dcCanary', dcCanary),
    ]
    const diskScan = walkAndScanDirectory(host.homeDir, [ownerSecretPath], allCanaryForms)
    expect(diskScan.scannedFiles.some(f => f.endsWith('conductable-channel-telegram/channel.sqlite'))).toBe(true)
    expect(diskScan.scannedFiles.some(f => f.endsWith('conductable-channel-discord/channel.sqlite'))).toBe(true)

    const hits: CanaryHit[] = [
      ...scanValueForCanaries('trace:channels-host', boot2Records, allCanaryForms),
      ...diskScan.hits,
    ]
    assertNoCanaryHits(hits)
  }, 120_000)
})
