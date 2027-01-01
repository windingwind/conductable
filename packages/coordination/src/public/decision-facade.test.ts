/**
 * Facade & Cordis plugin wiring tests for `@conductable/coordination` Decision integration
 * (ADR-0011, R05 DEC-01..03): verifies `createCoordinationRuntime` and `apply(ctx, config)`
 * route Decision queries, commands, `subscribeDecisions`, and `register('escalationPolicy')`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { AccessPrincipalV1, AccessServiceV1, BoundViewProviderV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  ok,
  type IdentityNamespace,
  type IsoTimestamp,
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
import { asNativeSessionId, asProviderInstanceId, toSessionId, type SessionRef } from '@conductable/api-v1/session'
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
const EXP = '2028-01-01T00:00:00.000Z' as IsoTimestamp

function makePrincipal(participantId: ParticipantId): AccessPrincipalV1 {
  return {
    namespace: `ns:${participantId}` as IdentityNamespace,
    subject: { kind: 'participant', participantId, epoch: 1 },
    check: () => ok(undefined),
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
  it('fails closed with UNAVAILABLE when decisionService is omitted from createCoordinationRuntime', async () => {
    const db = openCoordinationDb(':memory:')
    const runtime = createCoordinationRuntime({ repository: new CoordinationRepository(db) })
    try {
      expect(() => runtime.registry.register('escalationPolicy', makePolicy('pol-missing'))).toThrow()
      const client = runtime.viewProvider.open(makePrincipal(WORKER_P))
      const q = await client.query('listPendingDecisions', {})
      expect(q.ok).toBe(false)
      if (!q.ok) expect(q.error.code).toBe('UNAVAILABLE')
      const c = await client.command('requestDecision', {
        requestId: asRequestId('req-unavail'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-1',
        actionDigest: 'sha256:abc',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      expect(c.ok).toBe(false)
      if (!c.ok) expect(c.error.code).toBe('UNAVAILABLE')
    } finally {
      runtime.dispose()
      db.close()
    }
  })

  it('wires escalationPolicy registration, Decision queries/commands, and subscribeDecisions through Cordis apply()', async () => {
    const provided = new Map<string, unknown>()
    const viewProviders: BoundViewProviderV1[] = []
    const cleanups: Array<() => void> = []
    const fakeAccess: Pick<AccessServiceV1, 'register'> = {
      register: (_kind, provider) => {
        viewProviders.push(provider as BoundViewProviderV1)
        return () => undefined
      },
    }
    const fakeCtx = {
      conductableAccessV1: fakeAccess,
      provide: (key: string, val: unknown) => provided.set(key, val),
      effect: (fn: () => () => void) => cleanups.push(fn()),
    } as unknown as Context

    apply(fakeCtx, {
      dbPath: ':memory:',
      verifyNativeRequest: async () => ok(undefined),
    })

    try {
      const registry = provided.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1
      const coordView = viewProviders.find(p => p.kind === 'coordination')
      expect(registry).toBeDefined()
      expect(coordView).toBeDefined()
      if (!coordView || coordView.kind !== 'coordination') throw new Error('missing coordination view')

      const unreg = registry.register('escalationPolicy', makePolicy('pol-cordis'))
      expect(() => registry.register('escalationPolicy', makePolicy('pol-cordis'))).toThrow()

      const workerClient: CoordinationClientV1 = coordView.open(makePrincipal(WORKER_P))
      const leadClient: CoordinationClientV1 = coordView.open(makePrincipal(LEAD_P))
      const humanClient: CoordinationClientV1 = coordView.open(makePrincipal(HUMAN_P))

      const events: DecisionEventV1[] = []
      const unsub = leadClient.subscribeDecisions({ kinds: ['decision.opened', 'decision.escalated', 'decision.decided'] }, ev => {
        events.push(ev)
      })

      const opened = await workerClient.command('requestDecision', {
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
      if (!opened.ok) throw new Error('expected open ok')
      const decId = opened.value.decision.id

      const listed = await leadClient.query('listPendingDecisions', { scopeId: SCOPE })
      expect(listed.ok).toBe(true)
      if (listed.ok) expect(listed.value.items.map(d => d.id)).toContain(decId)

      const route = await leadClient.query('explainDecisionRoute', { decisionId: decId })
      expect(route.ok).toBe(true)

      const escalated = await leadClient.command('escalateDecision', {
        requestId: asRequestId('req-facade-esc'),
        decisionId: decId,
        revision: 0 as Revision,
        reason: 'needs human review',
      })
      expect(escalated.ok).toBe(true)
      if (escalated.ok) expect(escalated.value.decision.id).toBe(decId)

      const decided = await humanClient.command('respondDecision', {
        requestId: asRequestId('req-facade-resp'),
        decisionId: decId,
        revision: 1 as Revision,
        expectedActionDigest: 'sha256:facade-digest',
        decision: { action: 'approve' },
      })
      expect(decided.ok).toBe(true)
      if (decided.ok) expect(decided.value.decision.status).toBe('approved')

      await Promise.resolve()
      expect(events.map(e => e.kind)).toEqual(['decision.opened', 'decision.escalated', 'decision.decided'])

      unsub()
      unreg()
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
  })

  it('composes createDecisionService directly into createCoordinationRuntime', async () => {
    const db = openCoordinationDb(':memory:')
    const decisionRepo = new SqliteDecisionRepository({ dbPath: ':memory:' })
    const decisionService = createDecisionService({
      repository: decisionRepo,
      verifyNativeRequest: async () => ok(undefined),
      clock: () => T0,
    })
    const runtime = createCoordinationRuntime({ repository: new CoordinationRepository(db), decisionService })
    try {
      runtime.registry.register('escalationPolicy', makePolicy('pol-direct'))
      const worker = runtime.viewProvider.open(makePrincipal(WORKER_P))
      const res = await worker.command('requestDecision', {
        requestId: asRequestId('req-direct'),
        scopeId: SCOPE,
        target: TARGET,
        nativeRequestId: 'nr-direct',
        actionDigest: 'sha256:direct',
        sessionGeneration: 1,
        expiresAt: EXP,
      })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      const got = await worker.query('getDecision', { decisionId: res.value.decision.id })
      expect(got.ok).toBe(true)
    } finally {
      runtime.dispose()
      decisionService.dispose()
      decisionRepo.close()
      db.close()
    }
  })
})
