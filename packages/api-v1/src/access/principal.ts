/**
 * The authenticated principal as seen by trusted domain services (ADR-0007 §1-2, §5).
 * A principal is a live runtime binding held by the access service and handed only to registered
 * view providers; it is not a DTO and never appears in requests, ledgers, events or traces (only its
 * opaque `namespace` keys ledgers). The interface shape alone is not the security boundary: services
 * accept principals solely through `BoundViewProviderV1.open`, called by the access service.
 */
import type { Disposer, IdentityNamespace, ResultV1 } from '../common/index.js'
import type { BindingId, EndpointRef, ParticipantId, ScopeId } from '../organization/types.js'
import type { IngressId } from './credentials.js'

/** Who the principal is: the local owner, or a participant acting through one bound endpoint. */
export type AccessSubjectV1 =
  | {
      /** Authenticated with the local owner secret. */
      readonly kind: 'localOwner'
      /** Owner's organization participant, when organization is present and designates one. */
      readonly participantId?: ParticipantId
    }
  | {
      /** Authenticated through an ingress for one active endpoint binding. */
      readonly kind: 'participant'
      /** Stable organization identity. */
      readonly participantId: ParticipantId
      /** Endpoint the caller entered through. */
      readonly endpointRef: EndpointRef
      /** Active binding of that endpoint. */
      readonly bindingId: BindingId
      /** Binding epoch at authentication; a newer epoch invalidates the principal. */
      readonly epoch: number
      /** Ingress that verified the credential. */
      readonly ingressId: IngressId
    }

/** One operation to authorize: an action on a resource within a scope (ADR-0007 §1, Authority). */
export interface AuthorityRequestV1 {
  /** Action name, `<domain>.<operation>` (e.g. `session.send`, `messaging.send`, `organization.commit`). */
  readonly action: string
  /** Scope the action applies to, when the resource is scoped. */
  readonly scopeId?: ScopeId
  /** Target resource reference (session id, delivery id, endpoint ref, ...). */
  readonly resourceRef?: string
  /** Target participant, when the action concerns another participant. */
  readonly targetParticipantId?: ParticipantId
}

/** Runtime principal handed to domain services when the access service opens a bound view. */
export interface AccessPrincipalV1 {
  /** Authenticated subject; read by trusted services to stamp records (e.g. message `from`). */
  readonly subject: AccessSubjectV1
  /** Ledger namespace of this identity (ADR-0007 §7 step 2). */
  readonly namespace: IdentityNamespace
  /** Verifies the binding is still valid; `FORBIDDEN` after revocation or epoch change (ADR-0007 §5). */
  check(): ResultV1<void>
  /**
   * Verifies validity, then evaluates authority through the registered `AuthorityAdapterV1`.
   * Without an adapter only the local owner is authorized. Denial is `FORBIDDEN`.
   */
  authorize(request: AuthorityRequestV1): Promise<ResultV1<void>>
  /** Calls `listener` once when the principal is invalidated, so services end its subscriptions. */
  onInvalidated(listener: () => void): Disposer
}
