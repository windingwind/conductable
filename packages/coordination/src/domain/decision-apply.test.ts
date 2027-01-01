/**
 * Behavior tests for Decision apply dispatch, `request.closed` fencing, and `commandStatus`
 * settlement reconciliation (ADR-0011 §§2, 4, 5; R05 DEC-03).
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
  type PayloadDigest,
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
const NID = asNativeSessionId('native-a1')
const TARGET = { id: toSessionId(PID, NID), providerInstanceId: PID, nativeId: NID }
const SCOPE = 'scope-eng' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const T0 = '2027-01-01T10:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T11:00:00.000Z' as IsoTimestamp
const AFTER_EXP = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const ALLOW_NATIVE = async () => ok(undefined)

function makePrincipal(participantId: ParticipantId, namespace: string): { principal: AccessPrincipalV1; revoke: () => void } {
  let active = true
  const listeners = new Set<() => void>()
  const subject: AccessSubjectV1 = {
    kind: 'participant',
    participantId,
    endpointRef: `ep:${participantId}` as EndpointRef,
    bindingId: `bind:${participantId}` as BindingId,
    epoch: 1,
    ingressId: 'dsh-native' as never,
  }
  const principal: AccessPrincipalV1 = {
    subject,
    namespace: namespace as IdentityNamespace,
    check: () => (active ? ok(undefined) : fail(conductableError('FORBIDDEN', 'Principal invalidated'))),
    authorize: async () => (active ? ok(undefined) : fail(conductableError('FORBIDDEN', 'Principal invalidated'))),
    onInvalidated: listener => {
      if (!active) {
        listener()
        return () => {}
      }
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    principal,
    revoke: () => {
      active = false
      for (const l of listeners) l()
      listeners.clear()
    },
  }
}

function makeLeadPolicy(): EscalationPolicyV1 {
  const id = asEscalationPolicyId('pol-lead')
  return {
    id,
    evaluate: () => ({
      route: [{ stageIndex: 0, approverId: LEAD_P, kind: 'conductor', policyRef: id }],
      reason: 'single-stage lead',
    }),
  }
}

describe('Decision apply & reconciliation (DEC-03)', () => {
  it('fences pending responses and queued outbox dispatch immediately on request.closed(resolved)', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const dPol = svc.registerPolicy(makeLeadPolicy())
    const worker = makePrincipal(WORKER_P, 'ns_w')
    const lead = makePrincipal(LEAD_P, 'ns_l')
    let resolveCalls = 0
    const spySession = {
      command: async () => {
        resolveCalls += 1
        return fail(conductableError('UNAVAILABLE', 'must not be called'))
      },
      query: async () => fail(conductableError('NOT_FOUND', 'no apply')),
    } as unknown as SessionClientV1

    try {
      const wView = svc.openView(worker.principal)
      const lView = svc.openView(lead.principal)

      // Path 1: pending decision receives request.closed(resolved) -> subsequent respondDecision fails CONFLICT.
      const p1 = await wView.command('requestDecision', {
        requestId: asRequestId('open-p1'),
        target: TARGET,
        nativeRequestId: 'nr-p1',
        actionDigest: 'sha256:p1',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(p1.ok).toBe(true)
      if (!p1.ok) return
      await svc.handleSessionEvent(
        {
          kind: 'request.closed',
          providerInstanceId: PID,
          generation: 1,
          sequence: 1,
          occurredAt: T0,
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: TARGET,
          nativeRequestId: 'nr-p1',
          status: 'resolved',
          requestGeneration: 1,
        },
        { principal: lead.principal, session: spySession },
      )
      const lateResp = await lView.command('respondDecision', {
        requestId: asRequestId('late-p1'),
        decisionId: p1.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:p1',
        decision: { action: 'approve' },
      })
      expect(lateResp.ok).toBe(false)
      if (!lateResp.ok) expect(lateResp.error.code).toBe('CONFLICT')

      // Path 2: approved decision receives request.closed(resolved) with no session client -> outbox fenced, 0 resolveRequest calls.
      const p2 = await wView.command('requestDecision', {
        requestId: asRequestId('open-p2'),
        target: TARGET,
        nativeRequestId: 'nr-p2',
        actionDigest: 'sha256:p2',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(p2.ok).toBe(true)
      if (!p2.ok) return
      await lView.command('respondDecision', {
        requestId: asRequestId('resp-p2'),
        decisionId: p2.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:p2',
        decision: { action: 'approve' },
      })
      await svc.handleSessionEvent({
        kind: 'request.closed',
        providerInstanceId: PID,
        generation: 1,
        sequence: 2,
        occurredAt: T0,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: TARGET,
        nativeRequestId: 'nr-p2',
        status: 'resolved',
        requestGeneration: 1,
      })
      expect(repo.getDecision(p2.value.decision.id)?.applyState).toBe('in-doubt')
      expect(repo.listPendingOutbox()).toHaveLength(0)
      await svc.dispatchApply(p2.value.decision.id, { principal: lead.principal, session: spySession })
      expect(resolveCalls).toBe(0)
    } finally {
      dPol()
      repo.close()
    }
  })

  it.each([
    ['InMemoryDecisionRepository', () => new InMemoryDecisionRepository()],
    ['SqliteDecisionRepository', () => new SqliteDecisionRepository({ dbPath: ':memory:' })],
  ])('expires native request #501 without 500-item truncation (%s)', async (_label, makeRepo: () => DecisionRepository) => {
    const repo = makeRepo()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const dPol = svc.registerPolicy(makeLeadPolicy())
    const wView = svc.openView(makePrincipal(WORKER_P, 'ns_w').principal)
    try {
      let lastId = ''
      for (let i = 1; i <= 501; i++) {
        const res = await wView.command('requestDecision', {
          requestId: asRequestId(`open-${String(i).padStart(4, '0')}`),
          target: TARGET,
          nativeRequestId: `nr-${String(i).padStart(4, '0')}`,
          actionDigest: `sha256:d-${i}`,
          sessionGeneration: 1,
          scopeId: SCOPE,
          expiresAt: EXP,
        })
        if (res.ok && i === 501) lastId = res.value.decision.id
      }
      await svc.handleSessionEvent({
        kind: 'request.closed',
        providerInstanceId: PID,
        generation: 1,
        sequence: 600,
        occurredAt: T0,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: TARGET,
        nativeRequestId: 'nr-0501',
        status: 'expired',
        requestGeneration: 1,
      })
      expect(repo.getDecision(lastId as never)?.status).toBe('expired')
    } finally {
      dPol()
      repo.close()
    }
  })

  it('blocks dispatchApply on expiry or revoked approver with 0 resolveRequest calls', async () => {
    const repo = new InMemoryDecisionRepository()
    let now = T0
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => now })
    const dPol = svc.registerPolicy(makeLeadPolicy())
    const worker = makePrincipal(WORKER_P, 'ns_w')
    const lead = makePrincipal(LEAD_P, 'ns_l')
    let calls = 0
    const spySession = {
      command: async () => {
        calls += 1
        return fail(conductableError('UNAVAILABLE', 'should not dispatch'))
      },
    } as unknown as SessionClientV1

    try {
      const wView = svc.openView(worker.principal)
      const lView = svc.openView(lead.principal)

      // Expired before dispatch -> 0 calls.
      const d1 = await wView.command('requestDecision', {
        requestId: asRequestId('open-e1'),
        target: TARGET,
        nativeRequestId: 'nr-e1',
        actionDigest: 'sha256:e1',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(d1.ok).toBe(true)
      if (!d1.ok) return
      await lView.command('respondDecision', {
        requestId: asRequestId('resp-e1'),
        decisionId: d1.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:e1',
        decision: { action: 'approve' },
      })
      now = AFTER_EXP
      await svc.dispatchApply(d1.value.decision.id, { principal: lead.principal, session: spySession })
      expect(calls).toBe(0)
      expect(repo.getDecision(d1.value.decision.id)?.status).toBe('expired')

      // Revoked approver before dispatch -> FORBIDDEN and 0 calls.
      now = T0
      const d2 = await wView.command('requestDecision', {
        requestId: asRequestId('open-e2'),
        target: TARGET,
        nativeRequestId: 'nr-e2',
        actionDigest: 'sha256:e2',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(d2.ok).toBe(true)
      if (!d2.ok) return
      await lView.command('respondDecision', {
        requestId: asRequestId('resp-e2'),
        decisionId: d2.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:e2',
        decision: { action: 'approve' },
      })
      lead.revoke()
      const revRes = await svc.dispatchApply(d2.value.decision.id, { principal: lead.principal, session: spySession })
      expect(revRes.ok).toBe(false)
      if (!revRes.ok) expect(revRes.error.code).toBe('FORBIDDEN')
      expect(calls).toBe(0)
    } finally {
      dPol()
      repo.close()
    }
  })

  it('rejects unrelated commandStatus records and wires reconcileDecision to same-principal commandStatus + idempotency ledger', async () => {
    const repo = new InMemoryDecisionRepository()
    const lead = makePrincipal(LEAD_P, 'ns_l')
    let statusRecord: SessionCommandRecordV1 | undefined
    const fakeSession = {
      command: async (_name: string, input: { requestId: string }): Promise<ResultV1<SessionCommandReceiptV1>> =>
        ok({
          requestId: asRequestId(input.requestId),
          operation: 'resolveRequest',
          payloadDigest: 'sha256:irrelevant' as PayloadDigest,
          state: 'in-doubt',
          sessionId: TARGET.id,
          createdAt: T0,
          updatedAt: T0,
          replayed: false,
        }),
      query: async (): Promise<ResultV1<SessionCommandRecordV1>> =>
        statusRecord ? ok(statusRecord) : fail(conductableError('NOT_FOUND', 'none')),
    } as unknown as SessionClientV1

    const svc = createDecisionService({
      repository: repo,
      verifyNativeRequest: ALLOW_NATIVE,
      resolveSessionClient: p => (p.namespace === lead.principal.namespace ? fakeSession : undefined),
      clock: () => T0,
    })
    const dPol = svc.registerPolicy(makeLeadPolicy())
    const wView = svc.openView(makePrincipal(WORKER_P, 'ns_w').principal)
    const lView = svc.openView(lead.principal)

    try {
      const opened = await wView.command('requestDecision', {
        requestId: asRequestId('open-rec'),
        target: TARGET,
        nativeRequestId: 'nr-rec',
        actionDigest: 'sha256:rec',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      const other = await wView.command('requestDecision', {
        requestId: asRequestId('open-other'),
        target: TARGET,
        nativeRequestId: 'nr-other',
        actionDigest: 'sha256:other',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(opened.ok && other.ok).toBe(true)
      if (!opened.ok || !other.ok) return
      const resp = await lView.command('respondDecision', {
        requestId: asRequestId('resp-rec'),
        decisionId: opened.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:rec',
        decision: { action: 'approve' },
      })
      expect(resp.ok).toBe(true)
      if (!resp.ok) return

      // Dispatch enters in-doubt; correlation is retained.
      await svc.dispatchApply(opened.value.decision.id, { principal: lead.principal, session: fakeSession })
      expect(repo.getDecision(opened.value.decision.id)?.applyState).toBe('in-doubt')

      // Unrelated completed 'send' command under same requestId -> CONFLICT, NOT applied!
      const applyReqId = deterministicApplyRequestId(opened.value.decision.id, resp.value.decision.revision)
      statusRecord = {
        requestId: applyReqId,
        operation: 'send',
        payloadDigest: 'sha256:unrelated-send' as PayloadDigest,
        state: 'completed',
        sessionId: TARGET.id,
        createdAt: T0,
        updatedAt: T0,
      }
      const wrongOp = await lView.command('reconcileDecision', {
        requestId: asRequestId('rec-wrong-op'),
        decisionId: opened.value.decision.id,
      })
      expect(wrongOp.ok).toBe(false)
      if (!wrongOp.ok) expect(wrongOp.error.code).toBe('CONFLICT')
      expect(repo.getDecision(opened.value.decision.id)?.applyState).toBe('in-doubt')

      // Matching completed resolveRequest record -> applied, exact replay returns replayed=true, changed payload -> CONFLICT.
      const expectedDigest = await computeResolveRequestDigest(resp.value.decision, applyReqId)
      statusRecord = {
        requestId: applyReqId,
        operation: 'resolveRequest',
        payloadDigest: expectedDigest,
        state: 'completed',
        sessionId: TARGET.id,
        createdAt: T0,
        updatedAt: T0,
      }
      const r1 = await lView.command('reconcileDecision', {
        requestId: asRequestId('rec-ok'),
        decisionId: opened.value.decision.id,
      })
      expect(r1.ok).toBe(true)
      if (r1.ok) {
        expect(r1.value.replayed).toBe(false)
        expect(r1.value.decision.applyState).toBe('applied')
      }
      const r2 = await lView.command('reconcileDecision', {
        requestId: asRequestId('rec-ok'),
        decisionId: opened.value.decision.id,
      })
      expect(r2.ok).toBe(true)
      if (r2.ok) expect(r2.value.replayed).toBe(true)

      const conflict = await lView.command('reconcileDecision', {
        requestId: asRequestId('rec-ok'),
        decisionId: other.value.decision.id,
      })
      expect(conflict.ok).toBe(false)
      if (!conflict.ok) expect(conflict.error.code).toBe('CONFLICT')
    } finally {
      dPol()
      repo.close()
    }
  })

  it.each([
    ['InMemoryDecisionRepository', () => new InMemoryDecisionRepository()],
    ['SqliteDecisionRepository', () => new SqliteDecisionRepository({ dbPath: ':memory:' })],
  ])('fences in-doubt responses, preserves pre-drain reconcile, deduplicates dispatched apply, and rejects late completed after expired (%s)', async (_label, makeRepo: () => DecisionRepository) => {
    const repo = makeRepo()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const dPol = svc.registerPolicy(makeLeadPolicy())
    const worker = makePrincipal(WORKER_P, 'ns_w')
    const lead = makePrincipal(LEAD_P, 'ns_l')
    const wView = svc.openView(worker.principal)
    const lView = svc.openView(lead.principal)

    try {
      // M1: request.closed(in-doubt) on pending decision blocks respondDecision with CONFLICT and 0 outbox rows.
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

      // M2 + M3: premature reconcile before drain preserves queued work; dispatched receipt disables second dispatch.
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

      let dispatchCount = 0
      const applyReqId2 = deterministicApplyRequestId(d2.value.decision.id, resp2.value.decision.revision)
      const digest2 = await computeResolveRequestDigest(resp2.value.decision, applyReqId2)
      let releaseStatus!: () => void
      const statusGate = new Promise<void>(r => { releaseStatus = r })
      let holdStatus = false
      const session2 = {
        command: async (): Promise<ResultV1<SessionCommandReceiptV1>> => {
          dispatchCount += 1
          return ok({
            requestId: applyReqId2,
            operation: 'resolveRequest',
            payloadDigest: digest2,
            state: 'dispatched',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        },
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

      // M2: premature reconcile sees NOT_FOUND but preserves dispatchable outbox and pending state.
      await svc.reconcileApplyWithSession(d2.value.decision.id, { principal: lead.principal, session: session2 })
      expect(repo.getDecision(d2.value.decision.id)?.applyState).toBe('pending')
      expect(repo.listPendingOutbox()).toHaveLength(1)

      // M3: calling dispatchApply twice issues ONLY ONE resolveRequest while keeping applyState='pending'.
      await svc.dispatchApply(d2.value.decision.id, { principal: lead.principal, session: session2 })
      await svc.dispatchApply(d2.value.decision.id, { principal: lead.principal, session: session2 })
      expect(dispatchCount).toBe(1)
      expect(repo.getDecision(d2.value.decision.id)?.applyState).toBe('pending')

      // M4: hold commandStatus, commit request.closed(expired), release completed -> stays expired/not-applied, 0 applied events.
      const appliedEvents: string[] = []
      lView.subscribeDecisions({ decisionId: d2.value.decision.id, kinds: ['decision.applyUpdated'] }, ev => {
        if (ev.kind === 'decision.applyUpdated') appliedEvents.push(ev.applyState)
      })
      holdStatus = true
      const lateReconcile = svc.reconcileApplyWithSession(d2.value.decision.id, { principal: lead.principal, session: session2 })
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
})
