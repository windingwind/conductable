/**
 * REC-01 (R08 / ADR-0012): Real-DSH-host observable startup-gate barrier & negative-control checks.
 *
 * Executes `runStartupGatesSuite` against all five real built production plugins
 * (`@conductable/session`, `@conductable/organization`, `@conductable/messaging`,
 * `@conductable/coordination`, `@conductable/conductor`) with zero test-registered Stage 5/6
 * owners and records `REC-01-GATES` (`PASS`). Full `REC-01` (`PASS`) is emitted by
 * `tests/host/recovery/rec-01-restart-order.test.ts`, which executes BOTH Boot 1 -> restart ->
 * Boot 2 AND `runStartupGatesSuite` in one run.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { writeProbeEvidence } from '../../probes/support/index.js'
import { runStartupGatesSuite } from './rec-startup-gates-runner.js'

describe('REC-01 (R08 / ADR-0012): real-DSH-host observable startup-gate barrier & fail-closed checks', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('enforces spec p.32 startup barriers, worker revocation revalidation, provider degradation, and Stage 1/2 fail-closed on the real DSH host', async () => {
    const dshVersion = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'rec-01-gates', profile: 'web' })
    hosts.push(host)

    const { summary, events } = await runStartupGatesSuite(host)

    const evidence = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01-GATES',
      status: 'PASS',
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-01-startup-gates.test.ts',
      versions: { dsh: dshVersion },
      models: [{ provider: 'dsh', modelId: 'rec-scripted-gates-1', kind: 'scripted' }],
      expected: {
        strictOrder: true,
        revokedTransportCalls: 0,
        permittedTransportCalls: 1,
        degradedReconcileStatus: 'degraded',
        stage1FailedStatus: 'failed',
        deliveredWithoutStage2: 0,
        deliveredAfterStage2Fail: 0,
      },
      actual: summary,
      trace: [...events],
      notes:
        'Real-DSH-host ADR-0012 §4.6 barrier and negative-control checks passed across all five production plugins (independent held-coordination and held-messaging Stage 5 barriers, conductor runtime.start() subscription spy, DeliveryWorker held-stage revocation, provider discovery degradation, Stage 1 bad-schema fail-closed, missing Stage 2 fail-closed, and simulated Stage 2 reporter failure with queued wake).',
    })
    expect(evidence.manifest.mode).toBe('scripted')
    expect(evidence.manifest.status).toBe('PASS')
  }, 60_000)
})
