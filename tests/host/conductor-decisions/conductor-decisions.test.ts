/**
 * Real-DSH-host integration & SIGKILL crash-recovery test for `@conductable/conductor` +
 * `@conductable/coordination` Decisions (R05 DEC-01..03, R08 REC-01..02, ADR-0011 §§2-6).
 *
 * Boots the pinned official DSH 0.4.1-alpha.1 CLI in an isolated `DSH_HOME` under `artifacts/tmp/`,
 * mounts the built session, organization, messaging, coordination, and driver plugins across two
 * separate host processes (`seed-and-kill` -> `SIGKILL` -> `recover-and-verify`), and asserts:
 * - Nested >=2-level conductor wakes via durable messaging + serial escalation preserving `DecisionId`
 * - Profile-local `conductor-decisions.sqlite` (mode `0600`) survives `SIGKILL`
 * - Idempotent post-restart replay + manual human approval with conductor disabled
 * - Safe expiry (`expired` / `not-applied`) of a stale volatile native request with 0 blind resends.
 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createIsolatedDshHost, type IsolatedDshHost } from '../../integration/support/index.js'
import {
  killHostWithSigkill,
  waitForHostRestartEvent,
  writeHostRestartPatch,
} from '../support/index.js'

const ROOT = resolve(import.meta.dirname, '../../..')
const SESSION_PLUGIN = resolve(ROOT, 'packages/session/lib/index.js')
const ORG_PLUGIN = resolve(ROOT, 'packages/organization/lib/index.js')
const MSG_PLUGIN = resolve(ROOT, 'packages/messaging/lib/index.js')
const COORD_PLUGIN = resolve(ROOT, 'packages/coordination/lib/index.js')
const DRIVER_PLUGIN = resolve(import.meta.dirname, 'conductor-decisions-driver.mjs')

describe('Real-DSH-host conductor & Decisions SIGKILL restart recovery (R05 DEC-01..03, R08)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  })

  it(
    'persists nested conductor escalations & Decisions across SIGKILL, supports manual approval with conductor disabled, and expires stale native requests without blind resend',
    async () => {
      expect(existsSync(SESSION_PLUGIN), 'build @conductable/session first').toBe(true)
      expect(existsSync(ORG_PLUGIN), 'build @conductable/organization first').toBe(true)
      expect(existsSync(MSG_PLUGIN), 'build @conductable/messaging first').toBe(true)
      expect(existsSync(COORD_PLUGIN), 'build @conductable/coordination first').toBe(true)

      const host = await createIsolatedDshHost({ prefix: 'conductor-decisions', profile: 'web' })
      hosts.push(host)
      const tracePath = join(host.homeDir, 'trace.jsonl')
      const patchPath = writeHostRestartPatch(
        host.homeDir,
        [
          { id: 'conductable-session', name: SESSION_PLUGIN },
          { id: 'conductable-organization', name: ORG_PLUGIN },
          { id: 'conductable-messaging', name: MSG_PLUGIN },
          { id: 'conductable-coordination', name: COORD_PLUGIN },
          { id: 'conductable-conductor-decisions-driver', name: DRIVER_PLUGIN },
        ],
        'conductor-decisions-patch.yml',
      )

      // Phase 1: boot real DSH host, seed nested conductor wakes + Decisions, then SIGKILL.
      const proc1 = await host.boot({
        patches: [patchPath],
        timeoutMs: 45_000,
        extraEnv: {
          COND_DEC_PHASE: 'seed-and-kill',
          COND_DEC_TRACE_FILE: tracePath,
        },
      })
      const seedEvents = await waitForHostRestartEvent(tracePath, 'driver/ready-for-sigkill', 30_000)
      const seedErr = seedEvents.find(e => e.event === 'probe/error')
      expect(seedErr, `seed phase error: ${JSON.stringify(seedErr)}`).toBeUndefined()
      const ready = seedEvents.find(e => e.event === 'driver/ready-for-sigkill')
      expect(ready).toBeDefined()
      const d1Id = String(ready?.['d1Id'] ?? '')
      const d2Id = String(ready?.['d2Id'] ?? '')
      expect(d1Id).toMatch(/^dec_/)
      expect(d2Id).toMatch(/^dec_/)
      expect(Number(ready?.['leadWakes'])).toBeGreaterThanOrEqual(1)
      expect(Number(ready?.['dirWakes'])).toBeGreaterThanOrEqual(1)

      const killRes = await killHostWithSigkill(proc1)
      expect(killRes.signal).toBe('SIGKILL')

      // Phase 2: reboot brand-new DSH host against the same isolated DSH_HOME and verify recovery.
      const proc2 = await host.boot({
        patches: [patchPath],
        timeoutMs: 45_000,
        extraEnv: {
          COND_DEC_PHASE: 'recover-and-verify',
          COND_DEC_TRACE_FILE: tracePath,
          COND_DEC_D1_ID: d1Id,
          COND_DEC_D2_ID: d2Id,
        },
      })
      try {
        const verifyEvents = await waitForHostRestartEvent(tracePath, 'driver/verify-ok', 30_000)
        const verifyErr = verifyEvents.find(e => e.event === 'probe/error')
        expect(verifyErr, `verify phase error: ${JSON.stringify(verifyErr)}`).toBeUndefined()
        const verified = verifyEvents.find(e => e.event === 'driver/verify-ok')
        expect(verified).toBeDefined()
        expect(verified?.['d1Status']).toBe('approved')
        expect(verified?.['d2Status']).toBe('expired')
        expect(verified?.['d2ApplyState']).toBe('not-applied')
        expect(verified?.['blindResendCount']).toBe(0)
        expect(verified?.['positiveControlCount']).toBe(1)
      } finally {
        await proc2.shutdown({ timeoutMs: 10_000 })
      }
    },
    90_000,
  )
})
