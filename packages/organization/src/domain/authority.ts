/**
 * Default-deny authorization evaluation for `@conductable/organization`.
 *
 * Enforces host-bound caller epoch verification, explicit deny precedence,
 * temporary grant expiry, and limited management-tree inheritance (spec pp.19, 30).
 */
import type {
  CallerBindingV1,
  GrantV1,
  OrganizationPolicyV1,
  ParticipantId,
  ScopeId,
  ScopeV1,
} from '@conductable/api-v1/organization'
import { isManagerOf, scopeLineage, type ManagesEdge } from './graph.js'

/** Actions eligible for limited management-tree inheritance (never interrupt/readHistory/approve). */
const MANAGER_INHERITED_ACTIONS = new Set(['read', 'message', 'delegate'])

/** Input to pure authority evaluation. */
export interface AuthorityCheckInput {
  readonly caller: CallerBindingV1
  readonly callerBindingActive: boolean
  readonly action: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly targetParticipantId?: ParticipantId
  readonly scopes: ReadonlyMap<ScopeId, ScopeV1>
  readonly grants: readonly GrantV1[]
  readonly managesEdges: readonly ManagesEdge[]
  readonly policies: readonly OrganizationPolicyV1[]
  readonly now: number
}

/** Result of pure authority evaluation before audit persistence. */
export interface AuthorityCheckOutcome {
  readonly allowed: boolean
  readonly reason: string
  readonly matchedGrantId?: string
  readonly matchedPolicyId?: string
  readonly deniedByExplicitDeny: boolean
}

function grantMatches(
  grant: GrantV1,
  principalId: ParticipantId,
  action: string,
  lineage: readonly ScopeId[],
  resourceRef: string | undefined,
  now: number,
): boolean {
  if (grant.principalId !== principalId) return false
  if (grant.expiresAt !== undefined && grant.expiresAt <= now) return false
  if (!lineage.includes(grant.scopeId)) return false
  if (grant.capability !== '*' && grant.capability !== action) return false
  if (grant.resourceRef !== undefined && grant.resourceRef !== resourceRef) return false
  return true
}

/** Evaluate default-deny authorization with explicit deny precedence and expiry checks. */
export function evaluateAuthority(input: AuthorityCheckInput): AuthorityCheckOutcome {
  if (!input.callerBindingActive) {
    return { allowed: false, reason: 'invalid-or-stale-caller-binding', deniedByExplicitDeny: false }
  }
  const lineage = scopeLineage(input.scopes, input.scopeId)
  const matchingGrants = input.grants.filter(g =>
    grantMatches(g, input.caller.participantId, input.action, lineage, input.resourceRef, input.now),
  )

  const explicitDeny = matchingGrants.find(g => g.effect === 'deny')
  if (explicitDeny) {
    return {
      allowed: false,
      reason: 'explicit-deny-grant',
      matchedGrantId: explicitDeny.id,
      deniedByExplicitDeny: true,
    }
  }

  const targetId = input.targetParticipantId
  const managesTarget =
    targetId !== undefined
    && lineage.some(sId => isManagerOf(input.managesEdges, sId, input.caller.participantId, targetId))

  let policyAllow: { id: string; reason: string } | undefined
  for (const policy of input.policies) {
    const decision = policy.evaluate({
      caller: input.caller,
      action: input.action,
      scopeId: input.scopeId,
      ...(input.resourceRef !== undefined ? { resourceRef: input.resourceRef } : {}),
      ...(input.targetParticipantId !== undefined ? { targetParticipantId: input.targetParticipantId } : {}),
      isManagerOfTarget: managesTarget,
      now: input.now,
    })
    if (decision?.effect === 'deny') {
      return { allowed: false, reason: decision.reason, matchedPolicyId: policy.id, deniedByExplicitDeny: true }
    }
    if (decision?.effect === 'allow' && policyAllow === undefined) {
      policyAllow = { id: policy.id, reason: decision.reason }
    }
  }

  const allowGrant = matchingGrants.find(g => g.effect === 'allow')
  if (allowGrant) {
    return { allowed: true, reason: 'allow-grant', matchedGrantId: allowGrant.id, deniedByExplicitDeny: false }
  }
  if (policyAllow) {
    return { allowed: true, reason: policyAllow.reason, matchedPolicyId: policyAllow.id, deniedByExplicitDeny: false }
  }
  if (managesTarget && MANAGER_INHERITED_ACTIONS.has(input.action)) {
    return { allowed: true, reason: 'management-tree-limited-inheritance', deniedByExplicitDeny: false }
  }
  return { allowed: false, reason: 'default-deny', deniedByExplicitDeny: false }
}
