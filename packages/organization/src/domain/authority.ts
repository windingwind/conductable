/**
 * Default-deny authorization evaluation for `@conductable/organization`.
 *
 * Enforces host-bound subject verification, explicit deny precedence, temporary
 * grant expiry, managed-target authority for `bindEndpoint` (M8 / ADR-0007 §6),
 * and limited management-tree inheritance (spec pp.19, 30).
 */
import type { AccessSubjectV1 } from '@conductable/api-v1/access'
import { toIsoTimestamp } from '@conductable/api-v1/common'
import type {
  AuthorityPolicyV1,
  GrantRecordV1,
  ParticipantId,
  ScopeId,
  ScopeRecordV1,
} from '@conductable/api-v1/organization'
import { isManagerOf, scopeLineage, type ManagesEdge } from './graph.js'

/** Actions eligible for limited management-tree inheritance (never interrupt/readHistory/approve). */
const MANAGER_INHERITED_ACTIONS = new Set([
  'read',
  'message',
  'delegate',
  'organization.read',
  'messaging.read',
  'messaging.send',
])

const BIND_ENDPOINT_ACTIONS = new Set(['org.bindEndpoint', 'organization.bindEndpoint'])

/** Input to pure authority evaluation. */
export interface AuthorityCheckInput {
  readonly subject: AccessSubjectV1
  readonly bindingActive: boolean
  readonly ownerParticipantId: ParticipantId
  readonly action: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly targetParticipantId?: ParticipantId
  readonly scopes: ReadonlyMap<ScopeId, ScopeRecordV1>
  readonly grants: readonly GrantRecordV1[]
  readonly managesEdges: readonly ManagesEdge[]
  readonly policies: readonly AuthorityPolicyV1[]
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

/** Returns `true` when `grant` is active at `now` and covers `(principalId, action, lineage, resourceRef)`. */
export function grantMatches(
  grant: GrantRecordV1,
  principalId: ParticipantId,
  action: string,
  lineage: readonly ScopeId[],
  resourceRef: string | undefined,
  now: number,
): boolean {
  if (grant.principalId !== principalId) return false
  if (grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= now) return false
  if (!lineage.includes(grant.scopeId)) return false
  if (grant.capability !== '*' && grant.capability !== action) return false
  if (grant.resourceRef !== undefined && grant.resourceRef !== resourceRef) return false
  return true
}

/** Evaluate default-deny authorization with explicit deny precedence, expiry, and M8 managed-target rules. */
export function evaluateAuthority(input: AuthorityCheckInput): AuthorityCheckOutcome {
  if (input.subject.kind === 'localOwner') {
    return { allowed: true, reason: 'local-owner', deniedByExplicitDeny: false }
  }
  if (!input.bindingActive) {
    return { allowed: false, reason: 'invalid-or-stale-caller-binding', deniedByExplicitDeny: false }
  }

  const actorId = input.subject.participantId
  const lineage = scopeLineage(input.scopes, input.scopeId)
  const matchingGrants = input.grants.filter(g =>
    grantMatches(g, actorId, input.action, lineage, input.resourceRef, input.now),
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
    && lineage.some(sId => isManagerOf(input.managesEdges, sId, actorId, targetId))

  let policyAllow: { id: string; reason: string } | undefined
  for (const policy of input.policies) {
    const decision = policy.evaluate({
      actorId,
      action: input.action,
      scopeId: input.scopeId,
      ...(input.resourceRef !== undefined ? { resourceRef: input.resourceRef } : {}),
      ...(input.targetParticipantId !== undefined ? { targetParticipantId: input.targetParticipantId } : {}),
      isManagerOfTarget: managesTarget,
      at: toIsoTimestamp(input.now),
    })
    if (decision?.effect === 'deny') {
      return { allowed: false, reason: decision.reason, matchedPolicyId: policy.id, deniedByExplicitDeny: true }
    }
    if (decision?.effect === 'allow' && policyAllow === undefined) {
      policyAllow = { id: policy.id, reason: decision.reason }
    }
  }

  // M8 / B1 / ADR-0007 §6: for bindEndpoint targeting another participant, a non-owner cannot target owner
  // and needs self, a resource-matching grant (including '*'), management of target in any non-denied scope, or policy allow.
  if (BIND_ENDPOINT_ACTIONS.has(input.action) && actorId !== input.ownerParticipantId && targetId !== undefined && targetId !== actorId) {
    if (targetId === input.ownerParticipantId) {
      return { allowed: false, reason: 'cannot-bind-owner-participant', deniedByExplicitDeny: false }
    }
    const targetedGrant = matchingGrants.find(g => g.effect === 'allow' && g.resourceRef === targetId)
    if (targetedGrant) {
      return { allowed: true, reason: 'allow-targeted-grant', matchedGrantId: targetedGrant.id, deniedByExplicitDeny: false }
    }
    if (policyAllow) {
      return { allowed: true, reason: policyAllow.reason, matchedPolicyId: policyAllow.id, deniedByExplicitDeny: false }
    }
    const managedScopes = new Set(input.managesEdges.map(e => e.scopeId))
    const managesInAllowedScope =
      managesTarget
      || Array.from(managedScopes).some(sId => {
        if (!isManagerOf(input.managesEdges, sId, actorId, targetId)) return false
        const sLineage = scopeLineage(input.scopes, sId)
        const deniedInScope = input.grants.some(
          g => g.effect === 'deny' && grantMatches(g, actorId, input.action, sLineage, input.resourceRef, input.now),
        )
        return !deniedInScope
      })
    if (managesInAllowedScope) {
      return { allowed: true, reason: 'managed-target-bind', deniedByExplicitDeny: false }
    }
    return { allowed: false, reason: 'target-participant-not-authorized', deniedByExplicitDeny: false }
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
