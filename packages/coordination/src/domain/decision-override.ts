/**
 * Human-override eligibility, authorization, and audit helpers for `DecisionRuntime.handleRespond`
 * (ADR-0011 Open Question 4, owner directive D325).
 *
 * Rules:
 * - Active-stage approver: normal `'active'` response.
 * - `localOwner`: always allowed; records an override audit when superseding another stage approver.
 * - Human `participant` NOT on the active stage:
 *   - Earlier-stage approvers on the route are NEVER allowed to override (`FORBIDDEN`).
 *   - Agents/services are NEVER allowed to override (`FORBIDDEN`).
 *   - Allowed if the verified human is a later `kind === 'human'` approver on the route OR holds an
 *     approve/respond grant (`coordination.decision.respond` or `coordination.decision.approve`) on
 *     `decision.scopeId`.
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import { type ResultV1 } from '@conductable/api-v1/common'
import type { DecisionOverrideV1, DecisionV1 } from '@conductable/api-v1/coordination'
import type { ParticipantId, ParticipantKind } from '@conductable/api-v1/organization'
import type { ParticipantKindResolver } from './decision-types.js'

/** Outcome of evaluating whether `principal` may call `respondDecision` on `decision`. */
export type RespondEligibility =
  | { readonly allowed: true; readonly mode: 'active' }
  | { readonly allowed: true; readonly mode: 'override-later-route' | 'override-scoped-grant' }
  | { readonly allowed: false; readonly reason: string }

function resolveActorId(principal: AccessPrincipalV1): ParticipantId {
  return principal.subject.participantId ?? ('owner' as ParticipantId)
}

async function safeResolveParticipantKind(
  resolver: ParticipantKindResolver,
  participantId: ParticipantId,
): Promise<ParticipantKind | undefined> {
  try {
    return await resolver(participantId)
  } catch {
    return undefined
  }
}

/** Evaluates whether `principal` may respond to `decision` as active approver or authorized human override. */
export async function evaluateRespondEligibility(
  principal: AccessPrincipalV1,
  decision: DecisionV1,
  resolveParticipantKind?: ParticipantKindResolver,
): Promise<RespondEligibility> {
  const activeStage = decision.route[decision.currentStage]
  const actorId = resolveActorId(principal)

  if (principal.subject.kind === 'localOwner') {
    if (activeStage && activeStage.approverId !== actorId) {
      return { allowed: true, mode: 'override-scoped-grant' }
    }
    return { allowed: true, mode: 'active' }
  }

  const pid = principal.subject.participantId
  if (activeStage?.approverId === pid) {
    return { allowed: true, mode: 'active' }
  }

  const isEarlierStageApprover = decision.route.some(
    (stage, idx) => idx < decision.currentStage && stage.approverId === pid,
  )
  if (isEarlierStageApprover) {
    return { allowed: false, reason: 'Earlier-stage approver cannot override active stage' }
  }

  const laterRouteStage = decision.route.find(
    (stage, idx) => idx > decision.currentStage && stage.approverId === pid,
  )

  if (resolveParticipantKind) {
    const kind = await safeResolveParticipantKind(resolveParticipantKind, pid)
    if (kind !== 'human') {
      return { allowed: false, reason: 'Only human participants may override a pending Decision' }
    }
    return laterRouteStage?.kind === 'human'
      ? { allowed: true, mode: 'override-later-route' }
      : { allowed: true, mode: 'override-scoped-grant' }
  }

  if (laterRouteStage?.kind === 'human') {
    return { allowed: true, mode: 'override-later-route' }
  }
  return { allowed: false, reason: 'Principal is not the active stage approver for this Decision' }
}

/** Checks scope/resource authorization for a `respondDecision` call under the computed eligibility mode. */
export async function authorizeRespond(
  principal: AccessPrincipalV1,
  decision: DecisionV1,
  mode: 'active' | 'override-later-route' | 'override-scoped-grant',
): Promise<ResultV1<void>> {
  const respondAuth = await principal.authorize({
    action: 'coordination.decision.respond',
    scopeId: decision.scopeId,
    resourceRef: decision.id,
  })
  if (respondAuth.ok || mode !== 'override-scoped-grant') {
    return respondAuth
  }
  const approveAuth = await principal.authorize({
    action: 'coordination.decision.approve',
    scopeId: decision.scopeId,
    resourceRef: decision.id,
  })
  return approveAuth.ok ? approveAuth : respondAuth
}

/** Builds the standardized D325 / ADR-0011 Q4 override audit record for a superseded stage. */
export function buildDecisionOverrideAudit(
  decision: DecisionV1,
  overriddenBy: ParticipantId,
): DecisionOverrideV1 {
  const activeStage = decision.route[decision.currentStage]
  return {
    supersededStage: decision.currentStage,
    ...(activeStage ? { supersededApproverId: activeStage.approverId } : {}),
    overriddenBy,
    note: `override of stage ${decision.currentStage} by ${overriddenBy}`,
  }
}
