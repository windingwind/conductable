/**
 * REC-01 (R08 / ADR-0012): Real-DSH-host observable startup-gate barrier & negative-control checks.
 *
 * Boots the unmodified pinned DSH CLI in a disposable isolated `DSH_HOME` under `artifacts/tmp/`
 * and exercises all five real built production plugins (`@conductable/session`,
 * `@conductable/organization`, `@conductable/messaging`, `@conductable/coordination`, and
 * `@conductable/conductor`) on the real Cordis host runtime with zero test-registered Stage 5/6 owners:
 * 1. Independent held-coordination Stage 5 barrier: queues both a real messaging wake and a real
 *    coordination task report (`deliverTaskReport`) with a configured `@conductable/conductor`
 *    binding (`subscribeDecisions` spy), releases messaging first while coordination stays held
 *    (Stage 5 `running`, Stage 6 `pending`, 0 conductor subscriptions), then releases coordination
 *    and verifies `conductorSubscribeCalls === 1`, `automation === 'ready'`, and strict 6-stage order.
 * 2. Complementary held-messaging Stage 5 barrier: coordination finishes its report first while
 *    messaging `transport.deliver()` stays held (Stage 5 `running`, Stage 6 `pending`, 0 conductor
 *    subscriptions), then releases messaging and verifies `conductorSubscribeCalls === 1`.
 * 3. Real `DeliveryWorker` held-stage grant revocation (unchanged active-binding epoch re-read
 *    from `@conductable/organization`) -> 0 transport calls for revoked sender alongside a
 *    permitted positive control.
 * 4. Real provider discovery failure -> production Stage 4 `degraded`, Stage 5 `ready`, wake
 *    delivers, and snapshot detail redacts secrets/local paths.
 * 5. Fail-closed negative controls: (a) Stage 1 bad-schema messaging DB (`PRAGMA user_version = 999`)
 *    failing Stage 1 closed with Stages 2–6 `pending`; (b) missing Stage 2 owner (`session` +
 *    `messaging` + `coordination` + `conductor` without `organization`) keeping Stages 2–6 `pending`;
 *    and (c) injected Stage 2 authority-load failure after Stage 1 succeeds keeping Stage 1 `ready`,
 *    Stage 2 `failed`, and Stages 3–6 `pending` with 0 deliveries and 0 conductor subscriptions.
 */
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { writeProbeEvidence } from '../../probes/support/index.js'
import { RECOVERY_PLUGIN_PATHS, waitForRecoveryEvent } from './recovery-support.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const STARTUP_GATES_DRIVER = resolve(import.meta.dirname, 'rec-startup-gates-plugin.mjs')

describe('REC-01 (R08 / ADR-0012): real-DSH-host observable startup-gate component checks', () => {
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
        CONDUCTABLE_API_SESSION_MODULE: resolve(REPO_ROOT, 'packages/api-v1/lib/session/index.js'),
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

    const summary = events.find((e) => e.event === 'rec-gates/summary') as
      | {
          ordered: Record<string, unknown>
          heldDelivery: Record<string, unknown>
          revocation: Record<string, unknown>
          degraded: Record<string, unknown>
          failClosed: Record<string, unknown>
        }
      | undefined
    expect(summary).toBeDefined()

    // 1a. Production 5-plugin ordered startup + held Stage 4 + independent held coordination
    //     deliverTaskReport after messaging drains + real conductor runtime.start() subscription.
    expect(summary?.ordered['observerKeys']).toEqual(['snapshot', 'subscribe', 'waitFor'])
    expect(summary?.ordered['stage4HeldStatus']).toBe('running')
    expect(summary?.ordered['stage5DuringStage4Status']).toBe('pending')
    expect(summary?.ordered['stage6DuringStage4Status']).toBe('pending')
    expect(summary?.ordered['deliverEnteredDuringStage4']).toBe(false)
    expect(summary?.ordered['coordDeliverEnteredDuringStage4']).toBe(false)
    expect(summary?.ordered['deliveredDuringStage4']).toBe(0)
    expect(summary?.ordered['conductorSubscribesDuringStage4']).toBe(0)
    expect(summary?.ordered['stage5DuringInflightDeliver']).toBe('running')
    expect(summary?.ordered['stage5WhileCoordHeld']).toBe('running')
    expect(summary?.ordered['stage6WhileCoordHeld']).toBe('pending')
    expect(summary?.ordered['conductorSubscribesWhileCoordHeld']).toBe(0)
    expect(summary?.ordered['coordDeliveredWhileCoordHeld']).toBe(0)
    expect(summary?.ordered['deliveredAfterRelease']).toBe(1)
    expect(summary?.ordered['coordDeliveredAfterRelease']).toBe(1)
    expect(summary?.ordered['conductorSubscribeCalls']).toBe(1)
    expect(summary?.ordered['stage6FinalStatus']).toBe('ready')
    expect(summary?.ordered['strictOrder']).toBe(true)
    expect(summary?.ordered['productionCoordinationAutomationGated']).toBe(true)
    expect(summary?.ordered['zeroTestRegisteredGateOwners']).toBe(true)

    // 1b. Complementary independent messaging barrier: production coordination finishes its report
    //     while messaging transport.deliver() is still held in-flight.
    expect(summary?.heldDelivery['deliverEnteredDuringStage4']).toBe(false)
    expect(summary?.heldDelivery['coordDeliveredWhileDeliverOnlyHeld']).toBe(1)
    expect(summary?.heldDelivery['stage5WhileDeliverOnlyHeld']).toBe('running')
    expect(summary?.heldDelivery['stage6WhileDeliverOnlyHeld']).toBe('pending')
    expect(summary?.heldDelivery['conductorSubscribesWhileDeliverOnlyHeld']).toBe(0)
    expect(summary?.heldDelivery['deliveredWhileDeliverOnlyHeld']).toBe(0)
    expect(summary?.heldDelivery['deliveredAfterRelease']).toBe(1)
    expect(summary?.heldDelivery['conductorSubscribeCalls']).toBe(1)
    expect(summary?.heldDelivery['strictOrder']).toBe(true)

    // 2. Real DeliveryWorker held-stage grant revocation (unchanged binding epoch) + permitted positive control.
    expect(summary?.revocation['epochUnchanged']).toBe(true)
    expect(summary?.revocation['revokedDeliveryState']).toBe('dead_letter')
    expect(summary?.revocation['revokedTransportCalls']).toBe(0)
    expect(summary?.revocation['permittedDeliveryState']).toBe('delivered')
    expect(summary?.revocation['permittedTransportCalls']).toBe(1)

    // 3. Real provider discovery failure -> Stage 4 degraded, Stage 5 ready, wake delivered, detail redacted.
    expect(summary?.degraded['reconcileStatus']).toBe('degraded')
    expect(summary?.degraded['outboxStatus']).toBe('ready')
    expect(summary?.degraded['deliveredCount']).toBe(1)
    expect(summary?.degraded['redactedClean']).toBe(true)

    // 4. Real Stage 1 failure (bad messaging schema) and missing Stage 2 owner fail closed.
    expect(summary?.failClosed['badSchemaThrew']).toBe(true)
    expect(summary?.failClosed['stage1FailedStatus']).toBe('failed')
    expect(summary?.failClosed['stage1DownstreamPending']).toBe(true)
    expect(summary?.failClosed['stage1ReadyWithoutStage2']).toBe(true)
    expect(summary?.failClosed['stage2SendOk']).toBe(true)
    expect(summary?.failClosed['stage2QueuedDeliveryState']).toBe('accepted')
    expect(summary?.failClosed['stage2DownstreamPending']).toBe(true)
    expect(summary?.failClosed['deliveredWithoutStage2']).toBe(0)
    expect(summary?.failClosed['automationWithoutStage2']).toBe(0)
    expect(summary?.failClosed['stage1ReadyBeforeStage2Fail']).toBe(true)
    expect(summary?.failClosed['stage2FailedStatus']).toBe('failed')
    expect(summary?.failClosed['stage2FailedDownstreamPending']).toBe(true)
    expect(summary?.failClosed['deliveredAfterStage2Fail']).toBe(0)
    expect(summary?.failClosed['conductorSubscribesAfterStage2Fail']).toBe(0)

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
      },
      actual: summary,
      trace: events,
      notes:
        'Real-DSH-host ADR-0012 component checks passed (strict non-overlapping Stage 1-6 barriers, independent messaging/coordination Stage 5 controls, DeliveryWorker held-stage revocation, provider discovery degradation, and Stage 1/2 fail-closed). Full Boot 1 -> restart -> Boot 2 REC-01 evidence is emitted by tests/host/recovery/rec-01-restart-order.test.ts.',
    })
    expect(evidence.manifest.mode).toBe('scripted')
    expect(evidence.manifest.status).toBe('PASS')
  }, 60_000)
})
