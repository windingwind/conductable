import type { BoundClientV1 } from '@conductable/api-v1/access'
import type { EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { ProviderInstanceId } from '@conductable/api-v1/session'
import { describe, expect, it } from 'vitest'
import { mergeConductorBindings, resolveOrgConductorBindings } from './org-binding-resolver.js'

const DSH_PID = 'provider-dsh:local' as ProviderInstanceId
const TOP_P = 'tpl:team-two-level-conductor:top_conductor' as ParticipantId
const SUB_P = 'tpl:team-two-level-conductor:sub_conductor' as ParticipantId
const WORKER_P = 'tpl:team-two-level-conductor:worker_a' as ParticipantId
const HUMAN_P = 'p_owner' as ParticipantId
const CHAN_AGENT_P = 'p_chan_agent' as ParticipantId
const DENIED_AGENT_P = 'p_denied_agent' as ParticipantId
const TEAM_SCOPE = 'team' as ScopeId
const DELIVERY_SCOPE = 'delivery' as ScopeId

function makeFakeOwnerClient(): BoundClientV1 {
  const participants = [
    { id: HUMAN_P, kind: 'human' },
    { id: TOP_P, kind: 'agent' },
    { id: SUB_P, kind: 'agent' },
    { id: WORKER_P, kind: 'agent' },
    { id: CHAN_AGENT_P, kind: 'agent' },
    { id: DENIED_AGENT_P, kind: 'agent' },
  ]
  const grantsByPrincipal: Record<string, Array<{ id: string; principalId: string; capability: string; scopeId: string; effect: 'allow' | 'deny' }>> = {
    [HUMAN_P]: [{ id: 'g0', principalId: HUMAN_P, capability: '*', scopeId: TEAM_SCOPE, effect: 'allow' }],
    [TOP_P]: [
      { id: 'g1r', principalId: TOP_P, capability: 'coordination.decision.read', scopeId: TEAM_SCOPE, effect: 'allow' },
      { id: 'g1', principalId: TOP_P, capability: 'coordination.decision.respond', scopeId: TEAM_SCOPE, effect: 'allow' },
      { id: 'g2', principalId: TOP_P, capability: 'coordination.decision.escalate', scopeId: TEAM_SCOPE, effect: 'allow' },
    ],
    [SUB_P]: [
      { id: 'g3r', principalId: SUB_P, capability: 'coordination.decision.read', scopeId: DELIVERY_SCOPE, effect: 'allow' },
      { id: 'g3', principalId: SUB_P, capability: 'coordination.decision.escalate', scopeId: DELIVERY_SCOPE, effect: 'allow' },
    ],
    [WORKER_P]: [
      { id: 'g4', principalId: WORKER_P, capability: 'coordination.report.submit', scopeId: DELIVERY_SCOPE, effect: 'allow' },
    ],
    [CHAN_AGENT_P]: [
      { id: 'g5', principalId: CHAN_AGENT_P, capability: 'coordination.decision.respond', scopeId: TEAM_SCOPE, effect: 'allow' },
    ],
    [DENIED_AGENT_P]: [
      { id: 'g6', principalId: DENIED_AGENT_P, capability: 'coordination.decision.respond', scopeId: TEAM_SCOPE, effect: 'allow' },
      { id: 'g7', principalId: DENIED_AGENT_P, capability: 'coordination.decision.respond', scopeId: TEAM_SCOPE, effect: 'deny' },
    ],
  }
  const bindingsByParticipant: Record<string, Array<{ id: string; participantId: string; endpointRef: string; primary: boolean; epoch: number }>> = {
    [HUMAN_P]: [{ id: 'b0', participantId: HUMAN_P, endpointRef: 'provider-dsh:local:human-1', primary: true, epoch: 1 }],
    [TOP_P]: [{ id: 'b1', participantId: TOP_P, endpointRef: 'provider-dsh:local:top-sess', primary: true, epoch: 1 }],
    [SUB_P]: [{ id: 'b2', participantId: SUB_P, endpointRef: 'provider-dsh:local:sub-sess', primary: true, epoch: 1 }],
    [WORKER_P]: [{ id: 'b3', participantId: WORKER_P, endpointRef: 'provider-dsh:local:worker-sess', primary: true, epoch: 1 }],
    [CHAN_AGENT_P]: [{ id: 'b4', participantId: CHAN_AGENT_P, endpointRef: 'telegram:bot-1:chat-9', primary: true, epoch: 1 }],
    [DENIED_AGENT_P]: [{ id: 'b5', participantId: DENIED_AGENT_P, endpointRef: 'provider-dsh:local:denied-sess', primary: true, epoch: 1 }],
  }

  return {
    organization: {
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'participants') return { ok: true, value: { items: participants } }
        if (name === 'grants') {
          return { ok: true, value: { items: grantsByPrincipal[String(input['principalId'])] ?? [] } }
        }
        if (name === 'bindings') {
          return { ok: true, value: { items: bindingsByParticipant[String(input['participantId'])] ?? [] } }
        }
        return { ok: false, error: { code: 'INVALID', message: 'unexpected query' } }
      },
    },
  } as unknown as BoundClientV1
}

describe('org -> conductor binding resolver (PI-06)', () => {
  it('derives only qualifying agent conductors and excludes humans, workers, channel endpoints, and denied grants', async () => {
    const res = await resolveOrgConductorBindings(makeFakeOwnerClient())
    expect(res.ok).toBe(true)
    expect(res.bindings).toEqual([
      {
        participantId: SUB_P,
        providerInstanceId: DSH_PID,
        endpointRef: 'provider-dsh:local:sub-sess' as EndpointRef,
        scopeId: DELIVERY_SCOPE,
      },
      {
        participantId: TOP_P,
        providerInstanceId: DSH_PID,
        endpointRef: 'provider-dsh:local:top-sess' as EndpointRef,
        scopeId: TEAM_SCOPE,
      },
    ])
  })

  it('merges persisted overrides over org-derived bindings and respects excluded participants', () => {
    const merged = mergeConductorBindings({
      orgDerived: [
        { participantId: SUB_P, providerInstanceId: DSH_PID, scopeId: DELIVERY_SCOPE },
        { participantId: TOP_P, providerInstanceId: DSH_PID, scopeId: TEAM_SCOPE },
      ],
      staticBindings: [],
      persistedBindings: [
        { participantId: TOP_P, providerInstanceId: DSH_PID, scopeId: TEAM_SCOPE, title: 'Adjusted Top' },
      ],
      excludedParticipantIds: [SUB_P],
    })
    expect(merged).toEqual([
      { participantId: TOP_P, providerInstanceId: DSH_PID, scopeId: TEAM_SCOPE, title: 'Adjusted Top' },
    ])
  })
})
