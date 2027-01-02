/**
 * Facade & Cordis plugin wiring tests for `@conductable/coordination` Decision integration
 * (ADR-0011 §§2, 6, R05 DEC-01..03): verifies `createCoordinationRuntime` and `apply(ctx, config)`
 * route Decision queries/commands, `subscribeDecisions`, `register('escalationPolicy')`,
 * approving-principal `resolveRequest`/`commandStatus`/`request.closed` apply wiring,
 * fail-closed `UNAVAILABLE` reconciliation without a session port, and sanitized boundary errors.
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { AccessPrincipalV1, AccessServiceV1, BoundViewProviderV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  commandPayloadDigest,
  conductableError,
  fail,
  ok,
  type IdentityNamespace,
  type IsoTimestamp,
  type PayloadDigest,
  type RequestId,
  type Revision,
} from '@conductable/api-v1/common'
import {
  asEscalationPolicyId,
  COORDINATION_SERVICE_KEY,
  type CoordinationClientV1,
  type CoordinationRegistryV1,
  type DecisionEventV1,
  type EscalationPolicyV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type RuntimeEventV1,
  type SessionClientV1,
  type SessionRef,
} from '@conductable/api-v1/session'
import {
  apply,
  CoordinationRepository,
  createCoordinationRuntime,
  createDecisionService,
  openCoordinationDb,
  SqliteDecisionRepository,
} from '../index.js'

const DSH_PID = asProviderInstanceId('provider-dsh:local')
const TARGET: SessionRef = {
  id: toSessionId(DSH_PID, asNativeSessionId('worker-facade-1')),
  providerInstanceId: DSH_PID,
  nativeId: asNativeSessionId('worker-facade-1'),
}
const SCOPE = 'scope-facade' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const HUMAN_P = 'part-human' as ParticipantId
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

function makePrincipal(participantId: ParticipantId, valid = true): AccessPrincipalV1 {
  return {
    namespace: `ns:${participantId}` as IdentityNamespace,
    subject: { kind: 'participant', participantId, epoch: 1 },
    check: () => (valid ? ok(undefined) : fail(conductableError('FORBIDDEN', 'invalidated'))),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => undefined,
  } as unknown as AccessPrincipalV1
}

function makePolicy(id: string): EscalationPolicyV1 {
  return {
    id: asEscalationPolicyId(id),
    evaluate: () => ({
      route: [
        { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', domain: 'security' },
        { stageIndex: 1, approverId: HUMAN_P, kind: 'human', domain: 'security' },
      ],
      reason: 'lead -> human',
    }),
  }
}

describe('Coordination facade & Cordis apply() Decision wiring (ADR-0011)', () => {
  it('fails closed with UNAVAILABLE (and FORBIDDEN for invalidated principal) when decisionService is omitted', async () => {
    const db = openCoordinationDb(':memory:')
    const runtime = createCoordinationRuntime({ repository: new CoordinationRepository(db) })
    try {
      expect(() => runtime.registry.register('escalationPolicy', makePolicy('pol-missing'))).toThrow()
      const client = runtime.viewProvider.open(makePrincipal(WORKER_P))
      const q = await client.query('listPendingDecisions', {})
      expect(q.ok).toBe(false)
      if (!q.ok) expect(q.error.code).toBe('UNAVAILABLE')

      const invClient = runtime.viewProvider.open(makePrincipal(WORKER_P, false))
      const invQ = await invClient.query('listPendingDecisions', {})
      expect(invQ.ok).toBe(false)
      if (!invQ.ok) expect(invQ.error.code).toBe('FORBIDDEN')
    } finally {
      runtime.dispose()
      db.close()
    }
  })

  it('sanitizes thrown verifyNativeRequest errors and returns UNAVAILABLE when reconcileDecision lacks a session port', async () => {
    const provided = new Map<string, unknown>()
    const viewProviders: BoundViewProviderV1[] = []
    const cleanups: Array<() => void> = []
    const fakeCtx = {
      conductableAccessV1: {
        register: (_kind: string, provider: BoundViewProviderV1) => {
          viewProviders.push(provider)
          return () => undefined
        },
      } as Pick<AccessServiceV1, 'register'>,
      provide: (key: string, val: unknown) => provided.set(key, val),
      effect: (fn: () => () => void) => cleanups.push(fn()),
    } as unknown as Context

    let shouldThrow = true
    apply(fakeCtx, {
      dbPath: ':memory:',
      allowStandaloneWithoutGate: true,
      clock: () => T0,
      verifyNativeRequest: async () => {
        if (shouldThrow) throw new Error('test-verifier-failure')
        return ok(undefined)
      },
    })

    try {
      const registry = provided.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1
      const coordView = viewProviders.find(p => p.kind === 'coordination')
      if (!coordView || coordView.kind !== 'coordination') throw new Error('missing coordination view')
      registry.register('escalationPolicy', makePolicy('pol-err'))

      const worker = coordView.open(makePrincipal(WORKER_P))
      const lead = coordView.open(makePrincipal(LEAD_P))

      // Thrown verifier error must be sanitized (no raw sentinel message).
      const failed = await worker.command('requestDecision', {
        requestId: asRequestId('req-throw'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-throw',
        actionDigest: 'sha256:throw',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      expect(failed.ok).toBe(false)
      if (!failed.ok) expect(failed.error.code).toBe('UNAVAILABLE')
      expect(JSON.stringify(failed)).not.toContain('test-verifier-failure')

      // Without resolveSessionClient, reconcileDecision on a pending-apply decision must return UNAVAILABLE (no no-op ledger entry).
      shouldThrow = false
      const opened = await worker.command('requestDecision', {
        requestId: asRequestId('req-no-sess-open'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-no-sess',
        actionDigest: 'sha256:no-sess',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const approved = await lead.command('respondDecision', {
        requestId: asRequestId('req-no-sess-resp'),
        decisionId: opened.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:no-sess',
        decision: { action: 'approve' },
      })
      expect(approved.ok).toBe(true)
      const reconciled = await lead.command('reconcileDecision', {
        requestId: asRequestId('req-no-sess-rec'),
        decisionId: opened.value.decision.id,
      })
      expect(reconciled.ok).toBe(false)
      if (!reconciled.ok) expect(reconciled.error.code).toBe('UNAVAILABLE')
    } finally {
      for (const c of cleanups) c()
    }
  })

  it('wires dispatched -> request.closed -> commandStatus completed and disposes session subscription via Cordis apply()', async () => {
    const provided = new Map<string, unknown>()
    const viewProviders: BoundViewProviderV1[] = []
    const cleanups: Array<() => void> = []
    const sessionListeners = new Set<(ev: RuntimeEventV1) => void>()
    const resolveCalls: Array<{ readonly requestId: RequestId; readonly digest: PayloadDigest }> = []
    let commandStatusState: 'dispatched' | 'completed' = 'dispatched'

    const fakeSession: SessionClientV1 = {
      command: async (name: string, input: { readonly requestId: RequestId }) => {
        if (name === 'resolveRequest') {
          const digest = await commandPayloadDigest('resolveRequest', input as never)
          resolveCalls.push({ requestId: input.requestId, digest })
          return ok({
            requestId: input.requestId,
            operation: 'resolveRequest',
            payloadDigest: digest,
            state: 'dispatched',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        }
        return fail(conductableError('UNSUPPORTED', 'unsupported'))
      },
      query: async (name: string, input: { readonly requestId: RequestId }) => {
        if (name === 'commandStatus') {
          const recorded = resolveCalls.find(c => c.requestId === input.requestId)
          if (!recorded) return fail(conductableError('NOT_FOUND', 'not found'))
          return ok({
            requestId: input.requestId,
            operation: 'resolveRequest',
            payloadDigest: recorded.digest,
            state: commandStatusState,
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        }
        return fail(conductableError('UNSUPPORTED', 'unsupported'))
      },
      subscribe: () => () => undefined,
    } as unknown as SessionClientV1

    const fakeCtx = {
      conductableAccessV1: {
        register: (_kind: string, provider: BoundViewProviderV1) => {
          viewProviders.push(provider)
          return () => undefined
        },
      } as Pick<AccessServiceV1, 'register'>,
      provide: (key: string, val: unknown) => provided.set(key, val),
      effect: (fn: () => () => void) => cleanups.push(fn()),
    } as unknown as Context

    apply(fakeCtx, {
      dbPath: ':memory:',
      allowStandaloneWithoutGate: true,
      clock: () => T0,
      verifyNativeRequest: async () => ok(undefined),
      resolveSessionClient: () => fakeSession,
      subscribeSessionEvents: listener => {
        sessionListeners.add(listener)
        return () => { sessionListeners.delete(listener) }
      },
    })

    try {
      const registry = provided.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1
      const coordView = viewProviders.find(p => p.kind === 'coordination')
      if (!coordView || coordView.kind !== 'coordination') throw new Error('missing coordination view')
      registry.register('escalationPolicy', makePolicy('pol-cordis'))

      const worker: CoordinationClientV1 = coordView.open(makePrincipal(WORKER_P))
      const lead: CoordinationClientV1 = coordView.open(makePrincipal(LEAD_P))
      const human: CoordinationClientV1 = coordView.open(makePrincipal(HUMAN_P))

      const events: DecisionEventV1[] = []
      const unsub = lead.subscribeDecisions({ kinds: ['decision.opened', 'decision.escalated', 'decision.decided', 'decision.applyUpdated'] }, ev => {
        events.push(ev)
      })

      const opened = await worker.command('requestDecision', {
        requestId: asRequestId('req-facade-open'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-facade-1',
        actionDigest: 'sha256:facade-digest',
        sessionGeneration: 1,
        domain: 'security',
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      const escalated = await lead.command('escalateDecision', {
        requestId: asRequestId('req-facade-esc'),
        decisionId: decId,
        revision: 0 as Revision,
        reason: 'needs human review',
      })
      expect(escalated.ok).toBe(true)

      // Approving dispatches resolveRequest -> state 'dispatched', applyState remains 'pending'.
      const decided = await human.command('respondDecision', {
        requestId: asRequestId('req-facade-resp'),
        decisionId: decId,
        revision: 1 as Revision,
        expectedActionDigest: 'sha256:facade-digest',
        decision: { action: 'approve' },
      })
      expect(decided.ok).toBe(true)
      if (!decided.ok) return
      expect(resolveCalls).toHaveLength(1)
      expect(decided.value.decision.applyState).toBe('pending')

      // Correlated request.closed ('resolved') triggers commandStatus ('completed') -> applyState 'applied'.
      commandStatusState = 'completed'
      for (const listener of sessionListeners) {
        listener({
          kind: 'request.closed',
          source: 'native-event',
          providerInstanceId: DSH_PID,
          generation: 1,
          confidence: 'high',
          sequence: 1,
          occurredAt: T0,
          sessionRef: TARGET,
          nativeRequestId: 'nr-facade-1',
          requestGeneration: 1,
          status: 'resolved',
        })
      }
      await new Promise(r => setTimeout(r, 10))
      const afterClose = await human.query('getDecision', { decisionId: decId })
      expect(afterClose.ok).toBe(true)
      if (afterClose.ok) expect(afterClose.value.applyState).toBe('applied')
      expect(events.map(e => e.kind)).toContain('decision.applyUpdated')
      unsub()
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
    expect(sessionListeners.size).toBe(0)
  })

  it('stops redispatch and keeps applyState not-applied when external request.closed arrives before outbox dispatch', async () => {
    const db = openCoordinationDb(':memory:')
    const decisionRepo = new SqliteDecisionRepository({ dbPath: ':memory:' })
    const sessionListeners = new Set<(ev: RuntimeEventV1) => void>()
    let resolveCount = 0
    const fakeSession: SessionClientV1 = {
      command: async () => {
        resolveCount += 1
        return fail(conductableError('UNSUPPORTED', 'must not dispatch'))
      },
      query: async () => fail(conductableError('NOT_FOUND', 'no apply command exists')),
      subscribe: () => () => undefined,
    } as unknown as SessionClientV1

    const decisionService = createDecisionService({
      repository: decisionRepo,
      verifyNativeRequest: async () => ok(undefined),
      resolveSessionClient: () => fakeSession,
      clock: () => T0,
    })
    const runtime = createCoordinationRuntime({
      repository: new CoordinationRepository(db),
      decisionService,
      resolveSessionClient: () => fakeSession,
      subscribeSessionEvents: listener => {
        sessionListeners.add(listener)
        return () => { sessionListeners.delete(listener) }
      },
      autoDispatchDecisionApply: false,
    })

    try {
      runtime.registry.register('escalationPolicy', makePolicy('pol-ext-close'))
      const worker = runtime.viewProvider.open(makePrincipal(WORKER_P))
      const lead = runtime.viewProvider.open(makePrincipal(LEAD_P))

      const opened = await worker.command('requestDecision', {
        requestId: asRequestId('req-ext-open'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-ext-1',
        actionDigest: 'sha256:ext',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      const approved = await lead.command('respondDecision', {
        requestId: asRequestId('req-ext-resp'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:ext',
        decision: { action: 'approve' },
      })
      expect(approved.ok).toBe(true)
      expect(resolveCount).toBe(0)

      // External request.closed ('resolved') arrives BEFORE outbox dispatch.
      for (const listener of sessionListeners) {
        listener({
          kind: 'request.closed',
          source: 'native-event',
          providerInstanceId: DSH_PID,
          generation: 1,
          confidence: 'high',
          sequence: 1,
          occurredAt: T0,
          sessionRef: TARGET,
          nativeRequestId: 'nr-ext-1',
          requestGeneration: 1,
          status: 'resolved',
        })
      }
      await new Promise(r => setTimeout(r, 10))

      // Outbox processing must NOT dispatch resolveRequest; applyState must be 'not-applied'.
      await runtime.processOutboxOnce()
      expect(resolveCount).toBe(0)
      const got = await lead.query('getDecision', { decisionId: decId })
      expect(got.ok).toBe(true)
      if (got.ok) expect(got.value.applyState).toBe('not-applied')
    } finally {
      runtime.dispose()
      decisionService.dispose()
      decisionRepo.close()
      db.close()
    }
    expect(sessionListeners.size).toBe(0)
  })

  it('drains two approved decisions to idle when resolveRequest returns IN_DOUBT without starving the second or spinning', async () => {
    const db = openCoordinationDb(':memory:')
    const decisionRepo = new SqliteDecisionRepository({ dbPath: ':memory:' })
    const dispatchedNativeIds: string[] = []
    const fakeSession: SessionClientV1 = {
      command: async (name: string, input: { readonly nativeRequestId?: string }) => {
        if (name === 'resolveRequest' && input.nativeRequestId) {
          dispatchedNativeIds.push(input.nativeRequestId)
          return fail(conductableError('IN_DOUBT', 'uncertain dispatch'))
        }
        return fail(conductableError('UNSUPPORTED', 'unsupported'))
      },
      query: async () => fail(conductableError('NOT_FOUND', 'not found')),
      subscribe: () => () => undefined,
    } as unknown as SessionClientV1

    const decisionService = createDecisionService({
      repository: decisionRepo,
      verifyNativeRequest: async () => ok(undefined),
      resolveSessionClient: () => fakeSession,
      clock: () => T0,
    })
    const runtime = createCoordinationRuntime({
      repository: new CoordinationRepository(db),
      decisionService,
      resolveSessionClient: () => fakeSession,
      autoDispatchDecisionApply: false,
    })

    try {
      runtime.registry.register('escalationPolicy', makePolicy('pol-two-indoubt'))
      const worker = runtime.viewProvider.open(makePrincipal(WORKER_P))
      const lead = runtime.viewProvider.open(makePrincipal(LEAD_P))

      const open1 = await worker.command('requestDecision', {
        requestId: asRequestId('req-id-open-1'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-indoubt-1',
        actionDigest: 'sha256:indoubt-1',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      const open2 = await worker.command('requestDecision', {
        requestId: asRequestId('req-id-open-2'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-indoubt-2',
        actionDigest: 'sha256:indoubt-2',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      if (!open1.ok || !open2.ok) throw new Error('expected both opens ok')

      const app1 = await lead.command('respondDecision', {
        requestId: asRequestId('req-id-resp-1'),
        decisionId: open1.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:indoubt-1',
        decision: { action: 'approve' },
      })
      // Idempotent retry before draining must preserve queued dispatch membership (never drop nr-indoubt-1).
      const app1Retry = await lead.command('respondDecision', {
        requestId: asRequestId('req-id-resp-1'),
        decisionId: open1.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:indoubt-1',
        decision: { action: 'approve' },
      })
      expect(app1Retry.ok && app1Retry.value.replayed).toBe(true)
      const app2 = await lead.command('respondDecision', {
        requestId: asRequestId('req-id-resp-2'),
        decisionId: open2.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:indoubt-2',
        decision: { action: 'approve' },
      })
      expect(app1.ok && app2.ok).toBe(true)

      expect(await runtime.processOutboxOnce()).toBe('processed')
      expect(await runtime.processOutboxOnce()).toBe('processed')
      expect(await runtime.processOutboxOnce()).toBe('idle')
      expect(dispatchedNativeIds).toEqual(['nr-indoubt-1', 'nr-indoubt-2'])

      const d1 = await lead.query('getDecision', { decisionId: open1.value.decision.id })
      const d2 = await lead.query('getDecision', { decisionId: open2.value.decision.id })
      expect(d1.ok && d1.value.applyState === 'in-doubt').toBe(true)
      expect(d2.ok && d2.value.applyState === 'in-doubt').toBe(true)
    } finally {
      runtime.dispose()
      decisionService.dispose()
      decisionRepo.close()
      db.close()
    }
  })
})
