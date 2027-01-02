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
const SESSION_1 = makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId('sess-reg-1'))
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

function createFakeGate() {
  const resolvers = new Map<RestartRecoveryStageV1, (rec: RecoveryStageRecordV1) => void>()
  const settled = new Map<RestartRecoveryStageV1, RecoveryStageRecordV1>()
  const promises = new Map<RestartRecoveryStageV1, Promise<RecoveryStageRecordV1>>()
  const events: string[] = []
  const rec = (stage: RestartRecoveryStageV1, status: RecoveryStageStatusV1): RecoveryStageRecordV1 => ({
    stage,
    status,
    startSeq: status === 'pending' ? null : 1,
    completeSeq: status === 'pending' || status === 'running' ? null : 2,
    startedAt: status === 'pending' ? null : T0,
    completedAt: status === 'pending' || status === 'running' ? null : T0,
  })
  const ensure = (stage: RestartRecoveryStageV1) => {
    if (!promises.has(stage)) {
      promises.set(
        stage,
        new Promise<RecoveryStageRecordV1>((resolve) => {
          resolvers.set(stage, (r) => {
            settled.set(stage, r)
            resolve(r)
          })
        }),
      )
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
    observer,
    registry,
    events,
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
    get: (k: string) => provided.get(k),
    provide: (k: string, v: unknown) => provided.set(k, v),
    effect: (fn: () => () => Promise<void> | void) => cleanups.push(fn()),
    logger: { warn: () => {} },
    [ACCESS_SERVICE_KEY]: access,
  } as unknown as Context

  const openView = (participantId: ParticipantId): CoordinationClientV1 => {
    if (!openViewFn) throw new Error('coordination view provider not registered')
    return openViewFn({
      namespace: `ns:${participantId}` as IdentityNamespace,
      subject: { kind: 'participant', participantId, epoch: 1 },
      epoch: 1,
      issuedAt: T0,
      check: () => ok(undefined),
      authorize: async () => ok(undefined),
      onInvalidated: () => () => {},
    } as unknown as AccessPrincipalV1)
  }
  return {
    ctx,
    openView,
    getRegistry: () => provided.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1,
    dispose: async () => {
      for (const fn of cleanups.splice(0)) await fn()
    },
  }
}

function seedPendingReport(dbPath: string): void {
  const db = openCoordinationDb(dbPath)
  try {
    const repo = new CoordinationRepository(db)
    const ledger = (reqId: string): LedgerContext => ({
      namespace: 'ns:owner' as IdentityNamespace,
      requestId: asRequestId(reqId),
      commandName: 'test',
      payloadDigest: `digest:${reqId}`,
    })
    const created = repo.createTask(ledger('r-c'), 'lead-1' as ParticipantId, {
      requestId: asRequestId('r-c'),
      scopeId: 'scope-a' as ScopeId,
      title: 'Regression Task',
      goal: 'Test outbox error handling',
      mode: 'exclusive',
      completionCriteria: { summary: 'Done', requiresReviewer: false },
    })
    repo.submitReport(
      ledger('r-rep'),
      'lead-1' as ParticipantId,
      { requestId: asRequestId('r-rep'), taskId: created.data.id, summary: 'pending' },
      ['lead-1' as ParticipantId],
      'queued',
    )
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
              requestId: input.requestId,
              operation: 'resolveRequest',
              payloadDigest: digest,
              state: 'completed',
              sessionId: SESSION_1.id,
              createdAt: T0,
              updatedAt: T0,
              replayed: false,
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
          dbPath: ':memory:',
          pollIntervalMs: 60_000,
          ...(autoDispatchDecisionApply !== undefined ? { autoDispatchDecisionApply } : {}),
          resolveSessionClient: () => fakeSessionClient,
          verifyNativeRequest: async () => ok(undefined),
          clock: () => T0,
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

        // Decision 1 resolved while Stage 4 is still pending -> zero dispatches before Stage 4 release.
        const d1 = await worker.command('requestDecision', {
          requestId: asRequestId('dec-open-1'),
          scopeId: 'scope-a' as ScopeId,
          domain: 'security',
          target: SESSION_1,
          nativeRequestId: 'nreq-1',
          actionDigest: 'sha256:d1',
          sessionGeneration: 1,
          expiresAt: EXP,
        })
        expect(d1.ok).toBe(true)
        const r1 = await lead.command('respondDecision', {
          requestId: asRequestId('dec-resp-1'),
          decisionId: d1.ok ? d1.value.decision.id : ('' as never),
          revision: 0 as Revision,
          expectedActionDigest: 'sha256:d1',
          decision: { action: 'approve' },
        })
        expect(r1.ok).toBe(true)
        expect(appliedNativeRequests).toEqual([])

        // Release Stage 4 -> Stage 5 drains Decision 1 exactly once.
        gate.releaseStage('native-snapshot-reconcile', 'ready')
        await waitUntil(() => gate.events.includes('complete:conductable-coordination:outbox:ready'))
        expect(appliedNativeRequests).toEqual(['nreq-1'])

        // Release aggregate Stage 5 -> immediate auto-dispatch is restored without waiting on the 60s poll timer.
        gate.releaseStage('outbox', 'ready')
        await new Promise((r) => setTimeout(r, 20))
        const d2 = await worker.command('requestDecision', {
          requestId: asRequestId('dec-open-2'),
          scopeId: 'scope-a' as ScopeId,
          domain: 'security',
          target: SESSION_1,
          nativeRequestId: 'nreq-2',
          actionDigest: 'sha256:d2',
          sessionGeneration: 1,
          expiresAt: EXP,
        })
        expect(d2.ok).toBe(true)
        const r2 = await lead.command('respondDecision', {
          requestId: asRequestId('dec-resp-2'),
          decisionId: d2.ok ? d2.value.decision.id : ('' as never),
          revision: 0 as Revision,
          expectedActionDigest: 'sha256:d2',
          decision: { action: 'approve' },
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
})
