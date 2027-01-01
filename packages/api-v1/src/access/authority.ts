/**
 * Trusted ports the access service relies on (ADR-0007 §3, §4, §6, §9). Organization supplies the
 * authority adapter (the authorization port formerly inside `@conductable/session`, now shared by all
 * domains); ingresses supply credential verifiers. Ports reject with `ConductableErrorV1` values.
 * With no authority adapter registered, only the local owner authenticates and external
 * ingress credentials yield `UNAVAILABLE` (ADR-0007 §4, owner decision D300(d)).
 */
import type { Disposer, ResultV1 } from '../common/index.js'
import type { BindingId, EndpointRef, ParticipantId } from '../organization/types.js'
import type { IngressCredentialKind, IngressCredentialV1, IngressId } from './credentials.js'
import type { AccessSubjectV1, AuthorityRequestV1 } from './principal.js'

/** What an ingress verifier vouches for: the endpoint the credential controls. */
export interface VerifiedEndpointV1 {
  /** Endpoint the credential belongs to. */
  readonly endpointRef: EndpointRef
  /**
   * Binding epoch the credential was minted for. Required for `endpointBinding` credentials: the access
   * service answers `FORBIDDEN` when such a verification returns no epoch, so a stale token never
   * falls back to the current binding.
   */
  readonly epoch?: number
}

/** Credential verifier registered by an ingress via `AccessServiceV1.register('ingress', ...)`. */
export interface IngressVerifierV1 {
  /** Unique ingress id; credentials name it in `ingressId`. */
  readonly id: IngressId
  /** Credential kinds this ingress verifies. */
  readonly accepts: readonly IngressCredentialKind[]
  /** Resolves the endpoint a credential controls; `undefined` when the credential is unknown, revoked or pending. */
  verify(credential: IngressCredentialV1): Promise<VerifiedEndpointV1 | undefined>
}

/** Active endpoint binding resolved by the authority adapter. */
export interface ResolvedBindingV1 {
  /** Binding id. */
  readonly bindingId: BindingId
  /** Participant the endpoint is bound to. */
  readonly participantId: ParticipantId
  /** Current binding epoch. */
  readonly epoch: number
}

/** Authorization port implemented by organization and registered via `AccessServiceV1.register('authority', ...)`. */
export interface AuthorityAdapterV1 {
  /**
   * Resolves the single active binding of `endpoint`. Returns `NOT_FOUND` only when `endpoint` has
   * never been bound; revoked, replaced, ambiguous (more than one active binding), or epoch-mismatched
   * endpoints resolve to `FORBIDDEN` (ADR-0006 §3, ADR-0007 §6: lookups fail closed).
   */
  resolveBinding(endpoint: VerifiedEndpointV1): Promise<ResultV1<ResolvedBindingV1>>
  /** Returns true while `bindingId` is active at `epoch`. */
  isBindingActive(bindingId: BindingId, epoch: number): boolean
  /** Organization participant representing the local owner, if one is designated. */
  ownerParticipant(): ParticipantId | undefined
  /** Evaluates `request` for `subject` over every affected resource and scope; denial is `FORBIDDEN`. */
  authorize(subject: AccessSubjectV1, request: AuthorityRequestV1): Promise<ResultV1<void>>
  /** Notifies `listener` when a binding is revoked or replaced, so dependent principals invalidate at once. */
  onBindingInvalidated(listener: (bindingId: BindingId) => void): Disposer
}
