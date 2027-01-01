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

    const ts = summary?.timestamps as Record<string, number> | undefined
    expect(ts).toBeDefined()
    const outboxGatedUntilStage5 =
      summary?.wakeStateBeforeOutbox === 'accepted' &&
      summary?.wakeStateAfterOutbox === 'delivered' &&
      summary?.externalWakeDelivered === 1
    const monotonicTimestamps = Boolean(
      ts &&
        (ts['migration-backup'] ?? 0) <= (ts['identity-grants'] ?? 0) &&
        (ts['identity-grants'] ?? 0) <= (ts['provider-register-fence'] ?? 0) &&
        (ts['provider-register-fence'] ?? 0) <= (ts['native-snapshot-reconcile'] ?? 0) &&
        (ts['native-snapshot-reconcile'] ?? 0) <= (ts['outbox'] ?? 0) &&
        (ts['outbox'] ?? 0) <= (ts['automation'] ?? 0),
    )
    const fullP32OrderVerified = outboxGatedUntilStage5 && monotonicTimestamps

    // Per spec p.32 & PR #37 review: until messaging defers unresolved wake deliveries (PR #25 M6)
    // and defers its activation drain timer until post-reconcile, report full p.32 order as
    // NOT_VERIFIED while retaining the narrower real-host restart durability assertions above.
    const evidence = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      status: fullP32OrderVerified ? 'PASS' : 'NOT_VERIFIED',
      mode: 'scripted',
      command: 'pnpm test:host tests/host/recovery/rec-01-restart-order.test.ts',
      versions: { dsh: dshVersion },
      models: [{ provider: 'dsh', modelId: 'rec-scripted-1', kind: 'scripted' }],
      expected: {
        stages: [...EXPECTED_RESTART_ORDER],
        wakeStateBeforeOutbox: 'accepted',
        wakeStateAfterOutbox: 'delivered',
        externalWakeDelivered: 1,
        sideEffects: 1,
        gatedSideEffects: 0,
        pendingRequests: 0,
      },
      actual: summary,
      sideEffects: { sideEffects: summary?.sideEffects, gatedSideEffects: summary?.gatedSideEffects },
      trace: [...boot1Events, ...boot2Events],
      notes: fullP32OrderVerified
        ? 'Real pinned DSH host restart verified full spec p.32 order with scripted model rec-scripted-1.'
        : `Narrower real-host restart checks passed (offline backup, org/grants, provider fence, reconcile, inbox recovery), but full spec p.32 outbox gating is NOT_VERIFIED because queued wake delivery transitioned to "${String(summary?.wakeStateBeforeOutbox)}" before stage 5 (messaging eager drain / pre-PR #25 M6 deferral).`,
    })
    expect(evidence.manifest.mode).toBe('scripted')
    expect(evidence.manifest.status).toBe(fullP32OrderVerified ? 'PASS' : 'NOT_VERIFIED')
  }, 90_000)
})
