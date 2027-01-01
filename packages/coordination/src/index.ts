/**
 * @conductable/coordination — DSH (Cordis) plugin entry.
 *
 * W0 scaffold: this plugin activates and registers nothing. Implementation belongs to W4
 * (R04,R05). Do not report any capability of this package as PASS until real-host evidence exists.
 *
 * Rules (AGENTS.md, docs/architecture.md):
 * - Import conductable contracts only from '@conductable/api-v1' (and its declared subpaths).
 * - Resolve other conductable services at runtime through `inject`, never by importing their packages.
 * - Use only documented DSH/Cordis services for the pinned host version.
 */
import type { Context } from '@deepseek-ai/cordis'

export const name = 'conductable-coordination'

export function apply(_ctx: Context): void {
  // Full Cordis facade composition wires Task + Decision slices together once api-v1 lands.
}

export {
  buildResolveRequestInput,
  computeResolveRequestDigest,
  type BoundApplyContext,
} from './domain/decision-apply.js'
export {
  createDecisionService,
  type DecisionClientView,
  type DecisionCommandName,
  type DecisionQueryName,
  type DecisionServiceHandle,
  type DecisionServiceOptions,
  type NativeRequestVerifier,
} from './domain/decision-service.js'
export {
  deterministicApplyRequestId,
  EscalationPolicyRegistry,
  type EvaluatedRoute,
} from './domain/routing.js'
export {
  InMemoryDecisionRepository,
  type CreateDecisionAtomicInput,
  type DecisionLedgerWrite,
  type DecisionOutboxEntry,
  type DecisionRepository,
  type ListDecisionsFilter,
  type UpdateDecisionCasInput,
} from './infra/decision-repository.js'
export {
  DECISION_SCHEMA_VERSION,
  SqliteDecisionRepository,
  type SqliteDecisionRepositoryOptions,
} from './infra/sqlite-decision-repository.js'
