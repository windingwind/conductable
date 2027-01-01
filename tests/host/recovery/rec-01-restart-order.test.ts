/**
 * REC-01 (R08): Real-DSH-host restart recovery following the spec p.32 restart order.
 *
 * Boots two sequential pinned DSH 0.4.1-alpha.1 host processes against the same isolated
 * `DSH_HOME` with a clearly labelled scripted model (`rec-scripted-1`, `mode: 'scripted'`)
 * and verifies:
 *   migration-backup -> identity-grants -> provider-register-fence
 *   -> native-snapshot-reconcile -> outbox -> automation.
 */
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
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

const EXPECTED_RESTART_ORDER = [
  'migration-backup',
  'identity-grants',
  'provider-register-fence',
  'native-snapshot-reconcile',
  'outbox',
  'automation',
] as const

describe('REC-01 (R08): real-DSH-host restart recovery order (spec p.32)', () => {
  const hosts: IsolatedDshHost[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
  }, 30_000)

  it('executes restart recovery in exact spec p.32 order with backup, fencing, reconcile, and outbox durability', async () => {
    const dshVersion = getDshVersion()
    const host = await createIsolatedDshHost({ prefix: 'rec-01-order', profile: 'web' })
    hosts.push(host)

    const patchFile = writeRecoveryPatchFile(host.homeDir)
    const statePath = join(host.homeDir, 'rec01-state.json')
    const trace1Path = join(host.homeDir, 'rec01-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'rec01-boot2.jsonl')
    const profileDir = join(host.homeDir, 'data', 'profiles', 'web')

    // Boot 1: seed org/binding/outbox + side-effecting turn 1 + pause mid-approval on turn 2.
    const boot1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec01',
        CONDUCTABLE_REC_PHASE: 'boot1',
        CONDUCTABLE_REC_STATE: statePath,
        CONDUCTABLE_REC_TRACE: trace1Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const boot1Events = await waitForRecoveryEvent(trace1Path, 'rec01/boot1-ready-for-stop', 25_000)
    expect(boot1Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    await boot1.shutdown()

    // Stage 1 (migration-backup): perform offline SQLite backup BEFORE Boot 2 opens the DBs.
    const backupDir = join(profileDir, 'backups', 'pre-recovery')
    mkdirSync(backupDir, { recursive: true })
    const orgBackup = join(backupDir, 'organization.sqlite')
    const msgBackup = join(backupDir, 'messaging.sqlite')
    copyFileSync(join(profileDir, 'conductable-organization', 'organization.sqlite'), orgBackup)
    copyFileSync(join(profileDir, 'conductable-messaging', 'messaging.sqlite'), msgBackup)
    const backupsValid = statSync(orgBackup).size > 0 && statSync(msgBackup).size > 0
    expect(backupsValid).toBe(true)
    const persistedState = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
    persistedState['offlineBackup'] = { valid: backupsValid, completedAt: Date.now() }
    writeFileSync(statePath, JSON.stringify(persistedState, null, 2), 'utf8')

    // Boot 2: fresh host process executing spec p.32 recovery stages 2-6 in strict order.
    const boot2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_REC_SCENARIO: 'rec01',
        CONDUCTABLE_REC_PHASE: 'boot2',
        CONDUCTABLE_REC_STATE: statePath,
        CONDUCTABLE_REC_TRACE: trace2Path,
        CONDUCTABLE_PROVIDER_DSH_MODULE: RECOVERY_PLUGIN_PATHS.providerDsh,
      },
    })
    const boot2Events = await waitForRecoveryEvent(trace2Path, 'probe/done', 25_000)
    await boot2.shutdown()

    expect(boot2Events.find((e) => e.event === 'probe/error')).toBeUndefined()
    const summary = boot2Events.find((e) => e.event === 'rec01/boot2-summary')
    expect(summary).toBeDefined()
    expect(summary?.stages).toEqual([...EXPECTED_RESTART_ORDER])
    expect(summary?.backupsValid).toBe(true)
    expect(summary?.workerPresent).toBe(true)
    expect(summary?.bindingValid).toBe(true)
    expect(summary?.grantAllowed).toBe(true)
    expect(summary?.staleStatus).toBe('rejected')
    expect(summary?.ownership).toBe('managed')
    expect(summary?.pendingRequests).toBe(0)
    expect(summary?.resumeStatus).toBe('accepted')
    expect(summary?.messageRecovered).toBe(true)
    expect(summary?.automationCountBeforeStage6).toBe(0)
    expect(summary?.automationCallbackCount).toBe(1)
    expect(summary?.sideEffects).toBe(1)
    expect(summary?.gatedSideEffects).toBe(0)
    expect(summary?.timestamps).toBeDefined()

    // Full spec p.32 restart-order gating stays unconditionally NOT_VERIFIED until the host/plugins
    // expose observable startup gates for the messaging delivery worker (which currently starts its
    // 25 ms drain timer on activation before reconcile) and automation layers. Checking delivery
    // state before/after endpoint registration alone cannot distinguish an early drain+defer from
    // a truly gated worker. Narrower real-host restart durability assertions above remain enforced.
    const evidence = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      status: 'NOT_VERIFIED',
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-01-restart-order.test.ts',
      versions: { dsh: dshVersion },
      models: [{ provider: 'dsh', modelId: 'rec-scripted-1', kind: 'scripted' }],
      expected: {
        stages: [...EXPECTED_RESTART_ORDER],
        workerGatedUntilStage5: true,
        automationGatedUntilStage6: true,
        sideEffects: 1,
        gatedSideEffects: 0,
        pendingRequests: 0,
      },
      actual: summary,
      sideEffects: { sideEffects: summary?.sideEffects, gatedSideEffects: summary?.gatedSideEffects },
      trace: [...boot1Events, ...boot2Events],
      notes:
        'Narrower real-host restart checks passed (offline SQLite backup, org/grants, provider ownership restore + stale-approval fence, native snapshot/resume reconcile, inbox recovery, sideEffects=1, gatedSideEffects=0). Full spec p.32 startup-gating order remains NOT_VERIFIED until observable startup gates exist for the messaging worker and automation layers.',
    })
    expect(evidence.manifest.mode).toBe('scripted')
    expect(evidence.manifest.status).toBe('NOT_VERIFIED')
  }, 90_000)
})
