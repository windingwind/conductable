/**
 * Dual-store (InMemory + SQLite) concurrency & ordering regression tests for Decision apply
 * and reconciliation (ADR-0011 §§2, 4): in-doubt CAS fencing, pre-drain reconcile preservation,
 * concurrent dispatch coalescing, recovery dispatched-status fencing, and late-receipt downgrade guards.
 */
import { describe, expect, it } from 'vitest'
import type { AccessPrincipalV1, AccessSubjectV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
  type IdentityNamespace,
  type IsoTimestamp,
  type ResultV1,
  type Revision,
} from '@conductable/api-v1/common'
import { asEscalationPolicyId, type EscalationPolicyV1 } from '@conductable/api-v1/coordination'
import type { BindingId, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type SessionClientV1,
  type SessionCommandReceiptV1,
  type SessionCommandRecordV1,
} from '@conductable/api-v1/session'
import { InMemoryDecisionRepository, type DecisionRepository } from '../infra/decision-repository.js'
import { SqliteDecisionRepository } from '../infra/sqlite-decision-repository.js'
import { computeResolveRequestDigest } from './decision-apply.js'
import { createDecisionService } from './decision-service.js'
import { deterministicApplyRequestId } from './routing.js'

const PID = asProviderInstanceId('provider-dsh:local')
const NID = asNativeSessionId('native-r1')
const TARGET = { id: toSessionId(PID, NID), providerInstanceId: PID, nativeId: NID }
const SCOPE = 'scope-eng' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const T0 = '2027-01-01T10:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T11:00:00.000Z' as IsoTimestamp
const ALLOW_NATIVE = async () => ok(undefined)

function makePrincipal(participantId: ParticipantId, namespace: string): AccessPrincipalV1 {
  const subject: AccessSubjectV1 = {
    kind: 'participant',
    participantId,
    endpointRef: `ep:${participantId}` as EndpointRef,
    bindingId: `bind:${participantId}` as BindingId,
    epoch: 1,
    ingressId: 'dsh-native' as never,
  }
  return {
    subject,
    namespace: namespace as IdentityNamespace,
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => {},
  }
}

function makeLeadPolicy(): EscalationPolicyV1 {
  const id = asEscalationPolicyId('pol-lead-race')
  return {
    id,
    evaluate: () => ({
      route: [{ stageIndex: 0, approverId: LEAD_P, kind: 'conductor', policyRef: id }],
      reason: 'single-stage lead',
    }),
  }
}

describe.each([
  ['InMemoryDecisionRepository', () => new InMemoryDecisionRepository()],
  ['SqliteDecisionRepository', () => new SqliteDecisionRepository({ dbPath: ':memory:' })],
])('Decision apply concurrency & ordering races (%s)', (_label, makeRepo: () => DecisionRepository) => {
  it('fences in-doubt responses, preserves pre-drain reconcile, and rejects late completed after expired', async () => {
    const repo = makeRepo()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const dPol = svc.registerPolicy(makeLeadPolicy())
    const lead = makePrincipal(LEAD_P, 'ns_l')
    const wView = svc.openView(makePrincipal(WORKER_P, 'ns_w'))
    const lView = svc.openView(lead)

    try {
      const d1 = await wView.command('requestDecision', {
        requestId: asRequestId('open-m1'),
        target: TARGET,
        nativeRequestId: 'nr-m1',
        actionDigest: 'sha256:m1',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(d1.ok).toBe(true)
      if (!d1.ok) return
      await svc.handleSessionEvent({
        kind: 'request.closed',
        providerInstanceId: PID,
        generation: 1,
        sequence: 1,
        occurredAt: T0,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: TARGET,
        nativeRequestId: 'nr-m1',
        status: 'in-doubt',
        requestGeneration: 1,
      })
      const rM1 = await lView.command('respondDecision', {
        requestId: asRequestId('resp-m1'),
        decisionId: d1.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:m1',
        decision: { action: 'approve' },
      })
      expect(rM1.ok).toBe(false)
      if (!rM1.ok) expect(rM1.error.code).toBe('CONFLICT')
      expect(repo.listPendingOutbox()).toHaveLength(0)

      const d2 = await wView.command('requestDecision', {
        requestId: asRequestId('open-m2'),
        target: TARGET,
        nativeRequestId: 'nr-m2',
        actionDigest: 'sha256:m2',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(d2.ok).toBe(true)
      if (!d2.ok) return
      const resp2 = await lView.command('respondDecision', {
        requestId: asRequestId('resp-m2'),
        decisionId: d2.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:m2',
        decision: { action: 'approve' },
      })
      expect(resp2.ok).toBe(true)
      if (!resp2.ok) return

      const applyReqId2 = deterministicApplyRequestId(d2.value.decision.id, resp2.value.decision.revision)
      const digest2 = await computeResolveRequestDigest(resp2.value.decision, applyReqId2)
      let releaseStatus!: () => void
      const statusGate = new Promise<void>(r => { releaseStatus = r })
      let holdStatus = false
      const session2 = {
        command: async (): Promise<ResultV1<SessionCommandReceiptV1>> =>
          ok({
            requestId: applyReqId2,
            operation: 'resolveRequest',
            payloadDigest: digest2,
            state: 'dispatched',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          }),
        query: async (): Promise<ResultV1<SessionCommandRecordV1>> => {
          if (!holdStatus) return fail(conductableError('NOT_FOUND', 'not dispatched yet'))
          await statusGate
          return ok({
            requestId: applyReqId2,
            operation: 'resolveRequest',
            payloadDigest: digest2,
            state: 'completed',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
          })
        },
      } as unknown as SessionClientV1

      await svc.reconcileApplyWithSession(d2.value.decision.id, { principal: lead, session: session2 })
      expect(repo.getDecision(d2.value.decision.id)?.applyState).toBe('pending')
      expect(repo.listPendingOutbox()).toHaveLength(1)

      const appliedEvents: string[] = []
      lView.subscribeDecisions({ decisionId: d2.value.decision.id, kinds: ['decision.applyUpdated'] }, ev => {
        if (ev.kind === 'decision.applyUpdated') appliedEvents.push(ev.applyState)
      })
      holdStatus = true
      const lateReconcile = svc.reconcileApplyWithSession(d2.value.decision.id, { principal: lead, session: session2 })
      await svc.handleSessionEvent({
        kind: 'request.closed',
        providerInstanceId: PID,
        generation: 1,
        sequence: 2,
        occurredAt: T0,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: TARGET,
        nativeRequestId: 'nr-m2',
        status: 'expired',
        requestGeneration: 1,
      })
      releaseStatus()
      await lateReconcile
      expect(repo.getDecision(d2.value.decision.id)?.status).toBe('expired')
      expect(repo.getDecision(d2.value.decision.id)?.applyState).toBe('not-applied')
      expect(appliedEvents).not.toContain('applied')
    } finally {
      dPol()
      repo.close()
    }
  })

  it('coalesces concurrent dispatchApply, disables dispatch after dispatched commandStatus, and never downgrades applied on late dispatched receipt', async () => {
    const repo = makeRepo()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const dPol = svc.registerPolicy(makeLeadPolicy())
    const lead = makePrincipal(LEAD_P, 'ns_l')
    const wView = svc.openView(makePrincipal(WORKER_P, 'ns_w'))
    const lView = svc.openView(lead)

    try {
      // Case A: Promise.all of two dispatchApply calls with held first receipt -> 1 resolveRequest call;
      // reconciling completed while dispatch receipt is held -> releasing old dispatched receipt stays 'applied'.
      const dA = await wView.command('requestDecision', {
        requestId: asRequestId('open-co'),
        target: TARGET,
        nativeRequestId: 'nr-co',
        actionDigest: 'sha256:co',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(dA.ok).toBe(true)
      if (!dA.ok) return
      const respA = await lView.command('respondDecision', {
        requestId: asRequestId('resp-co'),
        decisionId: dA.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:co',
        decision: { action: 'approve' },
      })
      expect(respA.ok).toBe(true)
      if (!respA.ok) return

      const applyReqA = deterministicApplyRequestId(dA.value.decision.id, respA.value.decision.revision)
      const digestA = await computeResolveRequestDigest(respA.value.decision, applyReqA)
      let callsA = 0
      let releaseDispatchA!: () => void
      const dispatchGateA = new Promise<void>(r => { releaseDispatchA = r })
      const sessionA = {
        command: async (): Promise<ResultV1<SessionCommandReceiptV1>> => {
          callsA += 1
          await dispatchGateA
          return ok({
            requestId: applyReqA,
            operation: 'resolveRequest',
            payloadDigest: digestA,
            state: 'dispatched',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        },
        query: async (): Promise<ResultV1<SessionCommandRecordV1>> =>
          ok({
            requestId: applyReqA,
            operation: 'resolveRequest',
            payloadDigest: digestA,
            state: 'completed',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
          }),
      } as unknown as SessionClientV1

      const both = Promise.all([
        svc.dispatchApply(dA.value.decision.id, { principal: lead, session: sessionA }),
        svc.dispatchApply(dA.value.decision.id, { principal: lead, session: sessionA }),
      ])
      // While the dispatched receipt is held, reconcile sees completed and transitions to 'applied'.
      await svc.reconcileApplyWithSession(dA.value.decision.id, { principal: lead, session: sessionA })
      expect(repo.getDecision(dA.value.decision.id)?.applyState).toBe('applied')
      releaseDispatchA()
      await both
      expect(callsA).toBe(1)
      expect(repo.getDecision(dA.value.decision.id)?.applyState).toBe('applied')

      // Case B: restart recovery — dispatchable outbox row reconciled against dispatched commandStatus -> disables further dispatch (0 calls).
      const dB = await wView.command('requestDecision', {
        requestId: asRequestId('open-rec-disp'),
        target: TARGET,
        nativeRequestId: 'nr-rec-disp',
        actionDigest: 'sha256:rd',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(dB.ok).toBe(true)
      if (!dB.ok) return
      const respB = await lView.command('respondDecision', {
        requestId: asRequestId('resp-rec-disp'),
        decisionId: dB.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:rd',
        decision: { action: 'approve' },
      })
      expect(respB.ok).toBe(true)
      if (!respB.ok) return
      const applyReqB = deterministicApplyRequestId(dB.value.decision.id, respB.value.decision.revision)
      const digestB = await computeResolveRequestDigest(respB.value.decision, applyReqB)
      let callsB = 0
      const sessionB = {
        command: async () => {
          callsB += 1
          return fail(conductableError('UNAVAILABLE', 'should not dispatch again'))
        },
        query: async (): Promise<ResultV1<SessionCommandRecordV1>> =>
          ok({
            requestId: applyReqB,
            operation: 'resolveRequest',
            payloadDigest: digestB,
            state: 'dispatched',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
          }),
      } as unknown as SessionClientV1

      await svc.reconcileApplyWithSession(dB.value.decision.id, { principal: lead, session: sessionB })
      expect(repo.getDecision(dB.value.decision.id)?.applyState).toBe('pending')
      expect(repo.listPendingOutbox()).toHaveLength(0)
      await svc.dispatchApply(dB.value.decision.id, { principal: lead, session: sessionB })
      expect(callsB).toBe(0)

      // Case C: synchronous reentrant dispatchApply inside session.command -> 1 call;
      // wrong-namespace follower joining an in-flight dispatch -> FORBIDDEN without disturbing leader.
      const dC = await wView.command('requestDecision', {
        requestId: asRequestId('open-reent'),
        target: TARGET,
        nativeRequestId: 'nr-reent',
        actionDigest: 'sha256:reent',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(dC.ok).toBe(true)
      if (!dC.ok) return
      const respC = await lView.command('respondDecision', {
        requestId: asRequestId('resp-reent'),
        decisionId: dC.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:reent',
        decision: { action: 'approve' },
      })
      expect(respC.ok).toBe(true)
      if (!respC.ok) return
      const applyReqC = deterministicApplyRequestId(dC.value.decision.id, respC.value.decision.revision)
      const digestC = await computeResolveRequestDigest(respC.value.decision, applyReqC)
      let callsC = 0
      let reentrantPromise: Promise<ResultV1<unknown>> | undefined
      let releaseC!: () => void
      const gateC = new Promise<void>(r => { releaseC = r })
      const sessionC = {
        command: async (): Promise<ResultV1<SessionCommandReceiptV1>> => {
          callsC += 1
          if (callsC === 1) {
            reentrantPromise = svc.dispatchApply(dC.value.decision.id, { principal: lead, session: sessionC })
          }
          await gateC
          return ok({
            requestId: applyReqC,
            operation: 'resolveRequest',
            payloadDigest: digestC,
            state: 'completed',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        },
      } as unknown as SessionClientV1

      const leaderFlight = svc.dispatchApply(dC.value.decision.id, { principal: lead, session: sessionC })
      // Wrong-namespace worker attempts to join the in-flight dispatch -> FORBIDDEN immediately.
      const wrongJoin = await svc.dispatchApply(dC.value.decision.id, {
        principal: makePrincipal(WORKER_P, 'ns_w'),
        session: sessionC,
      })
      expect(wrongJoin.ok).toBe(false)
      if (!wrongJoin.ok) expect(wrongJoin.error.code).toBe('FORBIDDEN')
      releaseC()
      const leaderRes = await leaderFlight
      expect(leaderRes.ok).toBe(true)
      if (leaderRes.ok) expect(leaderRes.value.applyState).toBe('applied')
      await reentrantPromise
      expect(callsC).toBe(1)
    } finally {
      dPol()
      repo.close()
    }
  })
})
