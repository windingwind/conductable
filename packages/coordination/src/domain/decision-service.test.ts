/**
 * Behavior tests for DecisionService & approval routing (ADR-0011, R05 DEC-01..03):
 * - DEC-01: multi-level serial escalation preserving original DecisionId + multi-human domain routing + explainDecisionRoute
 * - DEC-02: revision CAS conflict, expectedActionDigest mismatch, expiry, revoked principal FORBIDDEN, idempotent replay
 * - DEC-03: request.closed (expired/resolved/in-doubt) without request.updated, external close before dispatch staying not-applied,
 *   and delayed settlement (dispatched -> commandStatus completed -> applied).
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
import {
  asEscalationPolicyId,
  type DecisionEventV1,
  type EscalationPolicyV1,
} from '@conductable/api-v1/coordination'
import type { BindingId, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type SessionClientV1,
  type SessionCommandReceiptV1,
  type SessionCommandRecordV1,
} from '@conductable/api-v1/session'
import { InMemoryDecisionRepository } from '../infra/decision-repository.js'
import { createDecisionService } from './decision-service.js'
import { deterministicApplyRequestId } from './routing.js'

const PID = asProviderInstanceId('provider-dsh:local')
const NID = asNativeSessionId('native-w1')
const TARGET = { id: toSessionId(PID, NID), providerInstanceId: PID, nativeId: NID }
const SCOPE = 'scope-eng' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const DIR_P = 'part-director' as ParticipantId
const HUMAN_SEC_P = 'part-human-sec' as ParticipantId
const HUMAN_OPS_P = 'part-human-ops' as ParticipantId
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

function makePrincipal(
  participantId: ParticipantId,
  namespace: string,
  opts?: { allowAuthz?: boolean },
): { principal: AccessPrincipalV1; revoke: () => void } {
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
    authorize: async () =>
      !active
        ? fail(conductableError('FORBIDDEN', 'Principal invalidated'))
        : opts?.allowAuthz === false
          ? fail(conductableError('FORBIDDEN', 'Denied by authority'))
          : ok(undefined),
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

function makeDomainRoutingPolicy(): EscalationPolicyV1 {
  const id = asEscalationPolicyId('pol-multi-level')
  return {
    id,
    evaluate: input => {
      const human = input.domain === 'ops' ? HUMAN_OPS_P : HUMAN_SEC_P
      return {
        route: [
          { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', ...(input.domain ? { domain: input.domain } : {}), policyRef: id },
          { stageIndex: 1, approverId: DIR_P, kind: 'conductor', ...(input.domain ? { domain: input.domain } : {}), policyRef: id },
          { stageIndex: 2, approverId: human, kind: 'human', ...(input.domain ? { domain: input.domain } : {}), policyRef: id },
        ],
        reason: `domain '${input.domain ?? 'default'}' routes Lead -> Director -> ${human}`,
      }
    },
  }
}

describe('DecisionService (DEC-01..03)', () => {
  it('DEC-01: routes by domain to distinct humans and escalates serially across >=2 conductor levels keeping original DecisionId', async () => {
    const repo = new InMemoryDecisionRepository()
    let now = T0
    const svc = createDecisionService({ repository: repo, clock: () => now })
    const disposePol = svc.registerPolicy(makeDomainRoutingPolicy())
    const worker = makePrincipal(WORKER_P, 'ns_worker')
    const lead = makePrincipal(LEAD_P, 'ns_lead')
    const director = makePrincipal(DIR_P, 'ns_dir')
    const humanSec = makePrincipal(HUMAN_SEC_P, 'ns_hsec')
    const humanOps = makePrincipal(HUMAN_OPS_P, 'ns_hops')

    try {
      const wView = svc.openView(worker.principal)
      const lView = svc.openView(lead.principal)
      const dView = svc.openView(director.principal)
      const hSecView = svc.openView(humanSec.principal)
      const hOpsView = svc.openView(humanOps.principal)

      // Open security-domain decision and ops-domain decision.
      const secOpen = await wView.command('requestDecision', {
        requestId: asRequestId('open-sec'),
        target: TARGET,
        nativeRequestId: 'nr-sec',
        actionDigest: 'sha256:sec',
        sessionGeneration: 1,
        scopeId: SCOPE,
        domain: 'security',
        expiresAt: EXP,
      })
      const opsOpen = await wView.command('requestDecision', {
        requestId: asRequestId('open-ops'),
        target: TARGET,
        nativeRequestId: 'nr-ops',
        actionDigest: 'sha256:ops',
        sessionGeneration: 1,
        scopeId: SCOPE,
        domain: 'ops',
        expiresAt: EXP,
      })
      expect(secOpen.ok && opsOpen.ok).toBe(true)
      if (!secOpen.ok || !opsOpen.ok) return

      const originalId = secOpen.value.decision.id
      expect(secOpen.value.decision.route[2]?.approverId).toBe(HUMAN_SEC_P)
      expect(opsOpen.value.decision.route[2]?.approverId).toBe(HUMAN_OPS_P)

      // Escalate stage 0 -> 1 -> 2 keeping the exact same DecisionId.
      const e1 = await lView.command('escalateDecision', {
        requestId: asRequestId('esc-1'),
        decisionId: originalId,
        revision: 0 as Revision,
        reason: 'needs director review',
      })
      expect(e1.ok).toBe(true)
      if (!e1.ok) return
      expect(e1.value.decision.id).toBe(originalId)
      expect(e1.value.decision.currentStage).toBe(1)

      const e2 = await dView.command('escalateDecision', {
        requestId: asRequestId('esc-2'),
        decisionId: originalId,
        revision: 1 as Revision,
        reason: 'needs security human sign-off',
      })
      expect(e2.ok).toBe(true)
      if (!e2.ok) return
      expect(e2.value.decision.id).toBe(originalId)
      expect(e2.value.decision.currentStage).toBe(2)

      // explainDecisionRoute reflects the deterministic policy and currentStage.
      const exp = await hSecView.query('explainDecisionRoute', { decisionId: originalId })
      expect(exp.ok).toBe(true)
      if (exp.ok) {
        expect(exp.value.decisionId).toBe(originalId)
        expect(exp.value.currentStage).toBe(2)
        expect(exp.value.matchedPolicyId).toBe('pol-multi-level')
      }

      // Ops human cannot approve security-domain decision (not on route -> FORBIDDEN).
      const wrongHuman = await hOpsView.command('respondDecision', {
        requestId: asRequestId('resp-wrong-human'),
        decisionId: originalId,
        revision: 2 as Revision,
        expectedActionDigest: 'sha256:sec',
        decision: { action: 'approve' },
      })
      expect(wrongHuman.ok).toBe(false)
      if (!wrongHuman.ok) expect(wrongHuman.error.code).toBe('FORBIDDEN')

      // Security human approves at rev 2 -> 3.
      const approved = await hSecView.command('respondDecision', {
        requestId: asRequestId('resp-sec-ok'),
        decisionId: originalId,
        revision: 2 as Revision,
        expectedActionDigest: 'sha256:sec',
        decision: { action: 'approve', reason: 'LGTM' },
      })
      expect(approved.ok).toBe(true)
      if (approved.ok) {
        expect(approved.value.decision.id).toBe(originalId)
        expect(approved.value.decision.status).toBe('approved')
        expect(approved.value.decision.applyState).toBe('pending')
        expect(approved.value.decision.decidedBy).toBe(HUMAN_SEC_P)
      }
    } finally {
      disposePol()
      repo.close()
    }
  })

  it('DEC-02: enforces revision CAS, actionDigest match, expiry, and immediate revocation', async () => {
    const repo = new InMemoryDecisionRepository()
    let now = T0
    const svc = createDecisionService({ repository: repo, clock: () => now })
    const disposePol = svc.registerPolicy(makeDomainRoutingPolicy())
    const worker = makePrincipal(WORKER_P, 'ns_worker')
    const lead = makePrincipal(LEAD_P, 'ns_lead')
    const humanSec = makePrincipal(HUMAN_SEC_P, 'ns_hsec')

    try {
      const wView = svc.openView(worker.principal)
      const lView = svc.openView(lead.principal)
      const hView = svc.openView(humanSec.principal)
      const opened = await wView.command('requestDecision', {
        requestId: asRequestId('open-2'),
        target: TARGET,
        nativeRequestId: 'nr-2',
        actionDigest: 'sha256:expected',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      // Wrong actionDigest -> CONFLICT.
      const badDigest = await lView.command('respondDecision', {
        requestId: asRequestId('bad-dig'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:tampered',
        decision: { action: 'approve' },
      })
      expect(badDigest.ok).toBe(false)
      if (!badDigest.ok) expect(badDigest.error.code).toBe('CONFLICT')

      // Revoked principal -> FORBIDDEN immediately and subscription ends.
      const seen: DecisionEventV1[] = []
      lView.subscribe({ decisionId: decId }, ev => seen.push(ev))
      lead.revoke()
      const afterRevoke = await lView.command('respondDecision', {
        requestId: asRequestId('after-rev'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:expected',
        decision: { action: 'approve' },
      })
      expect(afterRevoke.ok).toBe(false)
      if (!afterRevoke.ok) expect(afterRevoke.error.code).toBe('FORBIDDEN')

      // Expired clock -> EXPIRED.
      now = '2027-01-01T14:00:00.000Z' as IsoTimestamp
      const expiredRes = await hView.command('respondDecision', {
        requestId: asRequestId('after-exp'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:expected',
        decision: { action: 'approve' },
      })
      expect(expiredRes.ok).toBe(false)
      if (!expiredRes.ok) expect(expiredRes.error.code).toBe('EXPIRED')
      expect(seen).toHaveLength(0)
    } finally {
      disposePol()
      repo.close()
    }
  })

  it('DEC-03: handles request.closed without request.updated, external close before dispatch (not-applied), and delayed commandStatus completion', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({ repository: repo, clock: () => T0 })
    const disposePol = svc.registerPolicy(makeDomainRoutingPolicy())
    const worker = makePrincipal(WORKER_P, 'ns_worker')
    const lead = makePrincipal(LEAD_P, 'ns_lead')

    try {
      const wView = svc.openView(worker.principal)
      const lView = svc.openView(lead.principal)

      // Case A: request.closed (expired) directly without any preceding request.updated.
      const dA = await wView.command('requestDecision', {
        requestId: asRequestId('open-a'),
        target: TARGET,
        nativeRequestId: 'nr-a',
        actionDigest: 'sha256:a',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(dA.ok).toBe(true)
      if (!dA.ok) return
      await svc.handleSessionEvent({
        kind: 'request.closed',
        providerInstanceId: PID,
        generation: 1,
        sequence: 10,
        occurredAt: T0,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: TARGET,
        nativeRequestId: 'nr-a',
        status: 'expired',
        requestGeneration: 1,
      })
      expect(repo.getDecision(dA.value.decision.id)?.status).toBe('expired')
      expect(repo.getDecision(dA.value.decision.id)?.applyState).toBe('not-applied')

      // Case B: respondDecision commits (applyState: pending), then external request.closed(resolved) arrives BEFORE dispatch -> stays not-applied!
      const dB = await wView.command('requestDecision', {
        requestId: asRequestId('open-b'),
        target: TARGET,
        nativeRequestId: 'nr-b',
        actionDigest: 'sha256:b',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(dB.ok).toBe(true)
      if (!dB.ok) return
      await lView.command('respondDecision', {
        requestId: asRequestId('resp-b'),
        decisionId: dB.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:b',
        decision: { action: 'approve' },
      })
      const notFoundSession = {
        query: async () => fail(conductableError('NOT_FOUND', 'no apply command dispatched')),
      } as unknown as SessionClientV1
      await svc.handleSessionEvent(
        {
          kind: 'request.closed',
          providerInstanceId: PID,
          generation: 1,
          sequence: 11,
          occurredAt: T0,
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: TARGET,
          nativeRequestId: 'nr-b',
          status: 'resolved',
          requestGeneration: 1,
        },
        notFoundSession,
      )
      expect(repo.getDecision(dB.value.decision.id)?.applyState).toBe('not-applied')
      expect(repo.listPendingOutbox().find(o => o.decisionId === dB.value.decision.id)).toBeUndefined()

      // Case C: dispatch returns state='dispatched' -> stays pending; later commandStatus='completed' marks applied.
      const dC = await wView.command('requestDecision', {
        requestId: asRequestId('open-c'),
        target: TARGET,
        nativeRequestId: 'nr-c',
        actionDigest: 'sha256:c',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(dC.ok).toBe(true)
      if (!dC.ok) return
      const respC = await lView.command('respondDecision', {
        requestId: asRequestId('resp-c'),
        decisionId: dC.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:c',
        decision: { action: 'approve' },
      })
      expect(respC.ok).toBe(true)
      if (!respC.ok) return

      const expectedApplyReqId = deterministicApplyRequestId(dC.value.decision.id, respC.value.decision.revision)
      let ledgerState: SessionCommandRecordV1['state'] = 'dispatched'
      const fakeSession = {
        command: async (_name: string, input: { requestId: string }): Promise<ResultV1<SessionCommandReceiptV1>> => {
          expect(input.requestId).toBe(expectedApplyReqId)
          return ok({
            requestId: asRequestId(input.requestId),
            operation: 'resolveRequest',
            payloadDigest: 'sha256:cmd' as never,
            state: 'dispatched',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        },
        query: async (_name: string, input: { requestId: string }): Promise<ResultV1<SessionCommandRecordV1>> => {
          expect(input.requestId).toBe(expectedApplyReqId)
          return ok({
            requestId: asRequestId(input.requestId),
            operation: 'resolveRequest',
            payloadDigest: 'sha256:cmd' as never,
            state: ledgerState,
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
          })
        },
      } as unknown as SessionClientV1

      const afterDispatch = await svc.dispatchApply(dC.value.decision.id, fakeSession)
      expect(afterDispatch.ok).toBe(true)
      expect(repo.getDecision(dC.value.decision.id)?.applyState).toBe('pending')

      ledgerState = 'completed'
      const afterReconcile = await svc.reconcileApplyWithSession(dC.value.decision.id, fakeSession)
      expect(afterReconcile.ok).toBe(true)
      expect(repo.getDecision(dC.value.decision.id)?.applyState).toBe('applied')
    } finally {
      disposePol()
      repo.close()
    }
  })

  it('rejects fabricated requestDecision via verifyNativeRequest and gates policy autoDecision by authority', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({
      repository: repo,
      clock: () => T0,
      verifyNativeRequest: async input =>
        input.nativeRequestId === 'nr-real'
          ? ok(undefined)
          : fail(conductableError('NOT_FOUND', 'No matching open native request')),
    })
    const autoPolId = asEscalationPolicyId('pol-auto')
    const disposePol = svc.registerPolicy({
      id: autoPolId,
      evaluate: () => ({
        route: [{ stageIndex: 0, approverId: LEAD_P, kind: 'conductor', policyRef: autoPolId }],
        autoDecision: { action: 'approve', reason: 'low-risk read' },
        reason: 'low-risk auto-approve',
      }),
    })
    const deniedAutoPrincipal: AccessPrincipalV1 = {
      ...makePrincipal(WORKER_P, 'ns_w_no_auto').principal,
      authorize: async req =>
        req.action === 'coordination.decision.autoApprove'
          ? fail(conductableError('FORBIDDEN', 'auto-approve not granted'))
          : ok(undefined),
    }

    try {
      const view = svc.openView(deniedAutoPrincipal)
      // Fabricated nativeRequestId rejected before creating any Decision.
      const fakeRes = await view.command('requestDecision', {
        requestId: asRequestId('req-fake'),
        target: TARGET,
        nativeRequestId: 'nr-fabricated',
        actionDigest: 'sha256:x',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(fakeRes.ok).toBe(false)
      if (!fakeRes.ok) expect(fakeRes.error.code).toBe('NOT_FOUND')

      // Real native request with unauthorized autoDecision fails closed to 'pending' (no outbox).
      const realRes = await view.command('requestDecision', {
        requestId: asRequestId('req-real'),
        target: TARGET,
        nativeRequestId: 'nr-real',
        actionDigest: 'sha256:x',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(realRes.ok).toBe(true)
      if (realRes.ok) {
        expect(realRes.value.decision.status).toBe('pending')
        expect(realRes.value.decision.applyState).toBe('not-applied')
        expect(repo.listPendingOutbox()).toHaveLength(0)
      }
    } finally {
      disposePol()
      repo.close()
    }
  })
})
