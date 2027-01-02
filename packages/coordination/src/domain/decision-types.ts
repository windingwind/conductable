/**
 * Public service interfaces and option types for `@conductable/coordination` Decision service
 * (ADR-0011, R05 DEC-01..03). Kept separate from `decision-service.ts` for modularity.
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import type { Disposer, IsoTimestamp, ResultV1 } from '@conductable/api-v1/common'
import type {
  CoordinationCommandsV1,
  CoordinationQueriesV1,
  DecisionEventFilterV1,
  DecisionEventListenerV1,
  DecisionId,
  DecisionV1,
  EscalationPolicyV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ParticipantKind } from '@conductable/api-v1/organization'
import type { RuntimeEventV1, SessionClientV1 } from '@conductable/api-v1/session'
import type { DecisionRepository } from '../infra/decision-repository.js'
import type { BoundApplyContext } from './decision-apply.js'

/** Query names owned by the Decision slice on `CoordinationQueriesV1`. */
export type DecisionQueryName = 'listPendingDecisions' | 'getDecision' | 'explainDecisionRoute'

/** Command names owned by the Decision slice on `CoordinationCommandsV1`. */
export type DecisionCommandName =
  | 'requestDecision'
  | 'respondDecision'
  | 'escalateDecision'
  | 'cancelDecision'
  | 'reconcileDecision'

/** Bound Decision slice view composed into `BoundClientV1.coordination` by `@conductable/coordination`. */
export interface DecisionClientView {
  /** Runs a Decision query for the bound principal. */
  query<K extends DecisionQueryName>(
    name: K,
    input: CoordinationQueriesV1[K]['input'],
  ): Promise<ResultV1<CoordinationQueriesV1[K]['output']>>
  /** Runs a Decision command for the bound principal. */
  command<K extends DecisionCommandName>(
    name: K,
    input: CoordinationCommandsV1[K]['input'],
  ): Promise<ResultV1<CoordinationCommandsV1[K]['output']>>
  /** Subscribes to authorized Decision events for the bound principal. */
  subscribeDecisions(filter: DecisionEventFilterV1, listener: DecisionEventListenerV1): Disposer
}

/** Live native-request verifier port preventing fabricated Decisions for absent/other-session requests. */
export type NativeRequestVerifier = (input: {
  readonly target: DecisionV1['target']
  readonly nativeRequestId: string
  readonly actionDigest: string
  readonly sessionGeneration: number
}) => Promise<ResultV1<void>>

/** Resolves an organization participant's kind (`'human' | 'agent' | 'service'`) for human-override checks (D325). */
export type ParticipantKindResolver = (
  participantId: ParticipantId,
) => Promise<ParticipantKind | undefined> | ParticipantKind | undefined

/** Configuration options for `createDecisionService`. */
export interface DecisionServiceOptions {
  /** Durable Decision repository (`SqliteDecisionRepository` in production, `InMemoryDecisionRepository` in tests). */
  readonly repository: DecisionRepository
  /** Live native-request verifier; `requestDecision` fails closed (`UNAVAILABLE`) when omitted. */
  readonly verifyNativeRequest?: NativeRequestVerifier
  /** Optional session view resolver for same-principal `reconcileDecision` command execution. */
  readonly resolveSessionClient?: (principal: AccessPrincipalV1) => SessionClientV1 | undefined
  /** Optional participant-kind lookup verifying human identity for direct overrides (ADR-0011 Q4, D325). */
  readonly resolveParticipantKind?: ParticipantKindResolver
  /** Optional injected wall-clock ISO timestamp source. */
  readonly clock?: () => IsoTimestamp
  /** Optional injected DecisionId generator. */
  readonly idGenerator?: () => DecisionId
  /** Optional warning logger for isolated subscriber failures. */
  readonly warn?: (message: string) => void
}

/** Handle returned by `createDecisionService`. */
export interface DecisionServiceHandle {
  /** Registers a deterministic `EscalationPolicyV1`; duplicate ID throws `CONFLICT`. */
  registerPolicy(policy: EscalationPolicyV1): Disposer
  /** Opens a bound `DecisionClientView` for `principal`. */
  openView(principal: AccessPrincipalV1): DecisionClientView
  /** Reconciles incoming `RuntimeEventV1` (`request.closed`) from `@conductable/session`. */
  handleSessionEvent(event: RuntimeEventV1, approver?: BoundApplyContext): Promise<void>
  /** Dispatches `resolveRequest` for a pending-apply Decision after checking expiry and approver binding. */
  dispatchApply(decisionId: DecisionId, approver: BoundApplyContext): Promise<ResultV1<DecisionV1>>
  /** Confirms apply completion strictly via `commandStatus` under the approving principal. */
  reconcileApplyWithSession(decisionId: DecisionId, approver: BoundApplyContext): Promise<ResultV1<DecisionV1>>
  /** Releases subscriptions and clears registered policies. */
  dispose(): void
}
