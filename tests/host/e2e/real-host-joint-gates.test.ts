/**
 * Real-DSH-host M2 joint gates (`tests/host/e2e/`).
 *
 * Boots the unmodified pinned DSH 0.4.1-alpha.1 host with the real built `@conductable/session`
 * (SQLite), `@conductable/organization` (SQLite), `@conductable/messaging` (SQLite + worker),
 * `@conductable/agent-tools`, and `@conductable/provider-dsh` (scripted model `host-e2e-scripted-1`),
 * verifying:
 *   1. Provider event isolation (provider A cannot spoof real DSH provider B's session or settle B's command)
 *   2. Real-process crash recovery (`in-doubt` / `IN_DOUBT`, zero blind resend, ownership restored across restart)
 *   3. Message batch reconciliation after lost receipt + host-derived hop-limit loop suppression
 *
 * Run via: `pnpm test:host tests/host/e2e/real-host-joint-gates.test.ts` (uses machine-wide host lock).
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import {
  HOST_E2E_MODULE_URLS,
  waitForHostE2eEvent,
  writeHostE2ePatchFile,
} from './host-e2e-support.js'

function baseModuleEnv(): Record<string, string> {
  return {
    CONDUCTABLE_MOD_SESSION: HOST_E2E_MODULE_URLS.session,
    CONDUCTABLE_MOD_ORG: HOST_E2E_MODULE_URLS.organization,
    CONDUCTABLE_MOD_MSG: HOST_E2E_MODULE_URLS.messaging,
    CONDUCTABLE_MOD_TOOLS: HOST_E2E_MODULE_URLS.agentTools,
    CONDUCTABLE_MOD_PROVIDER_DSH: HOST_E2E_MODULE_URLS.providerDsh,
  }
}

describe('Real-DSH-host M2 joint gates (tests/host/e2e/)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('isolates provider A events from real DSH provider B sessions and commands on the real host', async () => {
    const host = await createIsolatedDshHost({ prefix: 'host-e2e-iso', profile: 'web' })
    hosts.push(host)

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const tracePath = join(host.homeDir, 'iso.jsonl')
    const proc = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'isolation',
        CONDUCTABLE_HOST_E2E_TRACE: tracePath,
      },
    })

    try {
      const events = await waitForHostE2eEvent(tracePath, 'probe/done', 30_000)
      expect(events.find(e => e.event === 'probe/error')).toBeUndefined()
      const summary = events.find(e => e.event === 'isolation/summary')
      expect(summary).toBeDefined()
      expect(summary?.['title']).toBe('Real DSH Session B')
      expect(summary?.['lifecycle']).toBe('live')
      expect(summary?.['ownership']).toBe('managed')
      expect(summary?.['pendingCount']).toBe(0)
      expect(summary?.['sendState']).toBe('completed')
    } finally {
      await proc.shutdown()
    }
  }, 90_000)

  it('recovers unsettled session and messaging IN_DOUBT across real DSH process restart with zero blind resend', async () => {
    const host = await createIsolatedDshHost({ prefix: 'host-e2e-crash', profile: 'web' })
    hosts.push(host)

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const statePath = join(host.homeDir, 'crash-state.json')
    const trace1Path = join(host.homeDir, 'crash-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'crash-boot2.jsonl')

    // Boot 1: persist unsettled session command + IN_DOUBT messaging delivery, then stop DSH process.
    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'crash-boot1',
        CONDUCTABLE_HOST_E2E_TRACE: trace1Path,
        CONDUCTABLE_HOST_E2E_STATE: statePath,
      },
    })
    const boot1Events = await waitForHostE2eEvent(trace1Path, 'crash/boot1-ready', 30_000)
    expect(boot1Events.find(e => e.event === 'probe/error')).toBeUndefined()
    await boot1.shutdown()

    // Boot 2: fresh real DSH host process over the exact same SQLite databases.
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'crash-boot2',
        CONDUCTABLE_HOST_E2E_TRACE: trace2Path,
        CONDUCTABLE_HOST_E2E_STATE: statePath,
      },
    })
    try {
      const boot2Events = await waitForHostE2eEvent(trace2Path, 'probe/done', 30_000)
      expect(boot2Events.find(e => e.event === 'probe/error')).toBeUndefined()
      const summary = boot2Events.find(e => e.event === 'crash/boot2-summary')
      expect(summary).toBeDefined()
      // Session ledger recovered from SQLite BEFORE provider re-registration.
      expect(summary?.['recoveredStateBeforeReg']).toBe('in-doubt')
      expect(summary?.['restoredOwnership']).toBe('managed')
      expect(summary?.['replayedSendState']).toBe('in-doubt')
      expect(summary?.['replayedSendFlag']).toBe(true)
      expect(summary?.['sessionEffects']).toBe(1)
      // Messaging IN_DOUBT persisted across real process restart, never resent, reconciled to delivered.
      expect(summary?.['deliveryStateBeforeReconcile']).toBe('IN_DOUBT')
      expect(summary?.['deliveryStateAfterReconcile']).toBe('delivered')
      expect(summary?.['boot2DeliverCalls']).toBe(0)
      expect(summary?.['msgEffects']).toBe(1)
      expect(summary?.['reconciledIds']).toHaveLength(1)
    } finally {
      await boot2.shutdown()
    }
  }, 120_000)

  it('reconciles lost batch member receipts without duplicate send and suppresses ping-pong loops on the real host', async () => {
    const host = await createIsolatedDshHost({ prefix: 'host-e2e-loops', profile: 'web' })
    hosts.push(host)

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const tracePath = join(host.homeDir, 'loops.jsonl')
    const proc = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'messaging-loops',
        CONDUCTABLE_HOST_E2E_TRACE: tracePath,
      },
    })

    try {
      const events = await waitForHostE2eEvent(tracePath, 'probe/done', 30_000)
      expect(events.find(e => e.event === 'probe/error')).toBeUndefined()
      const summary = events.find(e => e.event === 'loops/summary')
      expect(summary).toBeDefined()
      expect(summary?.['batchDeliverCallCount']).toBe(1)
      expect(summary?.['reconciledIds']).toEqual([summary?.['b2DeliveryId']])
      expect(summary?.['b2ExternalReceiptId']).toBe(`ext-reconciled-${String(summary?.['b2DeliveryId'])}`)
      expect(summary?.['hopCounts']).toEqual([0, 1, 2])
      expect(summary?.['h3State']).toBe('dead_letter')
    } finally {
      await proc.shutdown()
    }
  }, 90_000)
})
