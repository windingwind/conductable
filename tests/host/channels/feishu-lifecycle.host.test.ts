/**
 * Real-DSH-host lifecycle, restart SQLite correlation/cursor/dedupe continuity, and 4-secret
 * canary isolation gate for `@conductable/channel-feishu` (ADR-0013 §§A.4, A.5, A.7, R06, R08, D315).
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
  feishu: resolve(REPO_ROOT, 'packages/channel-feishu/lib/index.js'),
  driver: resolve(import.meta.dirname, 'feishu-host-driver.mjs'),
} as const

function writeFeishuHostPatch(homeDir: string): string {
  const patchPath = join(homeDir, 'feishu-host-patch.yml')
  const content = [
    '- insert:',
    '    - id: conductable-session',
    `      name: ${JSON.stringify(PLUGIN_PATHS.session)}`,
    '    - id: conductable-organization',
    `      name: ${JSON.stringify(PLUGIN_PATHS.org)}`,
    '    - id: conductable-messaging',
    `      name: ${JSON.stringify(PLUGIN_PATHS.msg)}`,
    '    - id: conductable-channel-feishu',
    `      name: ${JSON.stringify(PLUGIN_PATHS.feishu)}`,
    '    - id: conductable-feishu-host-driver',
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
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const done = records.find(
        (r) => (r['event'] === 'probe/done' || r['event'] === 'probe/error') && r['phase'] === expectedPhase,
      )
      if (done) return records
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for Feishu host driver (${expectedPhase})`)
}

describe('Real-DSH-host @conductable/channel-feishu lifecycle, restart continuity, and 4-secret canary isolation (ADR-0013 §A.7)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      await hosts.pop()!.cleanup()
    }
  })

  it('activates @conductable/channel-feishu on pinned DSH, preserves restart correlations/cursors, and leaks zero of 4 secrets', async () => {
    const appSecretCanary = `FS_HOST_AS_${randomBytes(12).toString('hex')}`
    const verifyTokCanary = `FS_HOST_VT_${randomBytes(12).toString('hex')}`
    const encryptKeyCanary = `FS_HOST_EK_${randomBytes(12).toString('hex')}`
    const tenantTokCanary = `FS_HOST_TT_${randomBytes(12).toString('hex')}`

    const host = await createIsolatedDshHost({ prefix: 'feishu-host-w2', profile: 'web' })
    hosts.push(host)

    const ownerCanary = `conductable-fs-owner-${randomBytes(12).toString('hex')}`
    const ownerSecretDir = join(host.homeDir, 'data', 'profiles', 'web', 'conductable-session')
    mkdirSync(ownerSecretDir, { recursive: true, mode: 0o700 })
    const ownerSecretPath = join(ownerSecretDir, 'owner.secret')
    writeFileSync(ownerSecretPath, `${ownerCanary}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(ownerSecretPath, 0o600)

    const patchPath = writeFeishuHostPatch(host.homeDir)
    const tracePath = join(host.homeDir, 'feishu-host-trace.jsonl')

    const commonEnv = {
      CONDUCTABLE_FEISHU_HOST_TRACE: tracePath,
      CONDUCTABLE_HOST_FS_APP_SECRET: appSecretCanary,
      CONDUCTABLE_HOST_FS_VERIFY_TOKEN: verifyTokCanary,
      CONDUCTABLE_HOST_FS_ENCRYPT_KEY: encryptKeyCanary,
      CONDUCTABLE_HOST_FS_TENANT_TOKEN: tenantTokCanary,
    }

    const boot1 = await host.boot({
      patches: [patchPath],
      timeoutMs: 45_000,
      extraEnv: { ...commonEnv, CONDUCTABLE_FEISHU_HOST_PHASE: 'boot1' },
    })
    const trace1 = await waitForDriverDone(tracePath, 'boot1')
    await boot1.shutdown()

    const boot2 = await host.boot({
      patches: [patchPath],
      timeoutMs: 45_000,
      extraEnv: { ...commonEnv, CONDUCTABLE_FEISHU_HOST_PHASE: 'boot2' },
    })
    const trace2 = await waitForDriverDone(tracePath, 'boot2')
    await boot2.shutdown()

    // 1. Run 4-secret + owner canary scan FIRST across all traces and every file in DSH_HOME
    const forms = [
      ...expandCanaryForms('ownerSecret', ownerCanary),
      ...expandCanaryForms('feishuAppSecret', appSecretCanary),
      ...expandCanaryForms('feishuVerificationToken', verifyTokCanary),
      ...expandCanaryForms('feishuEncryptKey', encryptKeyCanary),
      ...expandCanaryForms('feishuTenantAccessToken', tenantTokCanary),
    ]
    const diskScan = walkAndScanDirectory(host.homeDir, [ownerSecretPath], forms)
    const hits: CanaryHit[] = [
      ...scanValueForCanaries('trace:feishu-host', trace2, forms),
      ...diskScan.hits,
    ]
    assertNoCanaryHits(hits)
    expect(diskScan.scannedFiles.some((f) => f.endsWith('conductable-channel-feishu/channel.sqlite'))).toBe(true)

    // 2. Assert boot1 and boot2 lifecycle, correlation, cursor watermark, and replay results
    const done1 = trace1.find((r) => r['event'] === 'probe/done' && r['phase'] === 'boot1')
    expect(done1).toBeDefined()
    expect(done1?.['badWebhookCode']).toBe('FORBIDDEN')
    expect(done1?.['deliveryKinds']).toEqual(['delivered', 'in_doubt'])
    expect(done1?.['r701Kind']).toBe('dispatched')
    expect(done1?.['r702Code']).toBe('UNAVAILABLE')
    expect(done1?.['r703Kind']).toBe('dispatched')
    expect(done1?.['cursorBoot1']).toBe(701)

    const done2 = trace2.find((r) => r['event'] === 'probe/done' && r['phase'] === 'boot2')
    expect(done2).toBeDefined()
    expect(done2?.['reconcileOkKind']).toBe('delivered')
    expect(done2?.['reconcileOkReceiptId']).toBe('om_host_00000001')
    expect(done2?.['reconcileCrossAppKind']).toBe('in_doubt')
    expect(done2?.['cursorBeforeRetry']).toBe(701)
    expect(done2?.['replay703Kind']).toBe('duplicate')
    expect(done2?.['retry702Kind']).toBe('dispatched')
    expect(done2?.['cursorAfterRetry']).toBe(703)
  }, 120_000)
})
