/**
 * Wave-2 real-DSH-host scenario drivers E01, E02, and M2-layer E05 (`tests/host/e2e/`, ADR-0008).
 *
 * Boots the unmodified pinned DSH 0.4.1-alpha.1 host with the real built `@conductable/session`,
 * `@conductable/organization`, `@conductable/messaging`, `@conductable/agent-tools`, and
 * `@conductable/provider-dsh` (scripted model `host-e2e-scripted-1`), exercises E01/E02/E05
 * scenarios end to end, and emits redacted `mode: 'scripted'` evidence manifests validated
 * through `tools/evidence-index`.
 *
 * Run via: `corepack pnpm@11.28.5 run test:host tests/host/e2e/e01-e02-e05.host.test.ts`
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { emitAndValidateHostScenarioEvidence } from './host-evidence.js'
import {
  HOST_E2E_MODULE_URLS,
  waitForHostE2eEvent,
  writeHostE2ePatchFile,
} from './host-e2e-support.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const HOST_COMMAND = 'corepack pnpm@11.28.5 run test:host tests/host/e2e/e01-e02-e05.host.test.ts'

function baseModuleEnv(): Record<string, string> {
  return {
    CONDUCTABLE_MOD_SESSION: HOST_E2E_MODULE_URLS.session,
    CONDUCTABLE_MOD_ORG: HOST_E2E_MODULE_URLS.organization,
    CONDUCTABLE_MOD_MSG: HOST_E2E_MODULE_URLS.messaging,
    CONDUCTABLE_MOD_TOOLS: HOST_E2E_MODULE_URLS.agentTools,
    CONDUCTABLE_MOD_PROVIDER_DSH: HOST_E2E_MODULE_URLS.providerDsh,
  }
}

function makeEvidenceTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

describe('Wave-2 real-DSH-host scenario drivers E01/E02/E05 (scripted tier, ADR-0008)', () => {
  const hosts: IsolatedDshHost[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('E01 (scripted host): isolates real DSH provider across companion unload/reload and validates evidence', async () => {
    const host = await createIsolatedDshHost({ prefix: 'w2-host-e01', profile: 'web' })
    hosts.push(host)
    const evidenceRoot = makeEvidenceTempDir('w2-host-e01-ev')
    tempDirs.push(evidenceRoot)

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const tracePath = join(host.homeDir, 'e01-host.jsonl')
    const proc = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'e01-host',
        CONDUCTABLE_HOST_E2E_TRACE: tracePath,
      },
    })

    try {
      const events = await waitForHostE2eEvent(tracePath, 'probe/done', 30_000)
      expect(events.find(e => e.event === 'probe/error')).toBeUndefined()
      const summary = events.find(e => e.event === 'e01/summary')
      expect(summary).toBeDefined()
      expect(summary?.['title']).toBe('E01 Real DSH Session')
      expect(summary?.['ownershipAfterUnload']).toBe('managed')
      expect(summary?.['ownershipAfterReload']).toBe('managed')
      expect(summary?.['lifecycleAfterReload']).toBe('live')
      expect(summary?.['companionUnavailableAfterUnload']).toBe(true)
      expect(summary?.['companionAvailableAfterReload']).toBe(true)
      expect(summary?.['sendAfterUnloadSettled']).toBe('completed')
      expect(summary?.['sendAfterReloadSettled']).toBe('completed')

      const ev = await emitAndValidateHostScenarioEvidence({
        requirement: 'R01',
        testId: 'E01',
        status: 'PASS',
        command: HOST_COMMAND,
        expected: {
          title: 'E01 Real DSH Session',
          ownershipAfterUnload: 'managed',
          ownershipAfterReload: 'managed',
          companionUnavailableAfterUnload: true,
          companionAvailableAfterReload: true,
        },
        actual: {
          title: summary?.['title'],
          ownershipAfterUnload: summary?.['ownershipAfterUnload'],
          ownershipAfterReload: summary?.['ownershipAfterReload'],
          companionUnavailableAfterUnload: summary?.['companionUnavailableAfterUnload'],
          companionAvailableAfterReload: summary?.['companionAvailableAfterReload'],
          sendAfterUnloadSettled: summary?.['sendAfterUnloadSettled'],
          sendAfterReloadSettled: summary?.['sendAfterReloadSettled'],
        },
        sideEffects: { realDshSessionCreated: 1, sendsAcrossReload: 2 },
        logs: ['[E01-host] real DSH session stayed managed and executable across companion unload/reload'],
        trace: events.map(e => ({ ...e })),
        notes: 'Real pinned DSH host scripted-model E01 run (not a live three-harness release-gate PASS; ADR-0008 §6).',
        evidenceRoot,
        caseSlug: 'e01-host-scripted',
      })
      expect(ev.manifest.mode).toBe('scripted')
    } finally {
      await proc.shutdown()
    }
  }, 90_000)

  it('E02 (scripted host): drives forward/reverse agent-tools ring, batch reconciliation, and linked-reply hop suppression', async () => {
    const host = await createIsolatedDshHost({ prefix: 'w2-host-e02', profile: 'web' })
    hosts.push(host)
    const evidenceRoot = makeEvidenceTempDir('w2-host-e02-ev')
    tempDirs.push(evidenceRoot)

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const tracePath = join(host.homeDir, 'e02-host.jsonl')
    const proc = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'e02-host',
        CONDUCTABLE_HOST_E2E_TRACE: tracePath,
      },
    })

    try {
      const events = await waitForHostE2eEvent(tracePath, 'probe/done', 30_000)
      expect(events.find(e => e.event === 'probe/error')).toBeUndefined()
      const summary = events.find(e => e.event === 'e02/summary')
      expect(summary).toBeDefined()
      expect(summary?.['ringEdges']).toEqual([
        'p_dsh->p_codex',
        'p_codex->p_claude',
        'p_claude->p_dsh',
        'p_dsh->p_claude',
        'p_claude->p_codex',
        'p_codex->p_dsh',
      ])
      expect(summary?.['batchDeliverCallCount']).toBe(1)
      expect(summary?.['reconciledIds']).toEqual([summary?.['b2DeliveryId']])
      expect(summary?.['b2ExternalReceiptId']).toBe(`ext-reconciled-${String(summary?.['b2DeliveryId'])}`)
      expect(summary?.['hopCounts']).toEqual([0, 1, 2])
      expect(summary?.['h3State']).toBe('dead_letter')

      const ev = await emitAndValidateHostScenarioEvidence({
        requirement: 'R03',
        testId: 'E02',
        status: 'PASS',
        command: HOST_COMMAND,
        expected: { ringEdgeCount: 6, batchDeliverCallCount: 1, hopCounts: [0, 1, 2], h3State: 'dead_letter' },
        actual: {
          ringEdges: summary?.['ringEdges'],
          batchDeliverCallCount: summary?.['batchDeliverCallCount'],
          reconciledIds: summary?.['reconciledIds'],
          b2ExternalReceiptId: summary?.['b2ExternalReceiptId'],
          hopCounts: summary?.['hopCounts'],
          h3State: summary?.['h3State'],
        },
        sideEffects: { ringDeliveries: 6, batchDeliverCallCount: summary?.['batchDeliverCallCount'], reconciledCount: 1 },
        logs: ['[E02-host] real DSH host agent-tools 3-participant ring, batch reconciliation, and hop suppression verified'],
        trace: events.map(e => ({ ...e })),
        notes: 'Real pinned DSH host scripted-model E02 run via agent-tools (not a live three-harness release-gate PASS; ADR-0008 §6).',
        evidenceRoot,
        caseSlug: 'e02-host-scripted',
      })
      expect(ev.manifest.mode).toBe('scripted')
    } finally {
      await proc.shutdown()
    }
  }, 90_000)

  it('E05 (scripted host, M2 layer): recovers unsettled session & messaging IN_DOUBT across real DSH restart and records honest NOT_VERIFIED for full R1', async () => {
    const host = await createIsolatedDshHost({ prefix: 'w2-host-e05', profile: 'web' })
    hosts.push(host)
    const evidenceRoot = makeEvidenceTempDir('w2-host-e05-ev')
    tempDirs.push(evidenceRoot)

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const statePath = join(host.homeDir, 'e05-state.json')
    const trace1Path = join(host.homeDir, 'e05-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'e05-boot2.jsonl')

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
      expect(summary?.['recoveredStateBeforeReg']).toBe('in-doubt')
      expect(summary?.['restoredOwnership']).toBe('managed')
      expect(summary?.['replayedSendState']).toBe('in-doubt')
      expect(summary?.['replayedSendFlag']).toBe(true)
      expect(summary?.['sessionEffects']).toBe(1)
      expect(summary?.['deliveryStateBeforeReconcile']).toBe('IN_DOUBT')
      expect(summary?.['deliveryStateAfterReconcile']).toBe('delivered')
      expect(summary?.['boot2DeliverCalls']).toBe(0)
      expect(summary?.['msgEffects']).toBe(1)
      expect(summary?.['reconciledIds']).toHaveLength(1)

      const ev = await emitAndValidateHostScenarioEvidence({
        requirement: 'R08',
        testId: 'E05',
        status: 'NOT_VERIFIED',
        command: HOST_COMMAND,
        expected: { m2LayerRecovery: true, zeroDuplicateEffects: true, fullR1RequiresCoordination: true },
        actual: {
          m2LayerPassed: true,
          recoveredStateBeforeReg: summary?.['recoveredStateBeforeReg'],
          restoredOwnership: summary?.['restoredOwnership'],
          replayedSendFlag: summary?.['replayedSendFlag'],
          boot2DeliverCalls: summary?.['boot2DeliverCalls'],
          missingWave2Domains: [
            '@conductable/coordination (tasks, durable decisions)',
            'SIGKILL SQLite crash recovery (orderly SIGTERM shutdown exercised here)',
          ],
        },
        sideEffects: {
          sessionEffects: summary?.['sessionEffects'],
          msgEffects: summary?.['msgEffects'],
          boot2DeliverCalls: summary?.['boot2DeliverCalls'],
        },
        logs: ['[E05-host] M2-layer real-DSH orderly restart verified; full R1 E05 pending @conductable/coordination and SIGKILL coverage'],
        trace: [...boot1Events, ...boot2Events].map(e => ({ ...e })),
        notes: 'M2-layer real-DSH orderly SIGTERM restart passed; full R1 E05 remains NOT_VERIFIED pending @conductable/coordination and SIGKILL SQLite recovery (ADR-0008 §§2, 6).',
        evidenceRoot,
        caseSlug: 'e05-m2-host-scripted',
      })
      expect(ev.manifest.status).toBe('NOT_VERIFIED')
    } finally {
      await boot2.shutdown()
    }
  }, 120_000)
})
