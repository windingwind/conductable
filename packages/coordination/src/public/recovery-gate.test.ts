/**
 * Contract & unit tests for `@conductable/coordination` ADR-0012 Boot 2 recovery gating (`REC-01`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY, type AccessPrincipalV1, type AccessServiceV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  commandPayloadDigest,
  ok,
  type IdentityNamespace,
  type IsoTimestamp,
  type RequestId,
  type Revision,
} from '@conductable/api-v1/common'
import {
  asEscalationPolicyId,
  COORDINATION_SERVICE_KEY,
  type CoordinationClientV1,
  type CoordinationRegistryV1,
  type EscalationPolicyV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  RECOVERY_GATE_SERVICE_KEY,
  RESTART_RECOVERY_STAGES,
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type RecoveryGateObserverV1,
  type RecoveryStageRecordV1,
  type RecoveryStageStatusV1,
  type RestartRecoveryStageV1,
  type SessionClientV1,
} from '@conductable/api-v1/session'
import { CoordinationRepository, type LedgerContext } from '../domain/repository.js'
import { openCoordinationDb } from '../infra/sqlite.js'
import { apply as applyCoordination, type CoordinationPluginConfig } from '../index.js'

const REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry'
const SESSION_1 = makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId('sess-1'))
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

const makeLedger = (ns: string, reqId: string): LedgerContext => ({
  namespace: ns as IdentityNamespace,
  requestId: asRequestId(reqId),
  commandName: 'test',
  payloadDigest: `digest:${reqId}`,
})

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function createFakeGate(initial?: Partial<Record<RestartRecoveryStageV1, RecoveryStageStatusV1>>) {
  const resolvers = new Map<RestartRecoveryStageV1, (rec: RecoveryStageRecordV1) => void>()
  const settled = new Map<RestartRecoveryStageV1, RecoveryStageRecordV1>()
  const promises = new Map<RestartRecoveryStageV1, Promise<RecoveryStageRecordV1>>()
  const events: string[] = []
  const abortedStages: RestartRecoveryStageV1[] = []

  const rec = (stage: RestartRecoveryStageV1, status: RecoveryStageStatusV1): RecoveryStageRecordV1 => ({
    stage, status,
    startSeq: status === 'pending' ? null : 1,
    completeSeq: status === 'pending' || status === 'running' ? null : 2,
    startedAt: status === 'pending' ? null : T0,
    completedAt: status === 'pending' || status === 'running' ? null : T0,
  })
  if (initial) {
    for (const [s, st] of Object.entries(initial) as Array<[RestartRecoveryStageV1, RecoveryStageStatusV1]>) {
      if (st && st !== 'pending') settled.set(s, rec(s, st))
    }
  }
  const ensure = (stage: RestartRecoveryStageV1) => {
    if (!promises.has(stage)) {
      promises.set(stage, new Promise<RecoveryStageRecordV1>((resolve) => {
        resolvers.set(stage, (r) => { settled.set(stage, r); resolve(r) })
      }))
    }
    return promises.get(stage)!
  }
  const observer: RecoveryGateObserverV1 = {
    snapshot: () => ({ stages: RESTART_RECOVERY_STAGES.map((s) => settled.get(s) ?? rec(s, 'pending')), transitions: [] }),
    waitFor: async (stage, options) => {
      const existing = settled.get(stage)
      if (existing && (existing.status === 'ready' || existing.status === 'degraded' || existing.status === 'failed')) {
        return existing
      }
      const p = ensure(stage)
      return await new Promise<RecoveryStageRecordV1>((resolve, reject) => {
        const onAbort = () => {
          abortedStages.push(stage)
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        }
        if (options?.signal?.aborted) { onAbort(); return }
        options?.signal?.addEventListener('abort', onAbort, { once: true })
        void p.then((r) => { options?.signal?.removeEventListener('abort', onAbort); resolve(r) })
      })
    },
    subscribe: () => () => {},
  }
  const registry = {
    registerOwner: (ownerId: string, stages: readonly RestartRecoveryStageV1[]) => {
      events.push(`register:${ownerId}:${stages.join(',')}`)
      return {
        start: (stage: RestartRecoveryStageV1) => events.push(`start:${ownerId}:${stage}`),
        complete: (stage: RestartRecoveryStageV1, outcome: 'ready' | 'degraded' | 'failed') =>
          events.push(`complete:${ownerId}:${stage}:${outcome}`),
      }
    },
  }
  return {
    observer, registry, events, abortedStages,
    releaseStage: (stage: RestartRecoveryStageV1, status: 'ready' | 'degraded' | 'failed') => {
      ensure(stage)
      resolvers.get(stage)?.(rec(stage, status))
    },
  }
}

function makePrincipal(participantId?: ParticipantId): AccessPrincipalV1 {
  return {
    namespace: (participantId ? `ns:${participantId}` : 'local') as IdentityNamespace,
    subject: participantId
      ? { kind: 'participant', participantId, epoch: 1 }
      : { kind: 'localOwner' },
    epoch: 1,
    issuedAt: T0,
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => {},
  } as unknown as AccessPrincipalV1
}

function createFakeContext(entries: ReadonlyArray<[string, unknown]>) {
  const provided = new Map<string, unknown>(entries)
  const cleanups: Array<() => Promise<void> | void> = []
  const warnings: string[] = []
  let openViewFn: ((principal: AccessPrincipalV1) => CoordinationClientV1) | undefined

  const access = {
    register(kind: string, provider: unknown) {
      const p = provider as { kind?: string; open?: (principal: AccessPrincipalV1) => CoordinationClientV1 }
      if (kind === 'view' && p?.kind === 'coordination' && typeof p.open === 'function') openViewFn = p.open
      return () => {}
    },
  } as unknown as AccessServiceV1
  provided.set(ACCESS_SERVICE_KEY, access)

  const ctx = {
    get: (k: string) => provided.get(k),
    provide: (k: string, v: unknown) => provided.set(k, v),
    effect: (fn: () => () => Promise<void> | void) => cleanups.push(fn()),
    logger: { warn: (msg: string) => warnings.push(msg) },
    [ACCESS_SERVICE_KEY]: access,
  } as unknown as Context

  const openView = (participantId?: ParticipantId): CoordinationClientV1 => {
    if (!openViewFn) throw new Error('coordination view provider not registered')
    return openViewFn(makePrincipal(participantId))
  }
  return {
    ctx, warnings, openView,
    getRegistry: () => provided.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1,
    dispose: async () => { for (const fn of cleanups.splice(0)) await fn() },
  }
}

function seedRestartFixture(dbPath: string): { taskId: string; runId: string } {
  const db = openCoordinationDb(dbPath)
  try {
    const repo = new CoordinationRepository(db)
    const created = repo.createTask(makeLedger('ns:owner', 'r-create'), 'lead-1' as ParticipantId, {
      requestId: asRequestId('r-create'), scopeId: 'scope-a' as ScopeId, title: 'Recovery Task',
      goal: 'Verify Stage 5 gate', mode: 'exclusive', completionCriteria: { summary: 'Done', requiresReviewer: false },
    })
    const claimed = repo.claimAssignment(makeLedger('ns:w1', 'r-claim'), 'worker-1' as ParticipantId, {
      requestId: asRequestId('r-claim'), taskId: created.data.id,
    })
    const started = repo.startRun(makeLedger('ns:w1', 'r-start'), 'worker-1' as ParticipantId, {
      requestId: asRequestId('r-start'), assignmentId: claimed.data.id, sessionRef: SESSION_1, maxAttempts: 3, reason: 'before restart',
    }, 1)
    repo.submitReport(makeLedger('ns:w1', 'r-report'), 'worker-1' as ParticipantId, {
      requestId: asRequestId('r-report'), taskId: created.data.id, assignmentId: claimed.data.id,
      runId: started.data.run.id, summary: 'pending report before crash',
    }, ['lead-1' as ParticipantId], 'queued')
    return { taskId: created.data.id, runId: started.data.run.id }
  } finally {
    db.close()
  }
}

describe('@conductable/coordination ADR-0012 recovery gate (REC-01)', () => {
  it('registers Stage 1 + Stage 5, holds reconcile/outbox + decision dispatch until Stage 4 ready, drains both, then arms timer after aggregate Stage 5 ready', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-order-'))
    const dbPath = join(dir, 'coordination.sqlite')
    const seeded = seedRestartFixture(dbPath)
    const gate = createFakeGate()
    const delivered: string[] = []
    const appliedNativeRequests: string[] = []
      const fakeSessionClient = {
      command: async (name: string, input: { requestId: RequestId; nativeRequestId?: string }) => {
        if (name === 'resolveRequest' && input.nativeRequestId) {
          appliedNativeRequests.push(input.nativeRequestId)
          const digest = await commandPayloadDigest('resolveRequest', input as never)
          return ok({
            requestId: input.requestId, operation: 'resolveRequest', payloadDigest: digest,
            state: 'completed', sessionId: SESSION_1.id, createdAt: T0, updatedAt: T0, replayed: false,
          })
        }
        return ok({ requestId: input.requestId })
      },
    } as unknown as SessionClientV1
    const { ctx, openView, getRegistry, dispose } = createFakeContext([
      [RECOVERY_GATE_SERVICE_KEY, gate.observer],
      [REPORTER_REGISTRY_KEY, gate.registry],
    ])

    try {
      applyCoordination(ctx, {
        dbPath,
        pollIntervalMs: 10,
        autoDispatchDecisionApply: false,
        restartReconcileOptions: { activeProviderGenerations: { 'claude:local': 2 } },
        resolveSessionClient: () => fakeSessionClient,
        verifyNativeRequest: async () => ok(undefined),
        clock: () => T0,
        deliverTaskReport: async (input) => {
          delivered.push(input.reportId)
        },
      })

      expect(gate.events).toEqual([
        'register:conductable-coordination:migration-backup,outbox',
        'start:conductable-coordination:migration-backup',
        'complete:conductable-coordination:migration-backup:ready',
      ])

      // Queue a decided decision pending apply-dispatch while Stage 4 is still pending.
      const policy: EscalationPolicyV1 = {
        id: asEscalationPolicyId('pol-gate'),
        evaluate: () => ({
          route: [{ stageIndex: 0, approverId: 'lead-1' as ParticipantId, kind: 'human', domain: 'security' }],
          reason: 'lead approves',
        }),
      }
      getRegistry().register('escalationPolicy', policy)
      const workerView = openView('worker-1' as ParticipantId)
      const leadView = openView('lead-1' as ParticipantId)
      const openedDec = await workerView.command('requestDecision', {
        requestId: asRequestId('dec-create-1'),
        scopeId: 'scope-a' as ScopeId,
        domain: 'security',
        target: SESSION_1,
        nativeRequestId: 'nreq-1',
        actionDigest: 'sha256:digest-1',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      expect(openedDec.ok).toBe(true)
      const decidedDec = await leadView.command('respondDecision', {
        requestId: asRequestId('dec-resolve-1'),
        decisionId: openedDec.ok ? openedDec.value.decision.id : ('' as never),
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:digest-1',
        decision: { action: 'approve' },
      })
      expect(decidedDec.ok).toBe(true)

      // While Stage 4 is pending: no reconcile, no outbox drain, no decision apply-dispatch.
      await new Promise((r) => setTimeout(r, 30))
      const ownerView = openView()
      const runsBefore = await ownerView.query('listRuns', { taskId: seeded.taskId as never })
      expect(runsBefore.ok && runsBefore.value.items[0]?.state).toBe('running')
      expect(delivered).toHaveLength(0)
      expect(appliedNativeRequests).toHaveLength(0)

      // Release Stage 4 -> reconcile + task outbox + pending decision apply-dispatch run, then Stage 5 ready.
      gate.releaseStage('native-snapshot-reconcile', 'ready')
      await waitUntil(() => gate.events.includes('complete:conductable-coordination:outbox:ready'))

      expect(delivered).toHaveLength(1)
      expect(appliedNativeRequests).toEqual(['nreq-1'])
      const runsAfter = await ownerView.query('listRuns', { taskId: seeded.taskId as never })
      expect(runsAfter.ok && runsAfter.value.items[0]?.state).toBe('in-doubt')

      // Recurring timer must stay unarmed until aggregate Stage 5 (`outbox`) is ready.
      const secondReport = await ownerView.command('submitReport', {
        requestId: asRequestId('r-report-2'),
        taskId: seeded.taskId as never,
        summary: 'after owner ready, before aggregate Stage 5',
        recipients: ['lead-1' as ParticipantId],
      })
      expect(secondReport.ok).toBe(true)
      await new Promise((r) => setTimeout(r, 35))
      expect(delivered).toHaveLength(1)

      // Release aggregate Stage 5 -> recurring timer arms and drains the new outbox item.
      gate.releaseStage('outbox', 'ready')
      await waitUntil(() => delivered.length === 2)
    } finally {
      await dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('proceeds into Stage 5 when Stage 4 completes degraded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-degraded-'))
    const dbPath = join(dir, 'coordination.sqlite')
    seedRestartFixture(dbPath)
    const gate = createFakeGate()
    const delivered: string[] = []
    const { ctx, dispose } = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gate.observer], [REPORTER_REGISTRY_KEY, gate.registry]])
    try {
      applyCoordination(ctx, { dbPath, pollIntervalMs: 10, deliverTaskReport: async (i) => void delivered.push(i.reportId) })
      gate.releaseStage('native-snapshot-reconcile', 'degraded')
      await waitUntil(() => gate.events.includes('complete:conductable-coordination:outbox:ready'))
      expect(delivered).toHaveLength(1)
    } finally {
      await dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails Stage 1 (migration-backup) closed when coordination.sqlite or coordination-decisions.sqlite fails to open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-s1-fail-'))
    try {
      for (const config of [
        { dbPath: dir },
        { dbPath: join(dir, 'coordination.sqlite'), decisionDbPath: dir },
      ] satisfies CoordinationPluginConfig[]) {
        const gate = createFakeGate()
        const fake = createFakeContext([
          [RECOVERY_GATE_SERVICE_KEY, gate.observer],
          [REPORTER_REGISTRY_KEY, gate.registry],
        ])
        expect(() => applyCoordination(fake.ctx, config)).toThrow()
        expect(gate.events).toEqual([
          'register:conductable-coordination:migration-backup,outbox',
          'start:conductable-coordination:migration-backup',
          'complete:conductable-coordination:migration-backup:failed',
        ])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed when Stage 4 fails, Stage 5 is already failed, or gate/reporter is absent; allows standalone opt-in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-failclosed-'))
    const dbPath = join(dir, 'coordination.sqlite')
    seedRestartFixture(dbPath)
    try {
      // 1. Stage 4 fails -> fail closed.
      const g4 = createFakeGate()
      const d4: string[] = []
      const f4 = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, g4.observer], [REPORTER_REGISTRY_KEY, g4.registry]])
      applyCoordination(f4.ctx, { dbPath, pollIntervalMs: 10, deliverTaskReport: async (i) => void d4.push(i.reportId) })
      g4.releaseStage('native-snapshot-reconcile', 'failed')
      await new Promise((r) => setTimeout(r, 35))
      expect(d4).toHaveLength(0)
      expect(g4.events.some((e) => e.includes(':outbox'))).toBe(false)
      await f4.dispose()

      // 2. Stage 5 already failed -> fail closed.
      const g5 = createFakeGate({ 'migration-backup': 'ready', outbox: 'failed' })
      const d5: string[] = []
      const f5 = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, g5.observer], [REPORTER_REGISTRY_KEY, g5.registry]])
      applyCoordination(f5.ctx, { dbPath, pollIntervalMs: 10, deliverTaskReport: async (i) => void d5.push(i.reportId) })
      await new Promise((r) => setTimeout(r, 35))
      expect(d5).toHaveLength(0)
      expect(f5.warnings.some((w) => w.includes('Stage 5 (outbox) is already failed'))).toBe(true)
      await f5.dispose()

      // 3. Gate absent without allowStandaloneWithoutGate -> fail closed.
      const dNoGate: string[] = []
      const fNoGate = createFakeContext([])
      applyCoordination(fNoGate.ctx, { dbPath, pollIntervalMs: 10, deliverTaskReport: async (i) => void dNoGate.push(i.reportId) })
      await new Promise((r) => setTimeout(r, 35))
      expect(dNoGate).toHaveLength(0)
      expect(fNoGate.warnings.some((w) => w.includes('conductableRecoveryGateV1 is absent'))).toBe(true)
      await fNoGate.dispose()

      // 4. Gate present without reporter handle -> fail closed.
      const gNoRep = createFakeGate({ 'migration-backup': 'ready' })
      const dNoRep: string[] = []
      const fNoRep = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gNoRep.observer]])
      applyCoordination(fNoRep.ctx, { dbPath, pollIntervalMs: 10, deliverTaskReport: async (i) => void dNoRep.push(i.reportId) })
      gNoRep.releaseStage('native-snapshot-reconcile', 'ready')
      await new Promise((r) => setTimeout(r, 35))
      expect(dNoRep).toHaveLength(0)
      expect(fNoRep.warnings.some((w) => w.includes('without a Stage 5 reporter handle'))).toBe(true)
      await fNoRep.dispose()

      // 5. Explicit standalone opt-in drains without a gate.
      const dStandalone: string[] = []
      const fStandalone = createFakeContext([])
      applyCoordination(fStandalone.ctx, {
        dbPath,
        pollIntervalMs: 10,
        allowStandaloneWithoutGate: true,
        deliverTaskReport: async (i) => void dStandalone.push(i.reportId),
      })
      await waitUntil(() => dStandalone.length === 1)
      await fStandalone.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports hot-reload when Stage 5 is already ready and reports Stage 5 failed when initial drain throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-reload-fail-'))
    const dbPath = join(dir, 'coordination.sqlite')
    seedRestartFixture(dbPath)
    try {
      const gFail = createFakeGate()
      let failCalls = 0
      const fFail = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gFail.observer], [REPORTER_REGISTRY_KEY, gFail.registry]])
      applyCoordination(fFail.ctx, {
        dbPath,
        pollIntervalMs: 10,
        deliverTaskReport: async () => {
          failCalls += 1
          throw new Error('delivery boom')
        },
      })
      gFail.releaseStage('native-snapshot-reconcile', 'ready')
      await waitUntil(() => gFail.events.includes('complete:conductable-coordination:outbox:failed'))
      await new Promise((r) => setTimeout(r, 35))
      expect(failCalls).toBe(1)
      await fFail.dispose()

      const gReload = createFakeGate({ 'migration-backup': 'ready', outbox: 'ready' })
      const dReload: string[] = []
      const fReload = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gReload.observer], [REPORTER_REGISTRY_KEY, gReload.registry]])
      applyCoordination(fReload.ctx, { dbPath, pollIntervalMs: 10, deliverTaskReport: async (i) => void dReload.push(i.reportId) })
      await waitUntil(() => dReload.length === 1)
      expect(gReload.events).toEqual([])
      await fReload.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('cancels pending Stage 4 wait cleanly on dispose and awaits in-flight drain before closing DBs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-dispose-'))
    const dbPath = join(dir, 'coordination.sqlite')
    seedRestartFixture(dbPath)
    try {
      const gA = createFakeGate()
      const dA: string[] = []
      const fA = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gA.observer], [REPORTER_REGISTRY_KEY, gA.registry]])
      applyCoordination(fA.ctx, { dbPath, pollIntervalMs: 10, deliverTaskReport: async (i) => void dA.push(i.reportId) })
      await fA.dispose()
      expect(gA.abortedStages).toEqual(['native-snapshot-reconcile'])
      expect(dA).toHaveLength(0)
      expect(gA.events.some((e) => e.startsWith('start:conductable-coordination:outbox'))).toBe(false)

      const gB = createFakeGate()
      let releaseHandler!: () => void
      let started = false
      let finished = false
      const fB = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gB.observer], [REPORTER_REGISTRY_KEY, gB.registry]])
      applyCoordination(fB.ctx, {
        dbPath,
        pollIntervalMs: 10,
        deliverTaskReport: async () => {
          started = true
          await new Promise<void>((resolve) => { releaseHandler = resolve })
          finished = true
        },
      })
      gB.releaseStage('native-snapshot-reconcile', 'ready')
      await waitUntil(() => started)
      let disposed = false
      const disposePromise = fB.dispose().then(() => { disposed = true })
      await new Promise((r) => setTimeout(r, 25))
      expect(disposed).toBe(false)
      releaseHandler()
      await disposePromise
      expect(finished).toBe(true)
      expect(disposed).toBe(true)
      expect(gB.events.some((e) => e.includes('complete:conductable-coordination:outbox'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
