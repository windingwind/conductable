/**
 * Internal `AccessServiceV1` implementation hosted inside `@conductable/session` (ADR-0007 §9).
 * Authenticates all four credential kinds, manages bound view providers, enforces fail-closed
 * behavior when no `AuthorityAdapterV1` is registered (only `localOwner` authenticates; ingress
 * credentials get `UNAVAILABLE`), and propagates revocation / epoch invalidation immediately.
 */
import { createHash } from 'node:crypto'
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
} from '@conductable/api-v1/access'
import {
  conductableError,
  fail,
  ok,
  toConductableError,
  type Disposer,
  type IdentityNamespace,
  type ResultV1,
} from '@conductable/api-v1/common'
import type { CoordinationClientV1 } from '@conductable/api-v1/coordination'
import type { MessagingClientV1 } from '@conductable/api-v1/messaging'
import type { BindingId, OrganizationClientV1 } from '@conductable/api-v1/organization'
import type { SessionClientV1 } from '@conductable/api-v1/session'
import {
  InMemoryOwnerSecretStore,
  timingSafeEqualSecret,
  type OwnerSecretStore,
} from './owner-secret.js'

/** Configuration options for `createAccessService`. */
export interface AccessServiceOptions {
  /** Store for the local owner secret; defaults to an ephemeral random in-memory secret. */
  readonly ownerSecretStore?: OwnerSecretStore
}

/** Extended handle returned by `createAccessService` for host lifecycle management. */
export interface AccessServiceHandle extends AccessServiceV1 {
  /** Returns the current local owner secret (creating it on first call). Never log this value. */
  getOwnerSecret(): string
  /** Revalidates an `AccessSubjectV1` against the currently registered `AuthorityAdapterV1`. */
  authorizeSubject(subject: AccessSubjectV1, request: AuthorityRequestV1): Promise<ResultV1<void>>
  /** Invalidates all active principals and clears all registrations. */
  dispose(): void
}

interface TrackedPrincipal {
  readonly principal: AccessPrincipalV1
  readonly invalidate: () => void
}

function makeUnavailableView<T extends OrganizationClientV1 | MessagingClientV1 | SessionClientV1 | CoordinationClientV1>(
  principal: AccessPrincipalV1,
  domain: 'organization' | 'messaging' | 'session' | 'coordination',
): T {
  const unavailable = (): Promise<ResultV1<never>> => {
    const valid = principal.check()
    if (!valid.ok) return Promise.resolve(valid)
    return Promise.resolve(fail(conductableError('UNAVAILABLE', `${domain} service is not registered`)))
  }
  return {
    query: () => unavailable(),
    command: () => unavailable(),
    subscribe: () => () => {},
    ...(domain === 'coordination' ? { subscribeDecisions: () => () => {} } : {}),
  } as unknown as T
}

function deriveParticipantNamespace(participantId: string): IdentityNamespace {
  const hash = createHash('sha256').update(`participant:${participantId}`, 'utf8').digest('hex')
  return `ns_p_${hash.slice(0, 32)}` as IdentityNamespace
}

const LOCAL_OWNER_NAMESPACE = 'ns_local_owner' as IdentityNamespace

class AccessRuntime {
  private readonly secretStore: OwnerSecretStore
  private authority: AuthorityAdapterV1 | null = null
  private disposeAuthoritySub: Disposer | null = null
  private readonly authorityListeners = new Set<(adapter: AuthorityAdapterV1 | undefined) => void>()
  private readonly ingresses = new Map<IngressId, IngressVerifierV1>()
  private readonly views = new Map<BoundViewProviderV1['kind'], BoundViewProviderV1>()
  private readonly activePrincipals = new Set<TrackedPrincipal>()
  private readonly principalsByBinding = new Map<BindingId, Set<TrackedPrincipal>>()
  private disposed = false

  constructor(options?: AccessServiceOptions) {
    this.secretStore = options?.ownerSecretStore ?? new InMemoryOwnerSecretStore()
  }

  getOwnerSecret(): string {
    return this.secretStore.getOrCreateSecret()
  }

  private createPrincipal(subject: AccessSubjectV1, namespace: IdentityNamespace): TrackedPrincipal {
    let invalidated = false
    const listeners = new Set<() => void>()

    const invalidate = (): void => {
      if (invalidated) return
      invalidated = true
      this.activePrincipals.delete(tracked)
      if (subject.kind === 'participant') {
        const set = this.principalsByBinding.get(subject.bindingId)
        set?.delete(tracked)
        if (set && set.size === 0) this.principalsByBinding.delete(subject.bindingId)
      }
      for (const listener of Array.from(listeners)) {
        try {
          listener()
        } catch {
          // Isolate throwing invalidation listeners.
        }
      }
      listeners.clear()
    }

    const check = (): ResultV1<void> => {
      if (this.disposed || invalidated) {
        return fail(conductableError('FORBIDDEN', 'Principal has been invalidated'))
      }
      if (subject.kind === 'participant') {
        if (!this.authority || !this.authority.isBindingActive(subject.bindingId, subject.epoch)) {
          invalidate()
          return fail(conductableError('FORBIDDEN', 'Endpoint binding is no longer active'))
        }
      }
      return ok(undefined)
    }

    const authorize = async (request: AuthorityRequestV1): Promise<ResultV1<void>> => {
      const valid = check()
      if (!valid.ok) return valid
      if (this.authority) {
        try {
          const decision = await this.authority.authorize(subject, request)
          const stillValid = check()
          return stillValid.ok ? decision : stillValid
        } catch (err) {
          return fail(toConductableError(err))
        }
      }
      if (subject.kind === 'localOwner') return ok(undefined)
      return fail(conductableError('FORBIDDEN', 'Authority adapter is unavailable'))
    }

    const onInvalidated = (listener: () => void): Disposer => {
      if (this.disposed || invalidated) {
        listener()
        return () => {}
      }
      listeners.add(listener)
      let removed = false
      return () => {
        if (removed) return
        removed = true
        listeners.delete(listener)
      }
    }

    const principal: AccessPrincipalV1 = { subject, namespace, check, authorize, onInvalidated }
    const tracked: TrackedPrincipal = { principal, invalidate }
    this.activePrincipals.add(tracked)
    if (subject.kind === 'participant') {
      const set = this.principalsByBinding.get(subject.bindingId) ?? new Set<TrackedPrincipal>()
      set.add(tracked)
      this.principalsByBinding.set(subject.bindingId, set)
    }
    return tracked
  }

  private openClient(principal: AccessPrincipalV1): BoundClientV1 {
    const orgProvider = this.views.get('organization') as Extract<BoundViewProviderV1, { kind: 'organization' }> | undefined
    const msgProvider = this.views.get('messaging') as Extract<BoundViewProviderV1, { kind: 'messaging' }> | undefined
    const sessProvider = this.views.get('session') as Extract<BoundViewProviderV1, { kind: 'session' }> | undefined
    const coordProvider = this.views.get('coordination') as Extract<BoundViewProviderV1, { kind: 'coordination' }> | undefined

    return {
      organization: orgProvider ? orgProvider.open(principal) : makeUnavailableView<OrganizationClientV1>(principal, 'organization'),
      messaging: msgProvider ? msgProvider.open(principal) : makeUnavailableView<MessagingClientV1>(principal, 'messaging'),
      session: sessProvider ? sessProvider.open(principal) : makeUnavailableView<SessionClientV1>(principal, 'session'),
      coordination: coordProvider ? coordProvider.open(principal) : makeUnavailableView<CoordinationClientV1>(principal, 'coordination'),
      check: () => principal.check(),
      onInvalidated: listener => principal.onInvalidated(listener),
    }
  }

  async authenticate(credential: AccessCredentialV1): Promise<ResultV1<BoundClientV1>> {
    if (this.disposed) return fail(conductableError('UNAVAILABLE', 'Access service is disposed'))
    const validated = validateAccessCredential(credential)
    if (!validated.ok) return validated
    const cred = validated.value

    if (cred.kind === 'localOwner') {
      const expected = this.secretStore.getOrCreateSecret()
      if (!timingSafeEqualSecret(cred.secret, expected)) {
        return fail(conductableError('FORBIDDEN', 'Invalid local owner credential'))
      }
      const participantId = this.authority?.ownerParticipant()
      const subject: AccessSubjectV1 =
        participantId !== undefined ? { kind: 'localOwner', participantId } : { kind: 'localOwner' }
      const { principal } = this.createPrincipal(subject, LOCAL_OWNER_NAMESPACE)
      return ok(this.openClient(principal))
    }

    if (!this.authority) {
      return fail(conductableError('UNAVAILABLE', 'Authority adapter is not registered'))
    }
    const verifier = this.ingresses.get(cred.ingressId)
    if (!verifier || !verifier.accepts.includes(cred.kind)) {
      return fail(conductableError('UNAVAILABLE', `Ingress verifier unavailable for '${cred.ingressId}'`))
    }

    let verified
    try {
      verified = await verifier.verify(cred)
    } catch (err) {
      return fail(toConductableError(err))
    }
    if (!verified) return fail(conductableError('FORBIDDEN', 'Credential rejected by ingress verifier'))
    if (cred.kind === 'endpointBinding' && verified.epoch === undefined) {
      return fail(conductableError('FORBIDDEN', 'Endpoint binding verification requires an explicit epoch'))
    }
    if (!this.authority) return fail(conductableError('UNAVAILABLE', 'Authority adapter is not registered'))

    let resolved
    try {
      resolved = await this.authority.resolveBinding(verified)
    } catch (err) {
      return fail(toConductableError(err))
    }
    if (!resolved.ok) return resolved

    const subject: AccessSubjectV1 = {
      kind: 'participant',
      participantId: resolved.value.participantId,
      endpointRef: verified.endpointRef,
      bindingId: resolved.value.bindingId,
      epoch: resolved.value.epoch,
      ingressId: cred.ingressId,
    }
    const { principal } = this.createPrincipal(subject, deriveParticipantNamespace(resolved.value.participantId))
    return ok(this.openClient(principal))
  }

  getAuthority(): AuthorityAdapterV1 | undefined {
    return this.disposed ? undefined : (this.authority ?? undefined)
  }

  onAuthorityChanged(listener: (adapter: AuthorityAdapterV1 | undefined) => void): Disposer {
    if (this.disposed) {
      try {
        listener(undefined)
      } catch {
        // Isolate subscriber errors.
      }
      return () => {}
    }
    this.authorityListeners.add(listener)
    try {
      listener(this.authority ?? undefined)
    } catch {
      // Isolate subscriber errors.
    }
    let removed = false
    return () => {
      if (removed) return
      removed = true
      this.authorityListeners.delete(listener)
    }
  }

  private notifyAuthorityChanged(): void {
    const current = this.disposed ? undefined : (this.authority ?? undefined)
    for (const listener of Array.from(this.authorityListeners)) {
      try {
        listener(current)
      } catch {
        // Isolate subscriber errors so authority registration/unload always completes.
      }
    }
  }

  registerAuthority(adapter: AuthorityAdapterV1): Disposer {
    if (this.authority !== null) {
      throw conductableError('CONFLICT', 'An authority adapter is already registered')
    }
    this.authority = adapter
    this.disposeAuthoritySub = adapter.onBindingInvalidated(bindingId => {
      const set = this.principalsByBinding.get(bindingId)
      if (!set) return
      for (const tracked of Array.from(set)) tracked.invalidate()
    })
    this.notifyAuthorityChanged()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.authority === adapter) {
        this.authority = null
        this.disposeAuthoritySub?.()
        this.disposeAuthoritySub = null
        for (const tracked of Array.from(this.activePrincipals)) {
          if (tracked.principal.subject.kind === 'participant') tracked.invalidate()
        }
        this.notifyAuthorityChanged()
      }
    }
  }

  registerIngress(verifier: IngressVerifierV1): Disposer {
    if (this.ingresses.has(verifier.id)) {
      throw conductableError('CONFLICT', `Ingress verifier '${verifier.id}' is already registered`)
    }
    this.ingresses.set(verifier.id, verifier)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.ingresses.get(verifier.id) === verifier) this.ingresses.delete(verifier.id)
    }
  }

  registerView(provider: BoundViewProviderV1): Disposer {
    if (this.views.has(provider.kind)) {
      throw conductableError('CONFLICT', `Bound view provider for '${provider.kind}' is already registered`)
    }
    this.views.set(provider.kind, provider)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.views.get(provider.kind) === provider) this.views.delete(provider.kind)
    }
  }

  async authorizeSubject(subject: AccessSubjectV1, request: AuthorityRequestV1): Promise<ResultV1<void>> {
    if (this.disposed) return fail(conductableError('UNAVAILABLE', 'Access service is disposed'))
    if (subject.kind === 'localOwner') return ok(undefined)
    if (!this.authority) {
      return fail(conductableError('UNAVAILABLE', 'Authority adapter is not registered'))
    }
    try {
      return await this.authority.authorize(subject, request)
    } catch (err) {
      return fail(toConductableError(err))
    }
  }

  dispose(): void {
    const hadAuthority = this.authority !== null
    this.disposed = true
    this.disposeAuthoritySub?.()
    this.disposeAuthoritySub = null
    this.authority = null
    if (hadAuthority) this.notifyAuthorityChanged()
    this.authorityListeners.clear()
    for (const tracked of Array.from(this.activePrincipals)) tracked.invalidate()
    this.ingresses.clear()
    this.views.clear()
  }
}

/** Creates an `AccessServiceHandle` implementing `AccessServiceV1`. */
export function createAccessService(options?: AccessServiceOptions): AccessServiceHandle {
  const runtime = new AccessRuntime(options)
  function register(kind: 'authority', adapter: AuthorityAdapterV1): Disposer
  function register(kind: 'ingress', verifier: IngressVerifierV1): Disposer
  function register(kind: 'view', provider: BoundViewProviderV1): Disposer
  function register(
    kind: 'authority' | 'ingress' | 'view',
    target: AuthorityAdapterV1 | IngressVerifierV1 | BoundViewProviderV1,
  ): Disposer {
    if (kind === 'authority') return runtime.registerAuthority(target as AuthorityAdapterV1)
    if (kind === 'ingress') return runtime.registerIngress(target as IngressVerifierV1)
    if (kind === 'view') return runtime.registerView(target as BoundViewProviderV1)
    throw conductableError('UNSUPPORTED', 'Unsupported access registration kind')
  }

  return {
    apiVersion: ACCESS_API_VERSION,
    authenticate: credential => runtime.authenticate(credential),
    register,
    getAuthority: () => runtime.getAuthority(),
    onAuthorityChanged: listener => runtime.onAuthorityChanged(listener),
    getOwnerSecret: () => runtime.getOwnerSecret(),
    authorizeSubject: (subject, request) => runtime.authorizeSubject(subject, request),
    dispose: () => runtime.dispose(),
  }
}
