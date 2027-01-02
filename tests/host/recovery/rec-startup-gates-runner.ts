/**
 * Shared runner for the real-DSH-host ADR-0012 §4.6 startup-gate barrier and negative-control
 * suite (`rec-startup-gates-plugin.mjs`), invoked both standalone by `rec-01-startup-gates.test.ts`
 * and directly by `rec-01-restart-order.test.ts` before emitting full `REC-01` `PASS`.
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect } from 'vitest'
import type { IsolatedDshHost } from '../../integration/support/index.js'
import { RECOVERY_PLUGIN_PATHS, waitForRecoveryEvent, type RecoveryTraceEvent } from './recovery-support.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const STARTUP_GATES_DRIVER = resolve(import.meta.dirname, 'rec-startup-gates-plugin.mjs')

export interface StartupGatesSummary {
  readonly ordered: Record<string, unknown>
  readonly heldDelivery: Record<string, unknown>
  readonly revocation: Record<string, unknown>
  readonly degraded: Record<string, unknown>
  readonly failClosed: Record<string, unknown>
}

export function resolveRec01AggregateStatus(
  failClosed: Readonly<Record<string, unknown>>,
): 'PASS' | 'NOT_VERIFIED' {
  // ADR-0012 §§3–4 require affirmative evidence that:
  // - production Stage 2 authority-load failure (not simulated) fails Stage 2 closed with
  //   endpoint auth returning UNAVAILABLE and a pre-seeded due wake undelivered (`accepted`),
  // - real corrupt coordination DB fails Stage 1 closed with the pre-seeded due wake undelivered,
  // - the same pre-seeded due wake drains once on a healthy boot.
  const ok =
    failClosed['stage2SimulatedReporterFailure'] === false &&
    failClosed['preSeededOutboxDueImmediately'] === true &&
    failClosed['stage1ReadyBeforeStage2Fail'] === true &&
    failClosed['stage2FailedStatus'] === 'failed' &&
    failClosed['stage2FailedDownstreamPending'] === true &&
    failClosed['stage2EndpointAuthCode'] === 'UNAVAILABLE' &&
    failClosed['stage2FailedWakeState'] === 'accepted' &&
    failClosed['stage2FailedOutboxUnchanged'] === true &&
    failClosed['deliveredAfterStage2Fail'] === 0 &&
    failClosed['conductorSubscribesAfterStage2Fail'] === 0 &&
    failClosed['corruptCoordStage1Status'] === 'failed' &&
    failClosed['corruptCoordDownstreamPending'] === true &&
    failClosed['corruptCoordWakeState'] === 'accepted' &&
    failClosed['corruptCoordOutboxUnchanged'] === true &&
    failClosed['corruptCoordDelivered'] === 0 &&
    failClosed['corruptCoordConductorSubscribes'] === 0 &&
    failClosed['healthyPreSeededDelivered'] === 1 &&
    failClosed['healthyPreSeededWakeState'] === 'delivered'
  return ok ? 'PASS' : 'NOT_VERIFIED'
}

export async function runStartupGatesSuite(host: IsolatedDshHost): Promise<{
  readonly summary: StartupGatesSummary
  readonly events: readonly RecoveryTraceEvent[]
}> {
  const patchPath = join(host.homeDir, 'rec-startup-gates-patch.yml')
  writeFileSync(
    patchPath,
    [
      '- insert:',
      '    - id: conductable-rec-startup-gates-driver',
      `      name: ${JSON.stringify(STARTUP_GATES_DRIVER)}`,
      '',
    ].join('\n'),
    'utf8',
  )

  const tracePath = join(host.homeDir, 'rec01-startup-gates.jsonl')
  const proc = await host.boot({
    patches: [patchPath],
    timeoutMs: 45_000,
    extraEnv: {
      CONDUCTABLE_REC_GATES_TRACE: tracePath,
      CONDUCTABLE_API_COMMON_MODULE: resolve(REPO_ROOT, 'packages/api-v1/lib/common/index.js'),
      CONDUCTABLE_API_SESSION_MODULE: RECOVERY_PLUGIN_PATHS.apiSession,
      CONDUCTABLE_SESSION_MODULE: RECOVERY_PLUGIN_PATHS.session,
      CONDUCTABLE_ORG_MODULE: RECOVERY_PLUGIN_PATHS.org,
      CONDUCTABLE_MSG_MODULE: RECOVERY_PLUGIN_PATHS.msg,
      CONDUCTABLE_COORD_MODULE: RECOVERY_PLUGIN_PATHS.coord,
      CONDUCTABLE_CONDUCTOR_MODULE: RECOVERY_PLUGIN_PATHS.conductor,
    },
  })

  const events = await waitForRecoveryEvent(tracePath, 'probe/done', 30_000)
  await proc.shutdown()

  const errEvent = events.find((e) => e.event === 'probe/error')
  expect(errEvent).toBeUndefined()

  const summary = events.find((e) => e.event === 'rec-gates/summary') as StartupGatesSummary | undefined
  expect(summary).toBeDefined()
  if (!summary) throw new Error('rec-gates/summary missing')

  // 1a. Production 5-plugin ordered startup + held Stage 4 + independent held coordination
  //     deliverTaskReport after messaging drains + real conductor runtime.start() subscription.
  expect(summary.ordered['observerKeys']).toEqual(['snapshot', 'subscribe', 'waitFor'])
  expect(summary.ordered['stage4HeldStatus']).toBe('running')
  expect(summary.ordered['stage5DuringStage4Status']).toBe('pending')
  expect(summary.ordered['stage6DuringStage4Status']).toBe('pending')
  expect(summary.ordered['deliverEnteredDuringStage4']).toBe(false)
  expect(summary.ordered['coordDeliverEnteredDuringStage4']).toBe(false)
  expect(summary.ordered['deliveredDuringStage4']).toBe(0)
  expect(summary.ordered['conductorSubscribesDuringStage4']).toBe(0)
  expect(summary.ordered['stage5DuringInflightDeliver']).toBe('running')
  expect(summary.ordered['stage5WhileCoordHeld']).toBe('running')
  expect(summary.ordered['stage6WhileCoordHeld']).toBe('pending')
  expect(summary.ordered['conductorSubscribesWhileCoordHeld']).toBe(0)
  expect(summary.ordered['coordDeliveredWhileCoordHeld']).toBe(0)
  expect(summary.ordered['deliveredAfterRelease']).toBe(1)
  expect(summary.ordered['coordDeliveredAfterRelease']).toBe(1)
  expect(summary.ordered['conductorSubscribeCalls']).toBe(1)
  expect(summary.ordered['stage6FinalStatus']).toBe('ready')
  expect(summary.ordered['strictOrder']).toBe(true)
  expect(summary.ordered['productionCoordinationAutomationGated']).toBe(true)
  expect(summary.ordered['zeroTestRegisteredGateOwners']).toBe(true)

  // 1b. Complementary independent messaging barrier: production coordination finishes its report
  //     while messaging transport.deliver() is still held in-flight.
  expect(summary.heldDelivery['deliverEnteredDuringStage4']).toBe(false)
  expect(summary.heldDelivery['coordDeliveredWhileDeliverOnlyHeld']).toBe(1)
  expect(summary.heldDelivery['stage5WhileDeliverOnlyHeld']).toBe('running')
  expect(summary.heldDelivery['stage6WhileDeliverOnlyHeld']).toBe('pending')
  expect(summary.heldDelivery['conductorSubscribesWhileDeliverOnlyHeld']).toBe(0)
  expect(summary.heldDelivery['deliveredWhileDeliverOnlyHeld']).toBe(0)
  expect(summary.heldDelivery['deliveredAfterRelease']).toBe(1)
  expect(summary.heldDelivery['conductorSubscribeCalls']).toBe(1)
  expect(summary.heldDelivery['strictOrder']).toBe(true)

  // 2. Real DeliveryWorker held-stage grant revocation (unchanged binding epoch) + permitted positive control.
  expect(summary.revocation['epochUnchanged']).toBe(true)
  expect(summary.revocation['revokedDeliveryState']).toBe('dead_letter')
  expect(summary.revocation['revokedTransportCalls']).toBe(0)
  expect(summary.revocation['permittedDeliveryState']).toBe('delivered')
  expect(summary.revocation['permittedTransportCalls']).toBe(1)

  // 3. Real provider discovery failure -> Stage 4 degraded, Stage 5 ready, wake delivered, detail redacted.
  expect(summary.degraded['reconcileStatus']).toBe('degraded')
  expect(summary.degraded['outboxStatus']).toBe('ready')
  expect(summary.degraded['deliveredCount']).toBe(1)
  expect(summary.degraded['redactedClean']).toBe(true)

  // 4. Fail-closed controls: Stage 1 bad messaging schema, missing Stage 2 owner,
  //    real production Stage 2 authority-load failure with due wake, and real corrupt coordination DB Stage 1 failure.
  expect(summary.failClosed['badSchemaThrew']).toBe(true)
  expect(summary.failClosed['stage1FailedStatus']).toBe('failed')
  expect(summary.failClosed['stage1DownstreamPending']).toBe(true)
  expect(summary.failClosed['stage1ReadyWithoutStage2']).toBe(true)
  expect(summary.failClosed['stage2SendOk']).toBe(true)
  expect(summary.failClosed['stage2QueuedDeliveryState']).toBe('accepted')
  expect(summary.failClosed['stage2DownstreamPending']).toBe(true)
  expect(summary.failClosed['deliveredWithoutStage2']).toBe(0)
  expect(summary.failClosed['automationWithoutStage2']).toBe(0)
  expect(summary.failClosed['stage2SimulatedReporterFailure']).toBe(false)
  expect(summary.failClosed['preSeededOutboxDueImmediately']).toBe(true)
  expect(summary.failClosed['stage1ReadyBeforeStage2Fail']).toBe(true)
  expect(summary.failClosed['stage2FailedStatus']).toBe('failed')
  expect(summary.failClosed['stage2FailedDownstreamPending']).toBe(true)
  expect(summary.failClosed['stage2EndpointAuthCode']).toBe('UNAVAILABLE')
  expect(summary.failClosed['stage2FailedWakeState']).toBe('accepted')
  expect(summary.failClosed['stage2FailedOutboxUnchanged']).toBe(true)
  expect(summary.failClosed['deliveredAfterStage2Fail']).toBe(0)
  expect(summary.failClosed['conductorSubscribesAfterStage2Fail']).toBe(0)
  expect(summary.failClosed['corruptCoordStage1Status']).toBe('failed')
  expect(summary.failClosed['corruptCoordDownstreamPending']).toBe(true)
  expect(summary.failClosed['corruptCoordWakeState']).toBe('accepted')
  expect(summary.failClosed['corruptCoordOutboxUnchanged']).toBe(true)
  expect(summary.failClosed['corruptCoordDelivered']).toBe(0)
  expect(summary.failClosed['corruptCoordConductorSubscribes']).toBe(0)
  expect(summary.failClosed['healthyPreSeededDelivered']).toBe(1)
  expect(summary.failClosed['healthyPreSeededWakeState']).toBe('delivered')

  return { summary, events }
}
