/**
 * REC-01 (R08 / ADR-0012): Real-DSH-host observable startup-gate component checks.
 *
 * Boots the unmodified pinned DSH CLI in a disposable isolated `DSH_HOME` under `artifacts/tmp/`
 * and exercises the real built `@conductable/session`, `@conductable/organization`, and
 * `@conductable/messaging` plugins on the real Cordis host runtime:
 * 1. Strict non-overlapping six-stage ordering via `conductableRecoveryGateV1` with independent
 *    Stage 5 controls: held Stage 4 provider discovery (0 transport entries, 0 drains, 0 automation),
 *    held Stage 5 coordination owner after delivery settles (0 automation), and a separate boot with
 *    coordination already ready while `transport.deliver()` is held in-flight (Stage 5 stays
 *    `running` and 0 automation until delivery settles), followed by positive Stage 6 release.
 * 2. Real `DeliveryWorker` held-stage grant revocation (unchanged active-binding epoch re-read
 *    from `@conductable/organization`) -> 0 transport calls for revoked sender alongside a
 *    permitted positive control.
 * 3. Real provider discovery failure -> production Stage 4 `degraded`, Stage 5 `ready`, wake
 *    delivers, and snapshot detail redacts secrets/local paths.
 * 4. Fail-closed checks: (a) Stage 1 bad-schema component check (`PRAGMA user_version = 999`
 *    messaging DB invoked via direct plugin `apply` calls inside the DSH process) failing Stage 1
 *    closed with Stages 2–6 `pending`, and (b) Cordis-mounted missing Stage 2 owner (`session` +
 *    `messaging` without `organization`) where Stage 1 reaches `ready`, a valid wake is persisted
 *    as `accepted` (undelivered), and Stages 2–6 stay `pending` with 0 drains and 0 automation callbacks.
 *
 * Full R1 `REC-01` remains `NOT_VERIFIED` until `@conductable/coordination` and
 * `@conductable/conductor` wire into `conductableRecoveryGateV1` on Boot 2.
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

    // 1a. Ordered startup + held Stage 4 + held coordination Stage 5 owner + positive Stage 6 release.
    expect(summary?.ordered['observerKeys']).toEqual(['snapshot', 'subscribe', 'waitFor'])
    expect(summary?.ordered['stage4HeldStatus']).toBe('running')
    expect(summary?.ordered['stage5DuringStage4Status']).toBe('pending')
    expect(summary?.ordered['deliverEnteredDuringStage4']).toBe(false)
    expect(summary?.ordered['deliveredDuringStage4']).toBe(0)
    expect(summary?.ordered['automationDuringStage4']).toBe(0)
    expect(summary?.ordered['stage5DuringInflightDeliver']).toBe('running')
    expect(summary?.ordered['deliveredAfterStage4']).toBe(1)
    expect(summary?.ordered['stage5WhileCoordHeld']).toBe('running')
    expect(summary?.ordered['automationWhileCoordHeld']).toBe(0)
    expect(summary?.ordered['automationCallbackCount']).toBe(1)
    expect(summary?.ordered['strictOrder']).toBe(true)

    // 1b. Independent messaging barrier: coordination already ready while transport.deliver() is held.
    expect(summary?.heldDelivery['deliverEnteredDuringStage4']).toBe(false)
    expect(summary?.heldDelivery['stage5WhileDeliverOnlyHeld']).toBe('running')
    expect(summary?.heldDelivery['automationWhileDeliverOnlyHeld']).toBe(0)
    expect(summary?.heldDelivery['deliveredWhileDeliverOnlyHeld']).toBe(0)
    expect(summary?.heldDelivery['deliveredAfterRelease']).toBe(1)
    expect(summary?.heldDelivery['automationCallbackCount']).toBe(1)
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

    const evidence = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      status: 'NOT_VERIFIED',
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
        'Real-DSH-host component checks for Stages 1–5 (session, organization, messaging, provider discovery) passed, including DeliveryWorker held-stage revocation, provider discovery degradation, and Stage 1/2 fail-closed; full R1 REC-01 stays NOT_VERIFIED until @conductable/coordination and @conductable/conductor wire production Stage 5/6 gates across Boot 2.',
    })
    expect(evidence.manifest.mode).toBe('scripted')
    expect(evidence.manifest.status).toBe('NOT_VERIFIED')
  }, 60_000)
})
