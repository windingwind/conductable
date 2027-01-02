/**
 * Access service and bound clients (ADR-0007 §2, directive §3): trusted ingress authenticates a
 * credential and receives a client bound to the resulting principal. Domain services contribute their
 * views by registering view providers; the access service opens them with the principal, so no view
 * method takes a caller, sender or reader and no consumer can obtain a default owner view.
 */
import type { Disposer, ResultV1 } from '../common/index.js'
import type { CoordinationClientV1 } from '../coordination/client.js'
import type { MessagingClientV1 } from '../messaging/client.js'
import type { OrganizationClientV1 } from '../organization/client.js'
import type { SessionClientV1 } from '../session/client.js'
import type { AuthorityAdapterV1, IngressVerifierV1 } from './authority.js'
import type { AccessCredentialV1 } from './credentials.js'
import type { AccessPrincipalV1 } from './principal.js'

/**
 * Client bound to one principal. Views of services that are not registered answer `UNAVAILABLE`.
 * After revocation or an epoch change every view answers `FORBIDDEN` and its subscriptions end (ADR-0007 §5).
 */
export interface BoundClientV1 {
  /** Organization view bound to the principal. */
  readonly organization: OrganizationClientV1
  /** Messaging view bound to the principal; sends are stamped with the principal's identity. */
  readonly messaging: MessagingClientV1
  /** Session view bound to the principal. */
  readonly session: SessionClientV1
  /** Coordination view bound to the principal (optional until `@conductable/session` wires the slot). */
  readonly coordination?: CoordinationClientV1
  /** Ok while the binding is valid; `FORBIDDEN` once invalidated. */
  check(): ResultV1<void>
  /** Calls `listener` once when the client is invalidated. */
  onInvalidated(listener: () => void): Disposer
}

/** Domain view factory registered by organization, messaging or session; `open` is called only by the access service. */
export type BoundViewProviderV1 =
  | {
      /** View slot. */
      readonly kind: 'organization'
      /** Opens the organization view for `principal`. */
      open(principal: AccessPrincipalV1): OrganizationClientV1
    }
  | {
      /** View slot. */
      readonly kind: 'messaging'
      /** Opens the messaging view for `principal`. */
      open(principal: AccessPrincipalV1): MessagingClientV1
    }
  | {
      /** View slot. */
      readonly kind: 'session'
      /** Opens the session view for `principal`. */
      open(principal: AccessPrincipalV1): SessionClientV1
    }
  | {
      /** View slot. */
      readonly kind: 'coordination'
      /** Opens the coordination view for `principal`. */
      open(principal: AccessPrincipalV1): CoordinationClientV1
    }

/** Access service provided under `ACCESS_SERVICE_KEY`. Registrations throw a `CONFLICT` error on a duplicate active slot or id. */
export interface AccessServiceV1 {
  /** Exact semantic version of the v1 access contract served by this instance. */
  readonly apiVersion: string
  /**
   * Authenticates `credential` and returns a bound client. Unknown, revoked or pending credentials
   * are `FORBIDDEN`; ingress credentials without a registered authority adapter or verifier are
   * `UNAVAILABLE`; malformed credentials are `INVALID`. Errors never echo credential material.
   */
  authenticate(credential: AccessCredentialV1): Promise<ResultV1<BoundClientV1>>
  /** Registers the single authority adapter (organization). */
  register(kind: 'authority', adapter: AuthorityAdapterV1): Disposer
  /** Registers an ingress credential verifier. */
  register(kind: 'ingress', verifier: IngressVerifierV1): Disposer
  /** Registers one domain view provider per slot. */
  register(kind: 'view', provider: BoundViewProviderV1): Disposer
  /**
   * Returns the currently registered authority adapter, or `undefined` when none is registered.
   * Trusted ingresses use this for endpoint binding resolution and invalidation; consumers must
   * always authorize actions through `BoundClientV1` / `AccessPrincipalV1`, never by calling
   * `authority.authorize` with a self-constructed subject.
   */
  getAuthority?(): AuthorityAdapterV1 | undefined
  /**
   * Subscribes to authority registration/unregistration changes (including organization reload).
   * Invokes `listener` immediately with the current adapter (or `undefined`) and on each subsequent change.
   */
  onAuthorityChanged?(listener: (adapter: AuthorityAdapterV1 | undefined) => void): Disposer
}
