/**
 * Regression tests for `@conductable/coordination` ADR-0012 Boot 2 recovery gating (`REC-01`):
 * - Decision auto-dispatch gating during recovery (omitted & explicit `true`) and restoration after Stage 5 ready.
 * - Stage 1 (`migration-backup`) registration/failure reporting when an explicit Stage 5 `recoveryReporter` is supplied.
 * - Stage 5 `failed` reporting when initial drain throws `UNAVAILABLE` or `AbortError`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY, type AccessPrincipalV1, type AccessServiceV1 } from '@conductable/api-v1/access'
import {
  asRequestId, commandPayloadDigest, ok,
  type IdentityNamespace, type IsoTimestamp, type RequestId, type Revision,
} from '@conductable/api-v1/common'
import {
  asEscalationPolicyId, COORDINATION_SERVICE_KEY,
  type CoordinationClientV1, type CoordinationRegistryV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  RECOVERY_GATE_SERVICE_KEY, RESTART_RECOVERY_STAGES,
  asNativeSessionId, asProviderInstanceId, makeSessionRef,
  type RecoveryGateObserverV1, type RecoveryStageRecordV1, type RecoveryStageStatusV1,
  type RestartRecoveryStageV1, type SessionClientV1,
} from '@conductable/api-v1/session'
import { CoordinationRepository, type LedgerContext } from '../domain/repository.js'
import { openCoordinationDb } from '../infra/sqlite.js'
import { apply as applyCoordination, type CoordinationPluginConfig } from '../index.js'

const REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry'
const SESSION_1 = makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId('sess-reg-1'))
const SESSION_2 = makeSessionRef(asProviderInstanceId('codex:local'), asNativeSessionId('sess-reg-2'))
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

const makeLedger = (reqId: string): LedgerContext => ({
  namespace: 'ns:owner' as IdentityNamespace,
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
    snapshot: () => ({
      stages: RESTART_RECOVERY_STAGES.map((s) => settled.get(s) ?? rec(s, 'pending')),
      transitions: [],
    }),
    waitFor: async (stage, options) => {
      const existing = settled.get(stage)
      if (existing && (existing.status === 'ready' || existing.status === 'degraded' || existing.status === 'failed')) {
        return existing
      }
      const p = ensure(stage)
      return await new Promise<RecoveryStageRecordV1>((resolve, reject) => {
        const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        if (options?.signal?.aborted) {
          onAbort()
          return
        }
        options?.signal?.addEventListener('abort', onAbort, { once: true })
        void p.then((r) => {
          options?.signal?.removeEventListener('abort', onAbort)
          resolve(r)
        })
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
    observer, registry, events,
    releaseStage: (stage: RestartRecoveryStageV1, status: 'ready' | 'degraded' | 'failed') => {
      ensure(stage)
      resolvers.get(stage)?.(rec(stage, status))
    },
  }
}

function createFakeContext(entries: ReadonlyArray<[string, unknown]>) {
  const provided = new Map<string, unknown>(entries)
  const cleanups: Array<() => Promise<void> | void> = []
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
    get: (k: string) => provided.get(k), provide: (k: string, v: unknown) => provided.set(k, v),
    effect: (fn: () => () => Promise<void> | void) => cleanups.push(fn()),
    logger: { warn: () => {} }, [ACCESS_SERVICE_KEY]: access,
  } as unknown as Context
  const openView = (participantId: ParticipantId): CoordinationClientV1 => {
    if (!openViewFn) throw new Error('coordination view provider not registered')
    return openViewFn({
      namespace: `ns:${participantId}` as IdentityNamespace,
      subject: { kind: 'participant', participantId, epoch: 1 },
      epoch: 1, issuedAt: T0, check: () => ok(undefined), authorize: async () => ok(undefined), onInvalidated: () => () => {},
    } as unknown as AccessPrincipalV1)
  }
  return {
    ctx, openView,
    getRegistry: () => provided.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1,
    dispose: async () => { for (const fn of cleanups.splice(0)) await fn() },
  }
}

function seedPendingReport(dbPath: string): void {
  const db = openCoordinationDb(dbPath)
  try {
    const repo = new CoordinationRepository(db)
    const created = repo.createTask(makeLedger('r-c'), 'lead-1' as ParticipantId, {
      requestId: asRequestId('r-c'), scopeId: 'scope-a' as ScopeId, title: 'Regression Task',
      goal: 'Test outbox error handling', mode: 'exclusive', completionCriteria: { summary: 'Done', requiresReviewer: false },
    })
    repo.submitReport(makeLedger('r-rep'), 'lead-1' as ParticipantId, {
      requestId: asRequestId('r-rep'), taskId: created.data.id, summary: 'pending',
    }, ['lead-1' as ParticipantId], 'queued')
  } finally {
    db.close()
  }
}

describe('@conductable/coordination recovery gate regressions (REC-01)', () => {
  for (const autoDispatchDecisionApply of [undefined, true] as const) {
    it(`queues Decision apply during recovery and restores auto-dispatch after Stage 5 ready (autoDispatchDecisionApply=${String(autoDispatchDecisionApply)})`, async () => {
      const gate = createFakeGate()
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
        [RECOVERY_GATE_SERVICE_KEY, gate.observer], [REPORTER_REGISTRY_KEY, gate.registry],
      ])
      try {
        applyCoordination(ctx, {
          dbPath: ':memory:', pollIntervalMs: 60_000,
          ...(autoDispatchDecisionApply !== undefined ? { autoDispatchDecisionApply } : {}),
          resolveSessionClient: () => fakeSessionClient, verifyNativeRequest: async () => ok(undefined), clock: () => T0,
        })
        getRegistry().register('escalationPolicy', {
          id: asEscalationPolicyId('pol-reg'),
          evaluate: () => ({
            route: [{ stageIndex: 0, approverId: 'lead-1' as ParticipantId, kind: 'human', domain: 'security' }],
            reason: 'lead approves',
          }),
        })
        const worker = openView('worker-1' as ParticipantId)
        const lead = openView('lead-1' as ParticipantId)
        const d1 = await worker.command('requestDecision', {
          requestId: asRequestId('dec-open-1'), scopeId: 'scope-a' as ScopeId, domain: 'security',
          target: SESSION_1, nativeRequestId: 'nreq-1', actionDigest: 'sha256:d1', sessionGeneration: 1, expiresAt: EXP,
        })
        expect(d1.ok).toBe(true)
        const r1 = await lead.command('respondDecision', {
          requestId: asRequestId('dec-resp-1'), decisionId: d1.ok ? d1.value.decision.id : ('' as never),
          revision: 0 as Revision, expectedActionDigest: 'sha256:d1', decision: { action: 'approve' },
        })
        expect(r1.ok).toBe(true)
        expect(appliedNativeRequests).toEqual([])
        gate.releaseStage('native-snapshot-reconcile', 'ready')
        await waitUntil(() => gate.events.includes('complete:conductable-coordination:outbox:ready'))
        expect(appliedNativeRequests).toEqual(['nreq-1'])
        gate.releaseStage('outbox', 'ready')
        await new Promise((r) => setTimeout(r, 20))
        const d2 = await worker.command('requestDecision', {
          requestId: asRequestId('dec-open-2'), scopeId: 'scope-a' as ScopeId, domain: 'security',
          target: SESSION_1, nativeRequestId: 'nreq-2', actionDigest: 'sha256:d2', sessionGeneration: 1, expiresAt: EXP,
        })
        expect(d2.ok).toBe(true)
        const r2 = await lead.command('respondDecision', {
          requestId: asRequestId('dec-resp-2'), decisionId: d2.ok ? d2.value.decision.id : ('' as never),
          revision: 0 as Revision, expectedActionDigest: 'sha256:d2', decision: { action: 'approve' },
        })
        expect(r2.ok).toBe(true)
        expect(appliedNativeRequests).toEqual(['nreq-1', 'nreq-2'])
      } finally {
        await dispose()
      }
    })
  }

  it('still registers and fails Stage 1 (migration-backup) on both DB failures when explicit Stage 5 recoveryReporter is supplied', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-s1-explicit-'))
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
        expect(() =>
          applyCoordination(fake.ctx, {
            ...config,
            recoveryReporter: { startOutbox: () => {}, completeOutbox: () => {} },
          }),
        ).toThrow()
        expect(gate.events).toEqual([
          'register:conductable-coordination:migration-backup',
          'start:conductable-coordination:migration-backup',
          'complete:conductable-coordination:migration-backup:failed',
        ])
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const errFactory of [
    () => Object.assign(new Error('delivery unavailable'), { code: 'UNAVAILABLE' }),
    () => Object.assign(new Error('delivery aborted'), { name: 'AbortError' }),
  ]) {
    it(`reports Stage 5 failed when initial outbox drain throws ${errFactory().name}/${String((errFactory() as { code?: string }).code ?? '')}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'coord-gate-s5-err-'))
      const dbPath = join(dir, 'coordination.sqlite')
      seedPendingReport(dbPath)
      const gate = createFakeGate()
      const fake = createFakeContext([
        [RECOVERY_GATE_SERVICE_KEY, gate.observer],
        [REPORTER_REGISTRY_KEY, gate.registry],
      ])
      try {
        applyCoordination(fake.ctx, {
          dbPath,
          pollIntervalMs: 10,
          deliverTaskReport: async () => {
            throw errFactory()
          },
        })
        gate.releaseStage('native-snapshot-reconcile', 'ready')
        await waitUntil(() => gate.events.includes('complete:conductable-coordination:outbox:failed'))
      } finally {
        await fake.dispose()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  it('hot-reload keeps live unexpired leases running and reclaims expired leases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-reload-leases-'))
    const dbPath = join(dir, 'coordination.sqlite')
    const db = openCoordinationDb(dbPath)
    let liveTaskId = ''
    let expiredTaskId = ''
    let liveLeaseId = ''
    try {
      const repo = new CoordinationRepository(db)
      const tLive = repo.createTask(makeLedger('tl'), 'lead-1' as ParticipantId, {
        requestId: asRequestId('tl'), scopeId: 'scope-a' as ScopeId, title: 'Live Task',
        goal: 'Stay running on reload', mode: 'exclusive', completionCriteria: { summary: 'Done', requiresReviewer: false },
      }).data
      const aLive = repo.claimAssignment(makeLedger('al'), 'worker-1' as ParticipantId, { requestId: asRequestId('al'), taskId: tLive.id }).data
      const rLive = repo.startRun(makeLedger('rl'), 'worker-1' as ParticipantId, {
        requestId: asRequestId('rl'), assignmentId: aLive.id, sessionRef: SESSION_1, maxAttempts: 2, reason: 'live',
      }, 1).data
      liveTaskId = tLive.id
      liveLeaseId = rLive.lease.leaseId

      const tExp = repo.createTask(makeLedger('te'), 'lead-1' as ParticipantId, {
        requestId: asRequestId('te'), scopeId: 'scope-a' as ScopeId, title: 'Expired Task',
        goal: 'Reclaim expired lease on reload', mode: 'exclusive', completionCriteria: { summary: 'Done', requiresReviewer: false },
      }).data
      const aExp = repo.claimAssignment(makeLedger('ae'), 'worker-2' as ParticipantId, { requestId: asRequestId('ae'), taskId: tExp.id }).data
      const rExp = repo.startRun(makeLedger('re'), 'worker-2' as ParticipantId, {
        requestId: asRequestId('re'), assignmentId: aExp.id, sessionRef: SESSION_2, maxAttempts: 2, reason: 'expired',
      }, 1).data
      expiredTaskId = tExp.id
      db.prepare('UPDATE execution_leases SET expires_at = ? WHERE lease_id = ?').run('2020-01-01T00:00:00.000Z', rExp.lease.leaseId)
    } finally {
      db.close()
    }

    const gate = createFakeGate({ 'migration-backup': 'ready', outbox: 'ready' })
    const fake = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gate.observer], [REPORTER_REGISTRY_KEY, gate.registry]])
    try {
      applyCoordination(fake.ctx, { dbPath, pollIntervalMs: 10 })
      const view = fake.openView('lead-1' as ParticipantId)
      const liveLease = await view.query('getSessionLease', { sessionRef: SESSION_1 })
      const liveRuns = await view.query('listRuns', { taskId: liveTaskId as never })
      const expLease = await view.query('getSessionLease', { sessionRef: SESSION_2 })
      const expRuns = await view.query('listRuns', { taskId: expiredTaskId as never })
      expect(liveLease.ok && liveLease.value?.leaseId).toBe(liveLeaseId)
      expect(liveRuns.ok && liveRuns.value.items[0]?.state).toBe('running')
      expect(expLease.ok && expLease.value).toBeNull()
      expect(expRuns.ok && expRuns.value.items[0]?.state).toBe('in-doubt')
    } finally {
      await fake.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const code of ['UNAVAILABLE', 'CONFLICT'] as const) {
    it(`catches startOutbox() ${code} without unhandled rejection, draining, or arming`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `coord-gate-start-${code}-`))
      const dbPath = join(dir, 'coordination.sqlite')
      seedPendingReport(dbPath)
      const gate = createFakeGate()
      const delivered: string[] = []
      const completions: string[] = []
      const unhandled: unknown[] = []
      const onUnhandled = (err: unknown) => unhandled.push(err)
      process.on('unhandledRejection', onUnhandled)
      const fake = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gate.observer], [REPORTER_REGISTRY_KEY, gate.registry]])
      try {
        applyCoordination(fake.ctx, {
          dbPath,
          pollIntervalMs: 10,
          deliverTaskReport: async (i) => void delivered.push(i.reportId),
          recoveryReporter: {
            startOutbox: () => { throw Object.assign(new Error(`start ${code}`), { code }) },
            completeOutbox: (o) => void completions.push(o),
          },
        })
        gate.releaseStage('native-snapshot-reconcile', 'ready')
        await new Promise((r) => setTimeout(r, 40))
        expect(unhandled).toEqual([])
        expect(delivered).toEqual([])
        expect(completions).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
        await fake.dispose()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  it('denies Decision auto-dispatch when gate is absent without standalone opt-in, and allows it with allowStandaloneWithoutGate', async () => {
    for (const mode of ['missing-gate-default', 'missing-gate-explicit-true', 'standalone-opt-in'] as const) {
      const applied: string[] = []
      const fakeSession = {
        command: async (name: string, input: { requestId: RequestId; nativeRequestId?: string }) => {
          if (name === 'resolveRequest' && input.nativeRequestId) {
            applied.push(input.nativeRequestId)
            const digest = await commandPayloadDigest('resolveRequest', input as never)
            return ok({
              requestId: input.requestId, operation: 'resolveRequest', payloadDigest: digest,
              state: 'completed', sessionId: SESSION_1.id, createdAt: T0, updatedAt: T0, replayed: false,
            })
          }
          return ok({ requestId: input.requestId })
        },
      } as unknown as SessionClientV1
      const fake = createFakeContext([])
      try {
        applyCoordination(fake.ctx, {
          dbPath: ':memory:',
          pollIntervalMs: 60_000,
          ...(mode === 'missing-gate-explicit-true' ? { autoDispatchDecisionApply: true } : {}),
          ...(mode === 'standalone-opt-in' ? { allowStandaloneWithoutGate: true } : {}),
          resolveSessionClient: () => fakeSession,
          verifyNativeRequest: async () => ok(undefined),
          clock: () => T0,
        })
        fake.getRegistry().register('escalationPolicy', {
          id: asEscalationPolicyId(`pol-${mode}`),
          evaluate: () => ({
            route: [{ stageIndex: 0, approverId: 'lead-1' as ParticipantId, kind: 'human', domain: 'security' }],
            reason: 'lead approves',
          }),
        })
        const d = await fake.openView('worker-1' as ParticipantId).command('requestDecision', {
          requestId: asRequestId(`open-${mode}`), scopeId: 'scope-a' as ScopeId, domain: 'security',
          target: SESSION_1, nativeRequestId: `nreq-${mode}`, actionDigest: 'sha256:m', sessionGeneration: 1, expiresAt: EXP,
        })
        expect(d.ok).toBe(true)
        const r = await fake.openView('lead-1' as ParticipantId).command('respondDecision', {
          requestId: asRequestId(`resp-${mode}`), decisionId: d.ok ? d.value.decision.id : ('' as never),
          revision: 0 as Revision, expectedActionDigest: 'sha256:m', decision: { action: 'approve' },
        })
        expect(r.ok).toBe(true)
        expect(applied).toEqual(mode === 'standalone-opt-in' ? [`nreq-${mode}`] : [])
      } finally {
        await fake.dispose()
      }
    }
  })

  it('Boot 2 Stage 5 preserves live leases created on the current boot while Stage 4 is held, and still fences pre-restart leases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-gate-curboot-'))
    const dbPath = join(dir, 'coordination.sqlite')
    const db = openCoordinationDb(dbPath)
    let staleTaskId = ''
    try {
      const repo = new CoordinationRepository(db)
      const tStale = repo.createTask(makeLedger('ts'), 'lead-1' as ParticipantId, {
        requestId: asRequestId('ts'), scopeId: 'scope-a' as ScopeId, title: 'Pre-restart Task',
        goal: 'Fence pre-restart lease', mode: 'exclusive', completionCriteria: { summary: 'Done', requiresReviewer: false },
      }).data
      const aStale = repo.claimAssignment(makeLedger('as'), 'worker-2' as ParticipantId, { requestId: asRequestId('as'), taskId: tStale.id }).data
      repo.startRun(makeLedger('rs'), 'worker-2' as ParticipantId, {
        requestId: asRequestId('rs'), assignmentId: aStale.id, sessionRef: SESSION_2, maxAttempts: 2, reason: 'previous boot',
      }, 1)
      staleTaskId = tStale.id
    } finally {
      db.close()
    }
    const gate = createFakeGate()
    const fake = createFakeContext([[RECOVERY_GATE_SERVICE_KEY, gate.observer], [REPORTER_REGISTRY_KEY, gate.registry]])
    try {
      applyCoordination(fake.ctx, { dbPath, pollIntervalMs: 10 })
      const lead = fake.openView('lead-1' as ParticipantId)
      const worker = fake.openView('worker-1' as ParticipantId)
      const tCur = await lead.command('createTask', {
        requestId: asRequestId('tc'), scopeId: 'scope-a' as ScopeId, title: 'Current Boot Task',
        goal: 'Keep current-boot lease', mode: 'exclusive', completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(tCur.ok).toBe(true)
      const aCur = await worker.command('claimAssignment', { requestId: asRequestId('ac'), taskId: tCur.ok ? tCur.value.data.id : ('' as never) })
      expect(aCur.ok).toBe(true)
      const rCur = await worker.command('startRun', {
        requestId: asRequestId('rc'), assignmentId: aCur.ok ? aCur.value.data.id : ('' as never),
        sessionRef: SESSION_1, maxAttempts: 2, reason: 'current boot',
      })
      expect(rCur.ok).toBe(true)
      const curLeaseId = rCur.ok ? rCur.value.data.lease.leaseId : ''
      const curTaskId = tCur.ok ? tCur.value.data.id : ('' as never)

      gate.releaseStage('native-snapshot-reconcile', 'ready')
      await waitUntil(() => gate.events.includes('complete:conductable-coordination:outbox:ready'))

      const curLease = await lead.query('getSessionLease', { sessionRef: SESSION_1 })
      const curRuns = await lead.query('listRuns', { taskId: curTaskId })
      const staleLease = await lead.query('getSessionLease', { sessionRef: SESSION_2 })
      const staleRuns = await lead.query('listRuns', { taskId: staleTaskId as never })
      expect(curLease.ok && curLease.value?.leaseId).toBe(curLeaseId)
      expect(curRuns.ok && curRuns.value.items[0]?.state).toBe('running')
      expect(staleLease.ok && staleLease.value).toBeNull()
      expect(staleRuns.ok && staleRuns.value.items[0]?.state).toBe('in-doubt')
    } finally {
      await fake.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
