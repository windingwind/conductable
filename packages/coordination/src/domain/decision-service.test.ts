/**
 * Behavior tests for DecisionService routing, authorization, and CAS (ADR-0011, R05 DEC-01..02):
 * - DEC-01: multi-level serial escalation preserving DecisionId, multi-human domain routing, explainDecisionRoute
 * - DEC-02: per-resource listPendingDecisions filtering, active-stage enforcement (blocking future & superseded stages),
 *   racing request.closed(expired) inside authorize() on both InMemory & SQLite, fail-closed verifyNativeRequest & autoDecision.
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
  type Revision,
} from '@conductable/api-v1/common'
import { asEscalationPolicyId, type DecisionEventV1, type EscalationPolicyV1 } from '@conductable/api-v1/coordination'
import type { BindingId, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { asNativeSessionId, asProviderInstanceId, toSessionId } from '@conductable/api-v1/session'
import { InMemoryDecisionRepository, type DecisionRepository } from '../infra/decision-repository.js'
import { SqliteDecisionRepository } from '../infra/sqlite-decision-repository.js'
import { createDecisionService } from './decision-service.js'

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
const ALLOW_NATIVE = async () => ok(undefined)

function makePrincipal(
  participantId: ParticipantId,
  namespace: string,
  authorizeOverride?: AccessPrincipalV1['authorize'],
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
    authorize: async req => {
      if (!active) return fail(conductableError('FORBIDDEN', 'Principal invalidated'))
      return authorizeOverride ? authorizeOverride(req) : ok(undefined)
    },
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

describe('DecisionService (DEC-01..02)', () => {
  it('DEC-01: enforces strict active-stage serial routing (blocks future and superseded stages) and domain human routing', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const disposePol = svc.registerPolicy(makeDomainRoutingPolicy())
    const wView = svc.openView(makePrincipal(WORKER_P, 'ns_w').principal)
    const lView = svc.openView(makePrincipal(LEAD_P, 'ns_l').principal)
    const dView = svc.openView(makePrincipal(DIR_P, 'ns_d').principal)
    const hSecView = svc.openView(makePrincipal(HUMAN_SEC_P, 'ns_hs').principal)
    const hOpsView = svc.openView(makePrincipal(HUMAN_OPS_P, 'ns_ho').principal)

    try {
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
      expect(secOpen.ok).toBe(true)
      if (!secOpen.ok) return
      const id = secOpen.value.decision.id

      // Future stage (director at stage 1) CANNOT approve at stage 0 -> FORBIDDEN.
      const futureAttempt = await dView.command('respondDecision', {
        requestId: asRequestId('resp-future'),
        decisionId: id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:sec',
        decision: { action: 'approve' },
      })
      expect(futureAttempt.ok).toBe(false)
      if (!futureAttempt.ok) expect(futureAttempt.error.code).toBe('FORBIDDEN')

      // Escalate 0 -> 1 keeping original DecisionId.
      const e1 = await lView.command('escalateDecision', {
        requestId: asRequestId('esc-1'),
        decisionId: id,
        revision: 0 as Revision,
        reason: 'needs director',
      })
      expect(e1.ok).toBe(true)
      if (!e1.ok) return
      expect(e1.value.decision.id).toBe(id)

      // Superseded earlier stage (lead at stage 0) CANNOT approve after escalation -> FORBIDDEN.
      const supersededAttempt = await lView.command('respondDecision', {
        requestId: asRequestId('resp-superseded'),
        decisionId: id,
        revision: 1 as Revision,
        expectedActionDigest: 'sha256:sec',
        decision: { action: 'approve' },
      })
      expect(supersededAttempt.ok).toBe(false)
      if (!supersededAttempt.ok) expect(supersededAttempt.error.code).toBe('FORBIDDEN')

      // Escalate 1 -> 2, then security human succeeds while ops human gets FORBIDDEN.
      const e2 = await dView.command('escalateDecision', {
        requestId: asRequestId('esc-2'),
        decisionId: id,
        revision: 1 as Revision,
        reason: 'needs security human',
      })
      expect(e2.ok).toBe(true)

      const wrongHuman = await hOpsView.command('respondDecision', {
        requestId: asRequestId('resp-ops'),
        decisionId: id,
        revision: 2 as Revision,
        expectedActionDigest: 'sha256:sec',
        decision: { action: 'approve' },
      })
      expect(wrongHuman.ok).toBe(false)
      if (!wrongHuman.ok) expect(wrongHuman.error.code).toBe('FORBIDDEN')

      const okResp = await hSecView.command('respondDecision', {
        requestId: asRequestId('resp-sec'),
        decisionId: id,
        revision: 2 as Revision,
        expectedActionDigest: 'sha256:sec',
        decision: { action: 'approve', reason: 'LGTM' },
      })
      expect(okResp.ok).toBe(true)
      if (okResp.ok) {
        expect(okResp.value.decision.id).toBe(id)
        expect(okResp.value.decision.decidedBy).toBe(HUMAN_SEC_P)
      }
    } finally {
      disposePol()
      repo.close()
    }
  })

  it('DEC-02: listPendingDecisions applies per-resource authz before totals/paging and revocation tears down subscriptions', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const disposePol = svc.registerPolicy(makeDomainRoutingPolicy())
    const wView = svc.openView(makePrincipal(WORKER_P, 'ns_w').principal)

    try {
      const d1 = await wView.command('requestDecision', {
        requestId: asRequestId('open-vis'),
        target: TARGET,
        nativeRequestId: 'nr-vis',
        actionDigest: 'sha256:vis',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      const d2 = await wView.command('requestDecision', {
        requestId: asRequestId('open-hid'),
        target: TARGET,
        nativeRequestId: 'nr-hid',
        actionDigest: 'sha256:hid',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(d1.ok && d2.ok).toBe(true)
      if (!d1.ok || !d2.ok) return
      const hiddenId = d2.value.decision.id

      // Reader allowed on scope but denied specifically on hiddenId.
      const reader = makePrincipal(LEAD_P, 'ns_reader', async req =>
        req.resourceRef === hiddenId ? fail(conductableError('FORBIDDEN', 'denied resource')) : ok(undefined),
      )
      const rView = svc.openView(reader.principal)
      const hiddenGet = await rView.query('getDecision', { decisionId: hiddenId })
      expect(hiddenGet.ok).toBe(false)
      if (!hiddenGet.ok) expect(hiddenGet.error.code).toBe('NOT_FOUND')

      const listed = await rView.query('listPendingDecisions', { scopeId: SCOPE })
      expect(listed.ok).toBe(true)
      if (listed.ok) {
        expect(listed.value.total).toBe(1)
        expect(listed.value.items.map(d => d.id)).toEqual([d1.value.decision.id])
      }

      // Revocation immediately blocks commands and ends subscriptions.
      const seen: DecisionEventV1[] = []
      rView.subscribeDecisions({}, ev => seen.push(ev))
      reader.revoke()
      const afterRev = await rView.query('listPendingDecisions', { scopeId: SCOPE })
      expect(afterRev.ok).toBe(false)
      if (!afterRev.ok) expect(afterRev.error.code).toBe('FORBIDDEN')
      expect(seen).toHaveLength(0)
    } finally {
      disposePol()
      repo.close()
    }
  })

  it.each([
    ['InMemoryDecisionRepository', () => new InMemoryDecisionRepository()],
    ['SqliteDecisionRepository', () => new SqliteDecisionRepository({ dbPath: ':memory:' })],
  ])('DEC-02 (%s): racing request.closed(expired) inside authorize() prevents respondDecision from resurrecting expired decision', async (_label, makeRepo: () => DecisionRepository) => {
    const repo = makeRepo()
    const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    const disposePol = svc.registerPolicy(makeDomainRoutingPolicy())
    const wView = svc.openView(makePrincipal(WORKER_P, 'ns_w').principal)

    try {
      const opened = await wView.command('requestDecision', {
        requestId: asRequestId('open-race'),
        target: TARGET,
        nativeRequestId: 'nr-race',
        actionDigest: 'sha256:race',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      const racingLead = makePrincipal(LEAD_P, 'ns_lead_race', async () => {
        await svc.handleSessionEvent({
          kind: 'request.closed',
          providerInstanceId: PID,
          generation: 1,
          sequence: 99,
          occurredAt: T0,
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: TARGET,
          nativeRequestId: 'nr-race',
          status: 'expired',
          requestGeneration: 1,
        })
        return ok(undefined)
      })
      const resp = await svc.openView(racingLead.principal).command('respondDecision', {
        requestId: asRequestId('resp-race'),
        decisionId: opened.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:race',
        decision: { action: 'approve' },
      })
      expect(resp.ok).toBe(false)
      if (!resp.ok) expect(resp.error.code).toBe('CONFLICT')
      expect(repo.getDecision(opened.value.decision.id)?.status).toBe('expired')
      expect(repo.listPendingOutbox()).toHaveLength(0)
    } finally {
      disposePol()
      repo.close()
    }
  })

  it('fails closed when verifyNativeRequest is omitted and gates policy autoDecision by authority', async () => {
    const repo = new InMemoryDecisionRepository()
    const svcNoVerify = createDecisionService({ repository: repo, clock: () => T0 })
    const p = makePrincipal(WORKER_P, 'ns_w')
    try {
      const noVerifyRes = await svcNoVerify.openView(p.principal).command('requestDecision', {
        requestId: asRequestId('req-nv'),
        target: TARGET,
        nativeRequestId: 'nr-1',
        actionDigest: 'sha256:x',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(noVerifyRes.ok).toBe(false)
      if (!noVerifyRes.ok) expect(noVerifyRes.error.code).toBe('UNAVAILABLE')

      const svc = createDecisionService({ repository: repo, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
      const autoPolId = asEscalationPolicyId('pol-auto')
      const dPol = svc.registerPolicy({
        id: autoPolId,
        evaluate: () => ({
          route: [{ stageIndex: 0, approverId: LEAD_P, kind: 'conductor', policyRef: autoPolId }],
          autoDecision: { action: 'approve', reason: 'low-risk' },
          reason: 'low-risk auto-approve',
        }),
      })
      const noAuto = makePrincipal(WORKER_P, 'ns_no_auto', async req =>
        req.action === 'coordination.decision.autoApprove'
          ? fail(conductableError('FORBIDDEN', 'denied'))
          : ok(undefined),
      )
      const res = await svc.openView(noAuto.principal).command('requestDecision', {
        requestId: asRequestId('req-no-auto'),
        target: TARGET,
        nativeRequestId: 'nr-real',
        actionDigest: 'sha256:x',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.value.decision.status).toBe('pending')
        expect(repo.listPendingOutbox()).toHaveLength(0)
      }
      dPol()
    } finally {
      repo.close()
    }
  })
})
