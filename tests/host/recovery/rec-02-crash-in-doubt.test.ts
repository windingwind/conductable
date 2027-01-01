/**
 * REC-02 (R08): Real-DSH-host crash/restart stale-approval rejection, epoch rotation before
 * side effects, and `IN_DOUBT` delivery safety (no blind resend across restart).
 *
 * Uses the pinned DSH 0.4.1-alpha.1 host with a clearly labelled scripted model (`rec-scripted-1`,
 * `mode: 'scripted'`) and writes redacted evidence to `artifacts/evidence/REC-02/<timestamp>/`.
 */
import { join } from 'node:path'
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
} from './recovery-support.js'

describe('REC-02 (R08): stale approval rejection, epoch rotation, and IN_DOUBT no-blind-resend', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('rejects stale approval and stale epoch before side effects and never blindly resends IN_DOUBT deliveries', async () => {
    const dshVersion = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'rec-02-indoubt', profile: 'web' })
    hosts.push(host)

    const patchFile = writeRecoveryPatchFile(host.homeDir)
    const statePath = join(host.homeDir, 'rec02-state.json')
    const trace1Path = join(host.homeDir, 'rec02-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'rec02-boot2.jsonl')

    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02',
        CONDUCTABLE_REC_PHASE: 'boot1',
        CONDUCTABLE_REC_STATE: statePath,
        CONDUCTABLE_REC_TRACE: trace1Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const boot1Events = await waitForRecoveryEvent(trace1Path, 'rec02/boot1-ready-for-stop', 25_000)
    expect(boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    // Force an abrupt crash stop (SIGKILL) while approval is pending and delivery is IN_DOUBT.
    await boot1.shutdown({ signal: 'SIGKILL' })

    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec02',
        CONDUCTABLE_REC_PHASE: 'boot2',
        CONDUCTABLE_REC_STATE: statePath,
        CONDUCTABLE_REC_TRACE: trace2Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const boot2Events = await waitForRecoveryEvent(trace2Path, 'probe/done', 25_000)
    await boot2.shutdown()

    expect(boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const summary = boot2Events.find((e) => e.event === 'rec02/boot2-summary')
    expect(summary).toBeDefined()
    expect(summary?.rotatedEpoch).toBe(2)
    expect(summary?.staleApprovalStatus).toBe('rejected')
    expect(summary?.staleEpochCode).toBe('FORBIDDEN')
    expect(summary?.deliveryStateBoot1).toBe('IN_DOUBT')
    expect(summary?.deliveryStateBoot2).toBe('IN_DOUBT')
    expect(summary?.externalDeliveries).toBe(1)
    expect(summary?.gatedSideEffects).toBe(0)

    const evidence = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-02',
      status: 'PASS',
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-02-crash-in-doubt.test.ts',
      versions: { dsh: dshVersion },
      models: [{ provider: 'dsh', modelId: 'rec-scripted-1', kind: 'scripted' }],
      expected: {
        rotatedEpoch: 2,
        staleApprovalStatus: 'rejected',
        staleEpochCode: 'FORBIDDEN',
        deliveryStateBoot2: 'IN_DOUBT',
        externalDeliveries: 1,
        gatedSideEffects: 0,
      },
      actual: summary,
      sideEffects: {
        externalDeliveries: summary?.externalDeliveries,
        gatedSideEffects: summary?.gatedSideEffects,
      },
      trace: [...boot1Events, ...boot2Events],
      notes: 'Real pinned DSH host abrupt crash (SIGKILL) and restart with scripted model rec-scripted-1.',
    })
    expect(evidence.manifest.mode).toBe('scripted')
  }, 90_000)
})
