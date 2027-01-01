/**
 * REC-01 (R08 / ADR-0012): Real-DSH-host observable startup gates and partial-restart verification.
 *
 * Boots the unmodified pinned DSH CLI in a disposable isolated `DSH_HOME` under `artifacts/tmp/`
 * and verifies against the real Cordis host runtime:
 * 1. Strict non-overlapping six-stage ordering via `conductableRecoveryGateV1` (`hasStrictStageOrdering`).
 * 2. Held Stage 4 barrier -> 0 messaging outbox drains and 0 automation callbacks.
 * 3. Held Stage 5 coordination owner (with messaging already drained) -> 0 automation callbacks,
 *    followed by positive release (`automationCallbackCount === 1`).
 * 4. Held-stage grant revocation (unchanged binding epoch) -> refused with 0 side effects.
 * 5. Partial-restart degraded provider on Stages 3–4 (`degraded`) with secret/path redaction.
 * 6. Independent Stage 1 and Stage 2 fail-closed checks keeping downstream stages `pending`.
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

describe('REC-01 (R08 / ADR-0012): real-DSH-host observable startup gates and partial-restart cases', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('enforces spec p.32 startup gates, held Stage 4/5 barriers, revocation revalidation, degraded providers, and Stage 1/2 fail-closed on the real DSH host', async () => {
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
          revocation: Record<string, unknown>
          degraded: Record<string, unknown>
          failClosed: Record<string, unknown>
        }
      | undefined
    expect(summary).toBeDefined()

    // 1. Ordered startup + held Stage 4 & Stage 5 barriers + positive release.
    expect(summary?.ordered['observerKeys']).toEqual(['snapshot', 'subscribe', 'waitFor'])
    expect(summary?.ordered['deliveredDuringStage4']).toBe(0)
    expect(summary?.ordered['automationDuringStage4']).toBe(0)
    expect(summary?.ordered['deliveredAfterStage4']).toBe(1)
    expect(summary?.ordered['automationWhileCoordHeld']).toBe(0)
    expect(summary?.ordered['automationCallbackCount']).toBe(1)
    expect(summary?.ordered['strictOrder']).toBe(true)

    // 2. Held-stage grant revocation with unchanged binding epoch -> 0 side effects.
    expect(summary?.revocation['epochUnchanged']).toBe(true)
    expect(summary?.revocation['recheckOk']).toBe(false)
    expect(summary?.revocation['sideEffects']).toBe(0)

    // 3. Partial-restart degraded provider on Stages 3-4 with redacted detail.
    expect(summary?.degraded['strictOrder']).toBe(true)
    expect(summary?.degraded['providerFenceStatus']).toBe('degraded')
    expect(summary?.degraded['reconcileStatus']).toBe('degraded')
    expect(summary?.degraded['outboxStatus']).toBe('ready')
    expect(summary?.degraded['automationStatus']).toBe('ready')
    expect(summary?.degraded['redactedClean']).toBe(true)

    // 4. Independent Stage 1 and Stage 2 fail-closed checks.
    expect(summary?.failClosed['stage1FailedStrictOrder']).toBe(false)
    expect(summary?.failClosed['stage2BlockedAfterStage1Fail']).toBe(true)
    expect(summary?.failClosed['stage1DownstreamPending']).toBe(true)
    expect(summary?.failClosed['stage2FailedStrictOrder']).toBe(false)
    expect(summary?.failClosed['stage3BlockedAfterStage2Fail']).toBe(true)
    expect(summary?.failClosed['stage2DownstreamPending']).toBe(true)

    writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      caseSlug: 'startup-gates-host',
      status: 'PASS',
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-01-startup-gates.test.ts',
      versions: { dsh: dshVersion, node: process.version },
      models: [{ provider: 'dsh', modelId: 'rec-scripted-1', kind: 'scripted' }],
      expected: {
        strictOrder: true,
        deliveredDuringStage4: 0,
        automationDuringStage4: 0,
        automationWhileCoordHeld: 0,
        automationCallbackCount: 1,
        revocationSideEffects: 0,
        degradedStrictOrder: true,
        failClosed: true,
      },
      actual: summary,
      trace: events,
      notes:
        'Real-DSH-host ADR-0012 observable startup gates verified: strict non-overlapping 6-stage order, Stage 4/5 barriers (messaging + coordination), held-stage grant revocation revalidation, degraded provider isolation, and Stage 1/2 fail-closed checks.',
    })
  }, 60_000)
})
