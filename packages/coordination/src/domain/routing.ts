/**
 * Deterministic approval-routing policy registry and apply-request ID derivation (ADR-0011 §1-2).
 * Policy evaluation is side-effect free and deterministic; duplicate policy IDs throw `CONFLICT`.
 */
import {
  asRequestId,
  conductableError,
  type Disposer,
  type RequestId,
  type Revision,
} from '@conductable/api-v1/common'
import type {
  DecisionId,
  DecisionRouteExplanationV1,
  DecisionRouteStageV1,
  EscalationPolicyId,
  EscalationPolicyInputV1,
  EscalationPolicyV1,
} from '@conductable/api-v1/coordination'

/**
 * Derives the deterministic `requestId` passed to `SessionClientV1.command('resolveRequest', ...)`
 * and queried via `SessionClientV1.query('commandStatus', { requestId })` under the same principal.
 */
export function deterministicApplyRequestId(decisionId: DecisionId, revision: Revision): RequestId {
  return asRequestId(`apply_v1_${decisionId}_r${revision}`)
}

/** Evaluated route plus its deterministic explanation for `explainDecisionRoute`. */
export interface EvaluatedRoute {
  /** Ordered escalation stages. */
  readonly route: readonly DecisionRouteStageV1[]
  /** Optional deterministic low-risk auto-decision returned by the policy. */
  readonly autoDecision?: import('@conductable/api-v1/session').RequestDecisionV1
  /** Deterministic explanation stored alongside the Decision. */
  readonly explanation: DecisionRouteExplanationV1
}

/** Registry of deterministic `EscalationPolicyV1` plugins. */
export class EscalationPolicyRegistry {
  private readonly policies = new Map<EscalationPolicyId, EscalationPolicyV1>()

  /** Registers an escalation policy; duplicate active ID throws `CONFLICT`. */
  register(policy: EscalationPolicyV1): Disposer {
    if (this.policies.has(policy.id)) {
      throw conductableError('CONFLICT', `Escalation policy '${policy.id}' is already registered`)
    }
    this.policies.set(policy.id, policy)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.policies.get(policy.id) === policy) this.policies.delete(policy.id)
    }
  }

  /** Evaluates the active policy (in registration order) to produce a deterministic route and explanation. */
  evaluate(decisionId: DecisionId, input: EscalationPolicyInputV1): EvaluatedRoute {
    const first = this.policies.values().next().value as EscalationPolicyV1 | undefined
    if (!first) {
      throw conductableError('UNAVAILABLE', 'No EscalationPolicyV1 is registered')
    }
    const result = first.evaluate(input)
    if (result.route.length === 0) {
      throw conductableError('INVALID', `Escalation policy '${first.id}' returned an empty route`)
    }
    const explanation: DecisionRouteExplanationV1 = {
      decisionId,
      currentStage: 0,
      route: result.route,
      matchedPolicyId: first.id,
      ...(input.domain !== undefined ? { domain: input.domain } : {}),
      reason: result.reason,
    }
    return {
      route: result.route,
      ...(result.autoDecision !== undefined ? { autoDecision: result.autoDecision } : {}),
      explanation,
    }
  }

  /** Clears all registered policies on service disposal. */
  clear(): void {
    this.policies.clear()
  }
}
