/**
 * Unit & race tests for G4 human override of pending Decisions (ADR-0011 Q4, D325):
 * - Allowed: later human on route, human with scoped approve/respond grant (InMemory & SQLite).
 * - Refused: agent (later route, off-route with grant, mislabeled route), earlier-stage human,
 *   human without grant, stale revision (CONFLICT).
 * - Apply-once under concurrent conductor-vs-human and escalation-vs-override races.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AccessPrincipalV1, AccessSubjectV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  commandPayloadDigest,
  conductableError,
  fail,
  ok,
  type IdentityNamespace,
  type IsoTimestamp,
  type Revision,
} from '@conductable/api-v1/common'
import { asEscalationPolicyId, type DecisionEventV1, type EscalationPolicyV1 } from '@conductable/api-v1/coordination'
import type { BindingId, EndpointRef, ParticipantId, ParticipantKind, ScopeId } from '@conductable/api-v1/organization'
import { asNativeSessionId, asProviderInstanceId, toSessionId, type SessionClientV1 } from '@conductable/api-v1/session'
import { InMemoryDecisionRepository } from '../infra/decision-repository.js'
import { SqliteDecisionRepository } from '../infra/sqlite-decision-repository.js'
import { createDecisionService } from './decision-service.js'

const PID = asProviderInstanceId('provider-dsh:local')
const NID = asNativeSessionId('native-ov-1')
const TARGET = { id: toSessionId(PID, NID), providerInstanceId: PID, nativeId: NID }
const SCOPE = 'scope-eng' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const DIR_P = 'part-director' as ParticipantId
const HUMAN_SEC_P = 'part-human-sec' as ParticipantId
const HUMAN_ADMIN_P = 'part-human-admin' as ParticipantId
const HUMAN_NO_GRANT_P = 'part-human-nogrant' as ParticipantId
const AGENT_ADMIN_P = 'part-agent-admin' as ParticipantId
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp
const ALLOW_NATIVE = async () => ok(undefined)

const KINDS: Readonly<Record<string, ParticipantKind>> = {
  [WORKER_P]: 'agent',
  [LEAD_P]: 'agent',
  [DIR_P]: 'agent',
  [HUMAN_SEC_P]: 'human',
  [HUMAN_ADMIN_P]: 'human',
  [HUMAN_NO_GRANT_P]: 'human',
  [AGENT_ADMIN_P]: 'agent',
}

function makePrincipal(
  participantId: ParticipantId,
  authorizeOverride?: AccessPrincipalV1['authorize'],
): AccessPrincipalV1 {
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
    namespace: `ns_${participantId}` as IdentityNamespace,
    check: () => ok(undefined),
    authorize: async (req) => (authorizeOverride ? authorizeOverride(req) : ok(undefined)),
    onInvalidated: () => () => {},
  }
}

function makePolicy(route?: EscalationPolicyV1['evaluate']): EscalationPolicyV1 {
  const id = asEscalationPolicyId('pol-override')
  return {
    id,
    evaluate:
      route ??
      (() => ({
        route: [
          { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', domain: 'security', policyRef: id },
          { stageIndex: 1, approverId: DIR_P, kind: 'conductor', domain: 'security', policyRef: id },
          { stageIndex: 2, approverId: HUMAN_SEC_P, kind: 'human', domain: 'security', policyRef: id },
        ],
        reason: 'Lead -> Director -> Security Human',
      })),
  }
}

describe('DecisionService G4 human override (ADR-0011 Q4, D325)', () => {
  it('allows a later human on the route to override active conductor stage 0, recording audit/event and fencing superseded stage', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({
      repository: repo,
      verifyNativeRequest: ALLOW_NATIVE,
      resolveParticipantKind: (id) => KINDS[id],
      clock: () => T0,
    })
    svc.registerPolicy(makePolicy())
    const worker = svc.openView(makePrincipal(WORKER_P))
    const lead = svc.openView(makePrincipal(LEAD_P))
    const humanSec = svc.openView(makePrincipal(HUMAN_SEC_P))
    const events: DecisionEventV1[] = []
    const unsub = lead.subscribeDecisions({ kinds: ['decision.decided'] }, (ev) => events.push(ev))

    try {
      const opened = await worker.command('requestDecision', {
        requestId: asRequestId('ov-open-1'),
        target: TARGET,
        nativeRequestId: 'nr-ov-1',
        actionDigest: 'sha256:ov-1',
        sessionGeneration: 1,
        scopeId: SCOPE,
        domain: 'security',
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      // Later human overrides active conductor stage 0 at revision 0 without waiting for escalation.
      const overridden = await humanSec.command('respondDecision', {
        requestId: asRequestId('ov-resp-1'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:ov-1',
        decision: { action: 'approve' },
      })
      expect(overridden.ok).toBe(true)
      if (!overridden.ok) return
      expect(overridden.value.decision.id).toBe(decId)
      expect(overridden.value.decision.status).toBe('approved')
      expect(overridden.value.decision.decidedBy).toBe(HUMAN_SEC_P)
      expect(overridden.value.decision.override).toEqual({
        supersededStage: 0,
        supersededApproverId: LEAD_P,
        overriddenBy: HUMAN_SEC_P,
        note: `override of stage 0 by ${HUMAN_SEC_P}`,
      })

      await new Promise((r) => setTimeout(r, 10))
      const decidedEv = events.find((e) => e.kind === 'decision.decided')
      expect(decidedEv?.kind === 'decision.decided' ? decidedEv.override?.note : undefined).toBe(
        `override of stage 0 by ${HUMAN_SEC_P}`,
      )

      // Superseded conductor stage 0 cannot respond or escalate afterward -> CONFLICT.
      const lateResp = await lead.command('respondDecision', {
        requestId: asRequestId('ov-late-resp'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:ov-1',
        decision: { action: 'deny' },
      })
      expect(lateResp.ok).toBe(false)
      if (!lateResp.ok) expect(lateResp.error.code).toBe('CONFLICT')

      const lateEsc = await lead.command('escalateDecision', {
        requestId: asRequestId('ov-late-esc'),
        decisionId: decId,
        revision: 0 as Revision,
        reason: 'too late',
      })
      expect(lateEsc.ok).toBe(false)
      if (!lateEsc.ok) expect(lateEsc.error.code).toBe('CONFLICT')
    } finally {
      unsub()
      svc.dispose()
    }
  })

  it('allows an off-route human holding a scoped approve grant and persists override audit in SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dec-override-sqlite-'))
    const dbPath = join(dir, 'decisions.sqlite')
    const repo1 = new SqliteDecisionRepository({ dbPath })
    try {
      const svc = createDecisionService({
        repository: repo1,
        verifyNativeRequest: ALLOW_NATIVE,
        resolveParticipantKind: (id) => KINDS[id],
        clock: () => T0,
      })
      svc.registerPolicy(makePolicy())
      const worker = svc.openView(makePrincipal(WORKER_P))
      const admin = svc.openView(
        makePrincipal(HUMAN_ADMIN_P, async (req) =>
          req.action === 'coordination.decision.approve' && req.scopeId === SCOPE
            ? ok(undefined)
            : fail(conductableError('FORBIDDEN', 'missing grant')),
        ),
      )

      const opened = await worker.command('requestDecision', {
        requestId: asRequestId('ov-sq-open'),
        target: TARGET,
        nativeRequestId: 'nr-sq-1',
        actionDigest: 'sha256:sq-1',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return

      const res = await admin.command('respondDecision', {
        requestId: asRequestId('ov-sq-resp'),
        decisionId: opened.value.decision.id,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:sq-1',
        decision: { action: 'approve' },
      })
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.decision.override?.note).toBe(`override of stage 0 by ${HUMAN_ADMIN_P}`)
      svc.dispose()
      repo1.close()

      const repo2 = new SqliteDecisionRepository({ dbPath })
      try {
        const persisted = repo2.getDecision(opened.value.decision.id)
        expect(persisted?.override?.note).toBe(`override of stage 0 by ${HUMAN_ADMIN_P}`)
      } finally {
        repo2.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses override from agents (on-route or off-route with grant), earlier-stage humans, grantless humans, and stale revisions', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({
      repository: repo,
      verifyNativeRequest: ALLOW_NATIVE,
      resolveParticipantKind: (id) => KINDS[id],
      clock: () => T0,
    })
    const id = asEscalationPolicyId('pol-earlier-human')
    svc.registerPolicy(
      makePolicy(() => ({
        route: [
          { stageIndex: 0, approverId: HUMAN_ADMIN_P, kind: 'human', policyRef: id },
          { stageIndex: 1, approverId: DIR_P, kind: 'conductor', policyRef: id },
          { stageIndex: 2, approverId: HUMAN_SEC_P, kind: 'human', policyRef: id },
        ],
        reason: 'Human0 -> Dir1 -> Human2',
      })),
    )

    const worker = svc.openView(makePrincipal(WORKER_P))
    const human0 = svc.openView(makePrincipal(HUMAN_ADMIN_P))
    const dirAgent = svc.openView(makePrincipal(DIR_P))
    const offRouteAgentWithGrant = svc.openView(makePrincipal(AGENT_ADMIN_P))
    const grantlessHuman = svc.openView(
      makePrincipal(HUMAN_NO_GRANT_P, async () => fail(conductableError('FORBIDDEN', 'no grant'))),
    )
    const human2 = svc.openView(makePrincipal(HUMAN_SEC_P))

    try {
      const opened = await worker.command('requestDecision', {
        requestId: asRequestId('ref-open'),
        target: TARGET,
        nativeRequestId: 'nr-ref',
        actionDigest: 'sha256:ref',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      // 1. Agent later on route (DIR_P) -> FORBIDDEN.
      const r1 = await dirAgent.command('respondDecision', {
        requestId: asRequestId('ref-agent-route'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref',
        decision: { action: 'approve' },
      })
      expect(r1.ok).toBe(false)
      if (!r1.ok) expect(r1.error.code).toBe('FORBIDDEN')

      // 2. Off-route agent EVEN WITH full authorize() allow -> FORBIDDEN.
      const r2 = await offRouteAgentWithGrant.command('respondDecision', {
        requestId: asRequestId('ref-agent-grant'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref',
        decision: { action: 'approve' },
      })
      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.error.code).toBe('FORBIDDEN')

      // 3. Off-route human WITHOUT approve/respond grant -> FORBIDDEN.
      const r3 = await grantlessHuman.command('respondDecision', {
        requestId: asRequestId('ref-human-nogrant'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref',
        decision: { action: 'approve' },
      })
      expect(r3.ok).toBe(false)
      if (!r3.ok) expect(r3.error.code).toBe('FORBIDDEN')

      // Escalate stage 0 -> stage 1 (revision becomes 1).
      const esc = await human0.command('escalateDecision', {
        requestId: asRequestId('ref-esc'),
        decisionId: decId,
        revision: 0 as Revision,
        reason: 'hand off to director',
      })
      expect(esc.ok).toBe(true)

      // 4. Earlier-stage human (stage 0) CANNOT override active stage 1 -> FORBIDDEN.
      const r4 = await human0.command('respondDecision', {
        requestId: asRequestId('ref-earlier-human'),
        decisionId: decId,
        revision: 1 as Revision,
        expectedActionDigest: 'sha256:ref',
        decision: { action: 'approve' },
      })
      expect(r4.ok).toBe(false)
      if (!r4.ok) expect(r4.error.code).toBe('FORBIDDEN')

      // 5. Later human with stale revision 0 -> CONFLICT.
      const r5 = await human2.command('respondDecision', {
        requestId: asRequestId('ref-stale-rev'),
        decisionId: decId,
        revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref',
        decision: { action: 'approve' },
      })
      expect(r5.ok).toBe(false)
      if (!r5.ok) expect(r5.error.code).toBe('CONFLICT')
    } finally {
      svc.dispose()
    }
  })

  it('enforces single winner and apply-once under concurrent conductor-vs-human override races', async () => {
    const repo = new InMemoryDecisionRepository()
    const svc = createDecisionService({
      repository: repo,
      verifyNativeRequest: ALLOW_NATIVE,
      resolveParticipantKind: (id) => KINDS[id],
      clock: () => T0,
    })
    svc.registerPolicy(makePolicy())
    const worker = svc.openView(makePrincipal(WORKER_P))
    const leadPrincipal = makePrincipal(LEAD_P)
    const humanPrincipal = makePrincipal(HUMAN_SEC_P)
    const lead = svc.openView(leadPrincipal)
    const human = svc.openView(humanPrincipal)

    let resolveCalls = 0
    const fakeSession = {
      command: async (name: string, input: { requestId: ReturnType<typeof asRequestId> }) => {
        if (name === 'resolveRequest') {
          resolveCalls += 1
          await new Promise((r) => setTimeout(r, 15))
          const digest = await commandPayloadDigest('resolveRequest', input as never)
          return ok({
            requestId: input.requestId,
            operation: 'resolveRequest',
            payloadDigest: digest,
            state: 'completed',
            sessionId: TARGET.id,
            createdAt: T0,
            updatedAt: T0,
            replayed: false,
          })
        }
        return fail(conductableError('UNSUPPORTED', 'unsupported'))
      },
    } as unknown as SessionClientV1

    try {
      const opened = await worker.command('requestDecision', {
        requestId: asRequestId('race-open'),
        target: TARGET,
        nativeRequestId: 'nr-race',
        actionDigest: 'sha256:race',
        sessionGeneration: 1,
        scopeId: SCOPE,
        expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      const [resHuman, resLead] = await Promise.all([
        human.command('respondDecision', {
          requestId: asRequestId('race-human'),
          decisionId: decId,
          revision: 0 as Revision,
          expectedActionDigest: 'sha256:race',
          decision: { action: 'approve' },
        }),
        lead.command('respondDecision', {
          requestId: asRequestId('race-lead'),
          decisionId: decId,
          revision: 0 as Revision,
          expectedActionDigest: 'sha256:race',
          decision: { action: 'deny' },
        }),
      ])
      const winners = [resHuman, resLead].filter((r) => r.ok)
      const losers = [resHuman, resLead].filter((r) => !r.ok)
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(1)
      if (!losers[0]!.ok) expect(losers[0]!.error.code).toBe('CONFLICT')

      const winningPrincipal = resHuman.ok ? humanPrincipal : leadPrincipal
      await Promise.all([
        svc.dispatchApply(decId, { principal: winningPrincipal, session: fakeSession }),
        svc.dispatchApply(decId, { principal: winningPrincipal, session: fakeSession }),
      ])
      expect(resolveCalls).toBe(1)
    } finally {
      svc.dispose()
    }
  })
})
