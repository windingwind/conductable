/**
 * Trusted ports the access service relies on (ADR-0007 §3, §4, §6, §9). Organization supplies the
 * authority adapter (the authorization port formerly inside `@conductable/session`, now shared by all
 * domains); ingresses supply credential verifiers. Ports reject with `ConductableErrorV1` values.
 * With no authority adapter registered, only the local owner authenticates and external
 * ingress credentials yield `UNAVAILABLE` (ADR-0007 §4, owner decision D300(d)).
 */
import type { Disposer, ResultV1 } from '../common/index.js'
import type { BindingId, EndpointRef, ParticipantId } from '../organization/types.js'
import {
  REMOTE_UI_INGRESS_ID,
  type IngressCredentialKind,
  type IngressCredentialV1,
  type IngressId,
} from './credentials.js'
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

/** Token verification callback for a remote or UI ingress (`kind: 'remoteUi'`, ADR-0007 §3, D326 PI-02). */
export type RemoteUiTokenVerifierV1 = (
  token: string,
) => Promise<VerifiedEndpointV1 | undefined> | VerifiedEndpointV1 | undefined

/** Specialized `IngressVerifierV1` restricted to `remoteUi` credentials (ADR-0007 §3, D326 PI-02). */
export interface RemoteUiIngressVerifierV1 extends IngressVerifierV1 {
  /** Strictly accepts `remoteUi` credentials only. */
  readonly accepts: readonly ['remoteUi']
}

/**
 * Builds an `IngressVerifierV1` restricted to `kind: 'remoteUi'` credentials for the given
 * `ingressId` (defaults to `REMOTE_UI_INGRESS_ID`). Rejects other credential kinds and mismatched
 * ingress ids with `undefined` without echoing token values.
 */
export function createRemoteUiIngressVerifier(input: {
  readonly id?: IngressId
  readonly verifyToken: RemoteUiTokenVerifierV1
}): RemoteUiIngressVerifierV1 {
  const id = input.id ?? REMOTE_UI_INGRESS_ID
  return {
    id,
    accepts: ['remoteUi'],
    async verify(credential: IngressCredentialV1): Promise<VerifiedEndpointV1 | undefined> {
      if (credential.kind !== 'remoteUi' || credential.ingressId !== id) return undefined
      if (credential.token.trim().length === 0) return undefined
      return await input.verifyToken(credential.token)
    },
  }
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
