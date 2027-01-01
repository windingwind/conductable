/**
 * In-memory `AccessServiceV1` test harness implementing ADR-0007 §2–5 for
 * contract and security tests of `@conductable/organization` and `@conductable/messaging`.
 */
import {
  ACCESS_API_VERSION,
  validateAccessCredential,
  type AccessCredentialV1,
  type AccessPrincipalV1,
  type AccessServiceV1,
  type AccessSubjectV1,
  type AuthorityAdapterV1,
  type AuthorityRequestV1,
  type BoundClientV1,
  type BoundViewProviderV1,
  type IngressId,
  type IngressVerifierV1,
} from '../../packages/api-v1/src/access/index.js'
import {
  conductableError,
  fail,
  ok,
  type Disposer,
  type IdentityNamespace,
  type ResultV1,
} from '../../packages/api-v1/src/common/index.js'
import type { MessagingClientV1 } from '../../packages/api-v1/src/messaging/index.js'
import type { BindingId, OrganizationClientV1 } from '../../packages/api-v1/src/organization/index.js'
import type { SessionClientV1 } from '../../packages/api-v1/src/session/index.js'

const UNAVAILABLE_VIEW_ERROR = conductableError('UNAVAILABLE', 'domain service view not registered')

function unavailableOrganizationView(): OrganizationClientV1 {
  return {
    query: async () => fail(UNAVAILABLE_VIEW_ERROR),
    command: async () => fail(UNAVAILABLE_VIEW_ERROR),
    subscribe: () => () => {},
  }
}

function unavailableMessagingView(): MessagingClientV1 {
  return {
    query: async () => fail(UNAVAILABLE_VIEW_ERROR),
    command: async () => fail(UNAVAILABLE_VIEW_ERROR),
    subscribe: () => () => {},
  }
}

function unavailableSessionView(): SessionClientV1 {
  return {
    query: async () => fail(UNAVAILABLE_VIEW_ERROR),
    command: async () => fail(UNAVAILABLE_VIEW_ERROR),
    subscribe: () => () => {},
  }
}

/** Create an in-memory `AccessServiceV1` for contract & security tests. */
export function createTestAccessService(ownerSecret = 'test-local-owner-secret'): AccessServiceV1 {
  let authority: AuthorityAdapterV1 | undefined
  let unsubAuthorityInvalidation: Disposer | undefined
  const ingresses = new Map<IngressId, IngressVerifierV1>()
  let orgView: Extract<BoundViewProviderV1, { readonly kind: 'organization' }> | undefined
  let msgView: Extract<BoundViewProviderV1, { readonly kind: 'messaging' }> | undefined
  let sessionView: Extract<BoundViewProviderV1, { readonly kind: 'session' }> | undefined
  const invalidatorsByBinding = new Map<BindingId, Set<() => void>>()

  const invalidateBinding = (bindingId: BindingId): void => {
    const set = invalidatorsByBinding.get(bindingId)
    if (!set) return
    invalidatorsByBinding.delete(bindingId)
    for (const fn of Array.from(set)) fn()
  }

  const makePrincipal = (subject: AccessSubjectV1): AccessPrincipalV1 => {
    let invalidated = false
    const listeners = new Set<() => void>()
    const namespace = (subject.kind === 'localOwner' ? 'ns:localOwner' : `ns:${subject.participantId}`) as IdentityNamespace

    const triggerInvalidation = () => {
      if (invalidated) return
      invalidated = true
      for (const listener of Array.from(listeners)) {
        try {
          listener()
        } catch {
          // Isolate listener errors.
        }
      }
      listeners.clear()
    }

    if (subject.kind === 'participant') {
      let set = invalidatorsByBinding.get(subject.bindingId)
      if (!set) {
        set = new Set()
        invalidatorsByBinding.set(subject.bindingId, set)
      }
      set.add(triggerInvalidation)
    }

    const check = (): ResultV1<void> => {
      if (invalidated) return fail(conductableError('FORBIDDEN', 'principal has been invalidated'))
      if (subject.kind === 'participant') {
        if (!authority) return fail(conductableError('UNAVAILABLE', 'authority adapter unavailable'))
        if (!authority.isBindingActive(subject.bindingId, subject.epoch)) {
          triggerInvalidation()
          return fail(conductableError('FORBIDDEN', 'endpoint binding is no longer active'))
        }
      }
      return ok(undefined)
    }

    return {
      subject,
      namespace,
      check,
      async authorize(request: AuthorityRequestV1): Promise<ResultV1<void>> {
        const chk = check()
        if (!chk.ok) return chk
        if (!authority) {
          return subject.kind === 'localOwner'
            ? ok(undefined)
            : fail(conductableError('FORBIDDEN', 'authority adapter unavailable'))
        }
        return authority.authorize(subject, request)
      },
      onInvalidated(listener: () => void): Disposer {
        if (invalidated) {
          listener()
          return () => {}
        }
        listeners.add(listener)
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            listeners.delete(listener)
          }
        }
      },
    }
  }

  return {
    apiVersion: ACCESS_API_VERSION,
    async authenticate(credential: AccessCredentialV1): Promise<ResultV1<BoundClientV1>> {
      const valid = validateAccessCredential(credential)
      if (!valid.ok) return valid

      let subject: AccessSubjectV1
      if (credential.kind === 'localOwner') {
        if (credential.secret !== ownerSecret) {
          return fail(conductableError('FORBIDDEN', 'invalid local owner credential'))
        }
        const ownerId = authority?.ownerParticipant()
        subject = ownerId !== undefined ? { kind: 'localOwner', participantId: ownerId } : { kind: 'localOwner' }
      } else {
        if (!authority) return fail(conductableError('UNAVAILABLE', 'authority adapter not registered'))
        const verifier = ingresses.get(credential.ingressId)
        if (!verifier || !verifier.accepts.includes(credential.kind)) {
          return fail(conductableError('UNAVAILABLE', 'ingress verifier not registered'))
        }
        const verified = await verifier.verify(credential)
        if (!verified) return fail(conductableError('FORBIDDEN', 'credential rejected by ingress'))
        if (credential.kind === 'endpointBinding' && verified.epoch === undefined) {
          return fail(conductableError('FORBIDDEN', 'endpointBinding verification requires epoch'))
        }
        const resolved = await authority.resolveBinding(verified)
        if (!resolved.ok) return resolved
        subject = {
          kind: 'participant',
          participantId: resolved.value.participantId,
          endpointRef: verified.endpointRef,
          bindingId: resolved.value.bindingId,
          epoch: resolved.value.epoch,
          ingressId: credential.ingressId,
        }
      }

      const principal = makePrincipal(subject)
      return ok({
        organization: orgView ? orgView.open(principal) : unavailableOrganizationView(),
        messaging: msgView ? msgView.open(principal) : unavailableMessagingView(),
        session: sessionView ? sessionView.open(principal) : unavailableSessionView(),
        check: principal.check,
        onInvalidated: principal.onInvalidated,
      })
    },
    register(kind: string, item: unknown): Disposer {
      if (kind === 'authority') {
        if (authority) throw conductableError('CONFLICT', 'authority adapter already registered')
        authority = item as AuthorityAdapterV1
        unsubAuthorityInvalidation = authority.onBindingInvalidated(invalidateBinding)
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            unsubAuthorityInvalidation?.()
            unsubAuthorityInvalidation = undefined
            authority = undefined
          }
        }
      }
      if (kind === 'ingress') {
        const verifier = item as IngressVerifierV1
        if (ingresses.has(verifier.id)) throw conductableError('CONFLICT', `ingress already registered: ${verifier.id}`)
        ingresses.set(verifier.id, verifier)
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            ingresses.delete(verifier.id)
          }
        }
      }
      if (kind === 'view') {
        const view = item as BoundViewProviderV1
        if (view.kind === 'organization') {
          if (orgView) throw conductableError('CONFLICT', 'organization view already registered')
          orgView = view
          return () => { if (orgView === view) orgView = undefined }
        }
        if (view.kind === 'messaging') {
          if (msgView) throw conductableError('CONFLICT', 'messaging view already registered')
          msgView = view
          return () => { if (msgView === view) msgView = undefined }
        }
        if (view.kind === 'session') {
          if (sessionView) throw conductableError('CONFLICT', 'session view already registered')
          sessionView = view
          return () => { if (sessionView === view) sessionView = undefined }
        }
      }
      throw conductableError('INVALID', `unsupported access registration kind: ${kind}`)
    },
  }
}

/** Unwrap a successful `ResultV1` in tests, failing loudly with the error if `!res.ok`. */
export function unwrapOk<T>(res: ResultV1<T>): T {
  if (!res.ok) throw new Error(`expected ok ResultV1, got ${res.error.code}: ${res.error.message}`)
  return res.value
}
