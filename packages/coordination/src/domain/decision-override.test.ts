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
        requestId: asRequestId('ov-open-1'), target: TARGET, nativeRequestId: 'nr-ov-1',
        actionDigest: 'sha256:ov-1', sessionGeneration: 1, scopeId: SCOPE, domain: 'security', expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      const overridden = await humanSec.command('respondDecision', {
        requestId: asRequestId('ov-resp-1'), decisionId: decId, revision: 0 as Revision,
        expectedActionDigest: 'sha256:ov-1', decision: { action: 'approve' },
      })
      expect(overridden.ok).toBe(true)
      if (!overridden.ok) return
      expect(overridden.value.decision.id).toBe(decId)
      expect(overridden.value.decision.status).toBe('approved')
      expect(overridden.value.decision.decidedBy).toBe(HUMAN_SEC_P)
      expect(overridden.value.decision.override).toEqual({
        supersededStage: 0, supersededApproverId: LEAD_P, overriddenBy: HUMAN_SEC_P,
        note: `override of stage 0 by ${HUMAN_SEC_P}`,
      })

      await new Promise((r) => setTimeout(r, 10))
      const decidedEv = events.find((e) => e.kind === 'decision.decided')
      expect(decidedEv?.kind === 'decision.decided' ? decidedEv.override?.note : undefined).toBe(
        `override of stage 0 by ${HUMAN_SEC_P}`,
      )

      const lateResp = await lead.command('respondDecision', {
        requestId: asRequestId('ov-late-resp'), decisionId: decId, revision: 0 as Revision,
        expectedActionDigest: 'sha256:ov-1', decision: { action: 'deny' },
      })
      expect(lateResp.ok).toBe(false)
      if (!lateResp.ok) expect(lateResp.error.code).toBe('CONFLICT')

      const lateEsc = await lead.command('escalateDecision', {
        requestId: asRequestId('ov-late-esc'), decisionId: decId, revision: 0 as Revision, reason: 'too late',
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
        requestId: asRequestId('ref-open'), target: TARGET, nativeRequestId: 'nr-ref',
        actionDigest: 'sha256:ref', sessionGeneration: 1, scopeId: SCOPE, expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const decId = opened.value.decision.id

      const r1 = await dirAgent.command('respondDecision', {
        requestId: asRequestId('ref-agent-route'), decisionId: decId, revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref', decision: { action: 'approve' },
      })
      expect(r1.ok).toBe(false)
      if (!r1.ok) expect(r1.error.code).toBe('FORBIDDEN')

      const r2 = await offRouteAgentWithGrant.command('respondDecision', {
        requestId: asRequestId('ref-agent-grant'), decisionId: decId, revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref', decision: { action: 'approve' },
      })
      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.error.code).toBe('FORBIDDEN')

      const respondOnlyHuman = svc.openView(
        makePrincipal(HUMAN_NO_GRANT_P, async (req) =>
          req.action === 'coordination.decision.respond' ? ok(undefined) : fail(conductableError('FORBIDDEN', 'no approve grant')),
        ),
      )
      const r3 = await respondOnlyHuman.command('respondDecision', {
        requestId: asRequestId('ref-human-respond-only'), decisionId: decId, revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref', decision: { action: 'approve' },
      })
      expect(r3.ok).toBe(false)
      if (!r3.ok) expect(r3.error.code).toBe('FORBIDDEN')

      const r3b = await grantlessHuman.command('respondDecision', {
        requestId: asRequestId('ref-human-nogrant'), decisionId: decId, revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref', decision: { action: 'approve' },
      })
      expect(r3b.ok).toBe(false)
      if (!r3b.ok) expect(r3b.error.code).toBe('FORBIDDEN')

      const esc = await human0.command('escalateDecision', {
        requestId: asRequestId('ref-esc'), decisionId: decId, revision: 0 as Revision, reason: 'hand off to director',
      })
      expect(esc.ok).toBe(true)

      const r4 = await human0.command('respondDecision', {
        requestId: asRequestId('ref-earlier-human'), decisionId: decId, revision: 1 as Revision,
        expectedActionDigest: 'sha256:ref', decision: { action: 'approve' },
      })
      expect(r4.ok).toBe(false)
      if (!r4.ok) expect(r4.error.code).toBe('FORBIDDEN')

      const r5 = await human2.command('respondDecision', {
        requestId: asRequestId('ref-stale-rev'), decisionId: decId, revision: 0 as Revision,
        expectedActionDigest: 'sha256:ref', decision: { action: 'approve' },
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
          requestId: asRequestId('race-human'), decisionId: decId, revision: 0 as Revision,
          expectedActionDigest: 'sha256:race', decision: { action: 'approve' },
        }),
        lead.command('respondDecision', {
          requestId: asRequestId('race-lead'), decisionId: decId, revision: 0 as Revision,
          expectedActionDigest: 'sha256:race', decision: { action: 'deny' },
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

  it('requires affirmative human verification (fails closed without resolver or on mislabeled agent/service) and accepts approve-only on later route', async () => {
    // 1. Missing resolver fails closed even when policy labels stage 2 'human'.
    const repoMissing = new InMemoryDecisionRepository()
    const svcMissing = createDecisionService({ repository: repoMissing, verifyNativeRequest: ALLOW_NATIVE, clock: () => T0 })
    svcMissing.registerPolicy(makePolicy())
    const openedM = await svcMissing.openView(makePrincipal(WORKER_P)).command('requestDecision', {
      requestId: asRequestId('m-open'), target: TARGET, nativeRequestId: 'nr-m',
      actionDigest: 'sha256:m', sessionGeneration: 1, scopeId: SCOPE, expiresAt: EXP,
    })
    expect(openedM.ok).toBe(true)
    if (openedM.ok) {
      const denied = await svcMissing.openView(makePrincipal(HUMAN_SEC_P)).command('respondDecision', {
        requestId: asRequestId('m-resp'), decisionId: openedM.value.decision.id,
        revision: 0 as Revision, expectedActionDigest: 'sha256:m', decision: { action: 'approve' },
      })
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.error.code).toBe('FORBIDDEN')
    }
    svcMissing.dispose()

    // 2. Mislabeled 'human' stage resolving to 'agent' or 'service' -> FORBIDDEN.
    for (const badKind of ['agent', 'service'] as const) {
      const svcBad = createDecisionService({
        repository: new InMemoryDecisionRepository(),
        verifyNativeRequest: ALLOW_NATIVE,
        resolveParticipantKind: () => badKind,
        clock: () => T0,
      })
      svcBad.registerPolicy(makePolicy())
      const o = await svcBad.openView(makePrincipal(WORKER_P)).command('requestDecision', {
        requestId: asRequestId(`bad-o-${badKind}`), target: TARGET, nativeRequestId: `nr-${badKind}`,
        actionDigest: 'sha256:bad', sessionGeneration: 1, scopeId: SCOPE, expiresAt: EXP,
      })
      expect(o.ok).toBe(true)
      if (o.ok) {
        const d = await svcBad.openView(makePrincipal(HUMAN_SEC_P)).command('respondDecision', {
          requestId: asRequestId(`bad-r-${badKind}`), decisionId: o.value.decision.id,
          revision: 0 as Revision, expectedActionDigest: 'sha256:bad', decision: { action: 'approve' },
        })
        expect(d.ok).toBe(false)
        if (!d.ok) expect(d.error.code).toBe('FORBIDDEN')
      }
      svcBad.dispose()
    }

    // 3. Later-route verified human with approve-only grant succeeds.
    const svcApprove = createDecisionService({
      repository: new InMemoryDecisionRepository(),
      verifyNativeRequest: ALLOW_NATIVE,
      resolveParticipantKind: (id) => KINDS[id],
      clock: () => T0,
    })
    svcApprove.registerPolicy(makePolicy())
    const oA = await svcApprove.openView(makePrincipal(WORKER_P)).command('requestDecision', {
      requestId: asRequestId('a-open'), target: TARGET, nativeRequestId: 'nr-a',
      actionDigest: 'sha256:a', sessionGeneration: 1, scopeId: SCOPE, expiresAt: EXP,
    })
    expect(oA.ok).toBe(true)
    if (oA.ok) {
      const approveOnlyLater = svcApprove.openView(
        makePrincipal(HUMAN_SEC_P, async (req) =>
          req.action === 'coordination.decision.approve'
            ? ok(undefined)
            : fail(conductableError('FORBIDDEN', 'no respond')),
        ),
      )
      const okA = await approveOnlyLater.command('respondDecision', {
        requestId: asRequestId('a-resp'), decisionId: oA.value.decision.id,
        revision: 0 as Revision, expectedActionDigest: 'sha256:a', decision: { action: 'approve' },
      })
      expect(okA.ok).toBe(true)
    }
    svcApprove.dispose()
  })

  it('rechecks expiry, principal binding, and grant authorization immediately before CAS after final async lookup', async () => {
    for (const mode of ['expire', 'revoke-binding', 'revoke-grant'] as const) {
      const repo = new InMemoryDecisionRepository()
      let currentNow: IsoTimestamp = T0
      let lookupCalls = 0
      let bindingActive = true
      let grantActive = true
      const svc = createDecisionService({
        repository: repo,
        verifyNativeRequest: ALLOW_NATIVE,
        clock: () => currentNow,
        resolveParticipantKind: async (id) => {
          lookupCalls += 1
          if (lookupCalls === 2) {
            if (mode === 'expire') currentNow = EXP
            if (mode === 'revoke-binding') bindingActive = false
            if (mode === 'revoke-grant') grantActive = false
          }
          return KINDS[id]
        },
      })
      svc.registerPolicy(makePolicy())
      const events: DecisionEventV1[] = []
      const unsub = svc.openView(makePrincipal(LEAD_P)).subscribeDecisions({ kinds: ['decision.decided'] }, (e) => events.push(e))
      const opened = await svc.openView(makePrincipal(WORKER_P)).command('requestDecision', {
        requestId: asRequestId(`fin-o-${mode}`), target: TARGET, nativeRequestId: `nr-fin-${mode}`,
        actionDigest: 'sha256:fin', sessionGeneration: 1, scopeId: SCOPE, expiresAt: EXP,
      })
      expect(opened.ok).toBe(true)
      if (opened.ok) {
        const actor = mode === 'revoke-grant' ? HUMAN_ADMIN_P : HUMAN_SEC_P
        const base = makePrincipal(actor, async (req) =>
          grantActive && (mode !== 'revoke-grant' || req.action === 'coordination.decision.approve')
            ? ok(undefined)
            : fail(conductableError('FORBIDDEN', 'grant revoked mid-flight')),
        )
        const dynamicPrincipal: AccessPrincipalV1 = {
          ...base,
          check: () => (bindingActive ? ok(undefined) : fail(conductableError('FORBIDDEN', 'revoked mid-flight'))),
        }
        const res = await svc.openView(dynamicPrincipal).command('respondDecision', {
          requestId: asRequestId(`fin-r-${mode}`), decisionId: opened.value.decision.id,
          revision: 0 as Revision, expectedActionDigest: 'sha256:fin', decision: { action: 'approve' },
        })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe(mode === 'expire' ? 'EXPIRED' : 'FORBIDDEN')
        expect(repo.getDecision(opened.value.decision.id)?.status).toBe('pending')
        expect(repo.getDecision(opened.value.decision.id)?.revision).toBe(0)
        expect(repo.getApplyCorrelation(opened.value.decision.id)).toBeUndefined()
        await new Promise((r) => setTimeout(r, 10))
        expect(events).toEqual([])
      }
      unsub()
      svc.dispose()
    }
  })
})
