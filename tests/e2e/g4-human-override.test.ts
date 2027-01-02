/**
 * DEC-03-style E2E test for G4 human override (ADR-0011 Q4, D325):
 * Composes real Cordis + `@conductable/session` + `@conductable/organization` +
 * `@conductable/coordination` + `createClaudeDecisionBridge` (fake session port) and verifies:
 * 1. Later human on route overrides active conductor stage 0 via CAS -> DecisionId preserved,
 *    override audit recorded, bridge applies native request exactly once, superseded conductor
 *    receives CONFLICT and emits no duplicate apply.
 * 2. Off-route human with scoped `coordination.decision.respond` grant overrides stage 0 and
 *    applies once; off-route agent with the same grant is refused (`FORBIDDEN`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY, type AccessServiceV1 } from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  commandPayloadDigest,
  conductableError,
  fail,
  ok,
  type IsoTimestamp,
  type RequestId,
  type Revision,
} from '../../packages/api-v1/src/common/index.js'
import {
  asEscalationPolicyId,
  COORDINATION_SERVICE_KEY,
  type CoordinationRegistryV1,
  type DecisionEventV1,
} from '../../packages/api-v1/src/coordination/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  RECOVERY_GATE_SERVICE_KEY,
  toSessionId,
  type PendingRequest,
  type RecoveryGateObserverV1,
  type RuntimeEventV1,
  type SessionClientV1,
  type SessionRef,
} from '../../packages/api-v1/src/session/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import * as organizationPlugin from '../../packages/organization/src/index.js'
import * as coordinationPlugin from '../../packages/coordination/src/index.js'
import {
  computeActionDigest,
  createClaudeDecisionBridge,
  type ClaudeDecisionSessionPort,
} from '../../packages/provider-claude/src/index.js'

const PID = asProviderInstanceId('claude:e2e-override')
const TARGET: SessionRef = {
  id: toSessionId(PID, asNativeSessionId('sess-g4-1')),
  providerInstanceId: PID,
  nativeId: asNativeSessionId('sess-g4-1'),
}
const SCOPE = 'scope-g4' as ScopeId
const T0 = '2027-01-02T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-02T13:00:00.000Z' as IsoTimestamp

describe('E2E G4 human override with real org + coordination + Claude decision bridge (D325, DEC-03)', () => {
  it('routes native approval through bridge, allows later-human and scoped-grant-human override, blocks agent override, and applies once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'e2e-g4-override-'))
    const ctx = new Context()
    const resolveCalls: Array<{ readonly nativeRequestId: string; readonly requestId: RequestId }> = []
    const sessionListeners = new Set<(ev: RuntimeEventV1) => void>()

    const fakeSessionClient = {
      command: async (name: string, input: { requestId: RequestId; nativeRequestId?: string }) => {
        if (name === 'resolveRequest' && input.nativeRequestId) {
          resolveCalls.push({ nativeRequestId: input.nativeRequestId, requestId: input.requestId })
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

    const sFork = ctx.plugin(sessionPlugin, { dbPath: join(dir, 'session.sqlite') })
    const oFork = ctx.plugin(organizationPlugin, { dbPath: join(dir, 'org.sqlite') })
    const cFork = ctx.plugin(coordinationPlugin, {
      dbPath: join(dir, 'coord.sqlite'),
      verifyNativeRequest: async () => ok(undefined),
      resolveSessionClient: () => fakeSessionClient,
      autoDispatchDecisionApply: false,
      clock: () => T0,
    })

    try {
      await sFork.await()
      const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      expect((await gate.waitFor('outbox')).status).toBe('ready')

      const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 & { getOwnerSecret(): string }
      const coordReg = ctx.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) return
      const ownerOrg = ownerAuth.value.organization!

      // Create real org participants (humans + agents) and scoped grants.
      const setup = await ownerOrg.command('commit', {
        requestId: asRequestId('g4-org-setup'),
        changes: [
          { kind: 'createScope', id: SCOPE, name: 'G4 Scope', parentUnitId: 'personal' },
          { kind: 'createParticipant', id: 'p_worker' as ParticipantId, participantKind: 'agent', name: 'Worker' },
          { kind: 'createParticipant', id: 'p_lead' as ParticipantId, participantKind: 'agent', name: 'Lead Conductor' },
          { kind: 'createParticipant', id: 'p_human_sec' as ParticipantId, participantKind: 'human', name: 'Security Human' },
          { kind: 'createParticipant', id: 'p_human_ops' as ParticipantId, participantKind: 'human', name: 'Ops Human' },
          { kind: 'createParticipant', id: 'p_human_respond_only' as ParticipantId, participantKind: 'human', name: 'Respond-Only Human' },
          { kind: 'createParticipant', id: 'p_agent_other' as ParticipantId, participantKind: 'agent', name: 'Other Agent' },
          ...(['p_worker', 'p_lead', 'p_human_sec', 'p_human_ops', 'p_human_respond_only', 'p_agent_other'] as ParticipantId[]).map((memberId) => ({
            kind: 'addMember' as const,
            memberId,
            scopeId: SCOPE,
          })),
          { kind: 'grantCapability', principalId: 'p_worker' as ParticipantId, capability: 'coordination.decision.request', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_worker' as ParticipantId, capability: 'coordination.decision.read', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_lead' as ParticipantId, capability: 'coordination.decision.read', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_lead' as ParticipantId, capability: 'coordination.decision.respond', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_lead' as ParticipantId, capability: 'coordination.decision.escalate', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_human_sec' as ParticipantId, capability: 'coordination.decision.read', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_human_sec' as ParticipantId, capability: 'coordination.decision.respond', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_human_ops' as ParticipantId, capability: 'coordination.decision.read', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_human_ops' as ParticipantId, capability: 'coordination.decision.approve', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_human_respond_only' as ParticipantId, capability: 'coordination.decision.read', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_human_respond_only' as ParticipantId, capability: 'coordination.decision.respond', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_agent_other' as ParticipantId, capability: 'coordination.decision.read', scopeId: SCOPE },
          { kind: 'grantCapability', principalId: 'p_agent_other' as ParticipantId, capability: 'coordination.decision.approve', scopeId: SCOPE },
        ],
      })
      expect(setup.ok).toBe(true)

      const bindings: Record<string, { endpointRef: string; epoch: number }> = {}
      for (const pid of ['p_worker', 'p_lead', 'p_human_sec', 'p_human_ops', 'p_human_respond_only', 'p_agent_other'] as ParticipantId[]) {
        const ep = `dsh:g4-${pid}`
        const b = await ownerOrg.command('bindEndpoint', {
          requestId: asRequestId(`g4-bind-${pid}`),
          participantId: pid,
          endpointRef: ep as never,
        })
        expect(b.ok).toBe(true)
        if (b.ok) bindings[`tok-${pid}`] = { endpointRef: ep, epoch: b.value.epoch }
      }
      const disposeIngress = access.register('ingress', {
        id: 'g4-ingress' as never,
        accepts: ['endpointBinding'],
        async verify(cred) {
          if (cred.kind !== 'endpointBinding') return undefined
          const hit = bindings[cred.token]
          return hit ? { endpointRef: hit.endpointRef as never, epoch: hit.epoch } : undefined
        },
      })

      coordReg.register('escalationPolicy', {
        id: asEscalationPolicyId('pol-g4'),
        evaluate: () => ({
          route: [
            { stageIndex: 0, approverId: 'p_lead' as ParticipantId, kind: 'conductor', domain: 'security' },
            { stageIndex: 1, approverId: 'p_human_sec' as ParticipantId, kind: 'human', domain: 'security' },
          ],
          reason: 'Lead -> Security Human',
        }),
      })

      const authAs = async (pid: string) => {
        const res = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: 'g4-ingress' as never,
          token: `tok-${pid}`,
        })
        if (!res.ok || !res.value.coordination) throw new Error(`auth failed for ${pid}`)
        return res.value.coordination
      }

      const workerCoord = await authAs('p_worker')
      const leadCoord = await authAs('p_lead')
      const humanSecCoord = await authAs('p_human_sec')
      const humanOpsCoord = await authAs('p_human_ops')
      const humanRespondOnlyCoord = await authAs('p_human_respond_only')
      const otherAgentCoord = await authAs('p_agent_other')

      const bridgeApplied: string[] = []
      const bridgeSessionPort: ClaudeDecisionSessionPort = {
        subscribe: (listener) => {
          sessionListeners.add(listener)
          return () => sessionListeners.delete(listener)
        },
        resolveRequest: async (input) => {
          bridgeApplied.push(input.nativeRequestId)
          return ok({ state: 'completed' })
        },
      }

      const bridge = createClaudeDecisionBridge({
        providerInstanceId: PID,
        session: bridgeSessionPort,
        coordination: workerCoord,
        scopeId: SCOPE,
        defaultExpiresAt: () => EXP,
        resolveApproverApplyPort: () => ok(bridgeSessionPort),
      })

      const openedDecisions: Array<{ readonly decisionId: string; readonly nativeRequestId: string }> = []
      const decidedEvents: DecisionEventV1[] = []
      const unsubOpened = workerCoord.subscribeDecisions({ kinds: ['decision.opened'] }, (ev) => {
        if (ev.kind === 'decision.opened') {
          openedDecisions.push({ decisionId: ev.decisionId, nativeRequestId: ev.decision.nativeRequestId })
        }
      })
      const unsubDecided = leadCoord.subscribeDecisions({ kinds: ['decision.decided'] }, (ev) => decidedEvents.push(ev))

      const waitOpened = async (nativeRequestId: string): Promise<string> => {
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          const hit = openedDecisions.find((d) => d.nativeRequestId === nativeRequestId)
          if (hit) return hit.decisionId
          await new Promise((r) => setTimeout(r, 10))
        }
        throw new Error(`Timed out waiting for decision.opened for ${nativeRequestId}`)
      }

      try {
        // Scenario 1: Later human (p_human_sec) overrides active conductor stage 0 (p_lead) via CAS.
        const digest1 = await computeActionDigest('Write', { path: 'a.txt' })
        const req1: PendingRequest = {
          nativeRequestId: 'nreq-g4-1',
          sessionRef: TARGET,
          kind: 'approval',
          status: 'pending',
          generation: 1,
          summary: 'Write a.txt',
          actionDigest: digest1,
          createdAt: T0,
          expiresAt: EXP,
        }
        for (const listener of sessionListeners) {
          listener({
            kind: 'request.opened',
            source: 'native-event',
            providerInstanceId: PID,
            generation: 1,
            confidence: 'high',
            sequence: 1,
            occurredAt: T0,
            sessionRef: TARGET,
            request: req1,
          })
        }
        const dec1Id = (await waitOpened('nreq-g4-1')) as never

        const ov1 = await humanSecCoord.command('respondDecision', {
          requestId: asRequestId('g4-ov-1'),
          decisionId: dec1Id,
          revision: 0 as Revision,
          expectedActionDigest: digest1,
          decision: { action: 'approve' },
        })
        expect(ov1.ok).toBe(true)
        if (!ov1.ok) return
        expect(ov1.value.decision.id).toBe(dec1Id)
        expect(ov1.value.decision.override?.note).toBe('override of stage 0 by p_human_sec')

        await new Promise((r) => setTimeout(r, 40))
        expect(bridgeApplied).toEqual(['nreq-g4-1'])
        expect(decidedEvents.some((e) => e.kind === 'decision.decided' && e.override?.note === 'override of stage 0 by p_human_sec')).toBe(true)

        // Superseded conductor fails with CONFLICT and emits zero duplicate apply.
        const lateLead = await leadCoord.command('respondDecision', {
          requestId: asRequestId('g4-lead-late'),
          decisionId: dec1Id,
          revision: 0 as Revision,
          expectedActionDigest: digest1,
          decision: { action: 'deny' },
        })
        expect(lateLead.ok).toBe(false)
        if (!lateLead.ok) expect(lateLead.error.code).toBe('CONFLICT')
        expect(bridgeApplied).toEqual(['nreq-g4-1'])

        // Scenario 2: Off-route human with scoped grant overrides; off-route agent with same grant is FORBIDDEN.
        const digest2 = await computeActionDigest('Write', { path: 'b.txt' })
        const req2: PendingRequest = { ...req1, nativeRequestId: 'nreq-g4-2', actionDigest: digest2 }
        for (const listener of sessionListeners) {
          listener({
            kind: 'request.opened',
            source: 'native-event',
            providerInstanceId: PID,
            generation: 1,
            confidence: 'high',
            sequence: 2,
            occurredAt: T0,
            sessionRef: TARGET,
            request: req2,
          })
        }
        const dec2Id = (await waitOpened('nreq-g4-2')) as never

        const agentAttempt = await otherAgentCoord.command('respondDecision', {
          requestId: asRequestId('g4-agent-denied'),
          decisionId: dec2Id,
          revision: 0 as Revision,
          expectedActionDigest: digest2,
          decision: { action: 'approve' },
        })
        expect(agentAttempt.ok).toBe(false)
        if (!agentAttempt.ok) expect(agentAttempt.error.code).toBe('FORBIDDEN')

        // Off-route human with ONLY coordination.decision.respond (no approve grant) -> FORBIDDEN.
        const respondOnlyAttempt = await humanRespondOnlyCoord.command('respondDecision', {
          requestId: asRequestId('g4-human-respond-only-denied'),
          decisionId: dec2Id,
          revision: 0 as Revision,
          expectedActionDigest: digest2,
          decision: { action: 'approve' },
        })
        expect(respondOnlyAttempt.ok).toBe(false)
        if (!respondOnlyAttempt.ok) expect(respondOnlyAttempt.error.code).toBe('FORBIDDEN')

        const ov2 = await humanOpsCoord.command('respondDecision', {
          requestId: asRequestId('g4-ov-2'),
          decisionId: dec2Id,
          revision: 0 as Revision,
          expectedActionDigest: digest2,
          decision: { action: 'approve' },
        })
        expect(ov2.ok).toBe(true)
        if (!ov2.ok) return
        expect(ov2.value.decision.override?.note).toBe('override of stage 0 by p_human_ops')

        await new Promise((r) => setTimeout(r, 40))
        expect(bridgeApplied).toEqual(['nreq-g4-1', 'nreq-g4-2'])
      } finally {
        unsubOpened()
        unsubDecided()
        bridge.dispose()
        disposeIngress()
      }
    } finally {
      cFork.dispose()
      oFork.dispose()
      sFork.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
