/**
 * Session registry (`SessionRegistryV1`) and runtime managing providers, tool attachment resolver,
 * `restoreOwnership` + paginated `discover()` reconciliation, event projection, and bound views.
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import {
  conductableError,
  nowIsoTimestamp,
  type Cursor,
  type Disposer,
  type IdentityNamespace,
  type IsoTimestamp,
} from '@conductable/api-v1/common'
import {
  SESSION_API_VERSION,
  nativeStateOf,
  type CreateSessionReceiptDataV1,
  type OwnedSessionV1,
  type PendingRequest,
  type ProviderInstanceId,
  type ProviderRegistrationV1,
  type RuntimeEventV1,
  type SessionClientV1,
  type SessionEventFilterV1,
  type SessionEventListenerV1,
  type SessionId,
  type SessionObservation,
  type SessionRegistryV1,
  type ToolAttachmentResolverV1,
} from '@conductable/api-v1/session'
import { CommandLedger } from '../domain/ledger.js'
import {
  applySnapshotReconcile,
  createProjectionState,
  expireProviderPendingRequests,
  reduceRuntimeEvent,
  type SessionProjectionState,
} from '../domain/reducer.js'
import { ProviderRegistry } from '../domain/registry.js'
import { InMemorySessionRepository, type SessionRepository } from '../infra/repository.js'
import type { CommandContext } from './commands.js'
import { buildSessionClient, type SessionClientDeps } from './facade.js'
import type { QueryContext } from './queries.js'

/** Minimal structured logger contract injected from Cordis (`ctx.logger`). */
export interface SessionLogger {
  /** Logs a non-fatal warning (e.g. background reconciliation failure or throwing subscriber). */
  warn(message: string): void
}

/** Configuration options for `createSessionRegistry`. */
export interface SessionRegistryOptions {
  /** Package-private repository; defaults to an in-memory repository until ADR-0005 SQLite is wired. */
  readonly repository?: SessionRepository
  /** Wall-clock timestamp provider; defaults to `nowIsoTimestamp`. */
  readonly clock?: () => IsoTimestamp
  /** Optional structured logger (e.g. `ctx.logger`). */
  readonly logger?: SessionLogger
}

/** Summary of initial provider restoration and discovery reconciliation for Stage 4 (ADR-0012). */
export interface ProviderReconcileSummary {
  readonly total: number
  readonly failedProviders: readonly ProviderInstanceId[]
}

/** Extended handle returned by `createSessionRegistry` for host lifecycle and bound-view opening. */
export interface SessionRegistryHandle extends SessionRegistryV1 {
  /** Opens a `SessionClientV1` bound to `principal` (called only by `AccessServiceV1`). */
  openView(principal: AccessPrincipalV1): SessionClientV1
  /** Reconciles session projections for `providerId` across all `discover()` pages. */
  reconcileProvider(providerId: ProviderInstanceId): Promise<void>
  /** Awaits initial restoration and discovery reconciliation for all currently registered providers. */
  awaitProvidersReconciled(signal?: AbortSignal): Promise<ProviderReconcileSummary>
  /** Disposes active provider subscriptions and listeners without deleting persisted sessions or ledger. */
  dispose(): void
}

interface EventSubscription {
  readonly principal: AccessPrincipalV1
  readonly filter: SessionEventFilterV1
  readonly listener: SessionEventListenerV1
}

interface ReconcileStatus {
  readonly epoch: number
  status: 'pending' | 'ready' | 'failed'
  promise: Promise<void>
  readonly fullTouched: Set<SessionId>
  readonly pendingDeltas: Map<SessionId, Map<string, PendingRequest | 'closed'>>
}

function resolveEventSessionId(event: RuntimeEventV1): SessionId | undefined {
  switch (event.kind) {
    case 'session.observed':
      return event.observation.ref.id
    case 'request.opened':
    case 'request.updated':
      return event.request.sessionRef.id
    case 'session.removed':
    case 'turn.completed':
    case 'request.closed':
      return event.sessionRef.id
    case 'command.settled':
      return event.sessionRef?.id
    case 'provider.connectivity':
    case 'provider.resyncRequired':
      return undefined
  }
}

function matchesFilter(filter: SessionEventFilterV1, event: RuntimeEventV1): boolean {
  if (filter.providerInstanceId && event.providerInstanceId !== filter.providerInstanceId) return false
  if (filter.sessionId && resolveEventSessionId(event) !== filter.sessionId) return false
  if (filter.kinds && filter.kinds.length > 0 && !filter.kinds.includes(event.kind)) return false
  return true
}

class SessionRuntime {
  readonly repo: SessionRepository
  readonly clock: () => IsoTimestamp
  readonly logger?: SessionLogger
  readonly ledger: CommandLedger
  readonly registry: ProviderRegistry
  private toolAttachmentResolver: ToolAttachmentResolverV1 | undefined
  private readonly subscriptions = new Set<EventSubscription>()
  private readonly reconcileStatuses = new Map<ProviderInstanceId, ReconcileStatus>()
  private readonly reconcileChangeWaiters = new Set<() => void>()
  private readonly epochRestored = new Map<ProviderInstanceId, number>()
  private readonly epochRestorePromises = new Map<
    ProviderInstanceId,
    { readonly epoch: number; readonly promise: Promise<void> }
  >()
  private state: SessionProjectionState

  constructor(options?: SessionRegistryOptions) {
    this.repo = options?.repository ?? new InMemorySessionRepository()
    this.clock = options?.clock ?? nowIsoTimestamp
    if (options?.logger) this.logger = options.logger
    this.ledger = new CommandLedger(this.repo, this.clock, (deferredEvent, namespace) => {
      this.broadcast(deferredEvent, namespace)
    })
    this.registry = new ProviderRegistry(SESSION_API_VERSION, this.repo)
    this.state = createProjectionState(this.repo.listSessions())
  }

  getState = (): SessionProjectionState => this.state
  getToolAttachmentResolver = (): ToolAttachmentResolverV1 | undefined => this.toolAttachmentResolver
  warn = (message: string): void => { this.logger?.warn(message) }

  private persistState(next: SessionProjectionState): void {
    const prev = this.state
    this.state = next
    for (const [id, obs] of next.sessions) {
      if (prev.sessions.get(id) !== obs) this.repo.putSession(obs)
    }
    for (const id of prev.sessions.keys()) {
      if (!next.sessions.has(id)) this.repo.deleteSession(id)
    }
  }

  private broadcast(event: RuntimeEventV1, restrictToNamespace?: IdentityNamespace): void {
    const sessionId = resolveEventSessionId(event)
    const action = sessionId !== undefined ? 'session.get' : 'session.list'
    for (const sub of Array.from(this.subscriptions)) {
      if (restrictToNamespace !== undefined && sub.principal.namespace !== restrictToNamespace) continue
      if (!matchesFilter(sub.filter, event)) continue
      if (!sub.principal.check().ok) continue
      void sub.principal
        .authorize({ action, ...(sessionId ? { resourceRef: sessionId } : {}) })
        .then(decision => {
          if (!decision.ok || !this.subscriptions.has(sub) || !sub.principal.check().ok) return
          try {
            sub.listener(event)
          } catch {
            // m1: isolate throwing subscribers so later listeners and provider emit() are never disrupted.
            this.logger?.warn(`conductable-session: event subscriber threw on '${event.kind}'`)
          }
        })
        .catch(() => {
          this.logger?.warn(`conductable-session: authorization failed during event broadcast on '${event.kind}'`)
        })
    }
  }

  private notifyExpiredRequests(expired: readonly PendingRequest[]): void {
    const now = this.clock()
    for (const req of expired) {
      this.broadcast({
        kind: 'request.closed',
        providerInstanceId: req.sessionRef.providerInstanceId,
        generation: req.generation,
        sequence: 0,
        occurredAt: now,
        source: 'inferred',
        confidence: 'authoritative',
        sessionRef: req.sessionRef,
        nativeRequestId: req.nativeRequestId,
        status: 'expired',
        requestGeneration: req.generation,
      })
    }
  }

  private notifyReconcileChanged(): void {
    for (const wake of Array.from(this.reconcileChangeWaiters)) {
      this.reconcileChangeWaiters.delete(wake)
      wake()
    }
  }

  private createScanRecord(providerId: ProviderInstanceId, epoch: number): ReconcileStatus {
    const record: ReconcileStatus = {
      epoch,
      status: 'pending',
      promise: Promise.resolve(),
      fullTouched: new Set(),
      pendingDeltas: new Map(),
    }
    this.reconcileStatuses.set(providerId, record)
    this.notifyReconcileChanged()
    return record
  }

  private collectOwnedSessions(providerId: ProviderInstanceId): OwnedSessionV1[] {
    const owned: OwnedSessionV1[] = []
    for (const obs of this.state.sessions.values()) {
      if (obs.ref.providerInstanceId !== providerId || obs.ownership === 'observed') continue
      owned.push({
        nativeId: obs.ref.nativeId,
        ownership: obs.ownership,
        nativeState: obs.nativeState ?? 'created',
      })
    }
    return owned
  }

  private async ensureEpochRestored(
    providerId: ProviderInstanceId,
    epoch: number,
    implementation: ProviderRegistrationV1['implementation'],
  ): Promise<void> {
    if (this.epochRestored.get(providerId) === epoch) return
    const existing = this.epochRestorePromises.get(providerId)
    if (existing && existing.epoch === epoch) {
      await existing.promise
      return
    }
    const owned = this.collectOwnedSessions(providerId)
    if (owned.length === 0) {
      this.epochRestored.set(providerId, epoch)
      return
    }
    // Publish the shared promise BEFORE invoking provider code (preserving the receiver) so
    // synchronous reentrant resync events emitted by restoreOwnership() join this promise.
    const promise = Promise.resolve().then(async () => {
      if (this.registry.get(providerId)?.epoch !== epoch) return
      if (!implementation.restoreOwnership) return
      await implementation.restoreOwnership(owned)
      if (this.registry.get(providerId)?.epoch === epoch) {
        this.epochRestored.set(providerId, epoch)
      }
    })
    this.epochRestorePromises.set(providerId, { epoch, promise })
    try {
      await promise
    } finally {
      if (this.epochRestorePromises.get(providerId)?.promise === promise) {
        this.epochRestorePromises.delete(providerId)
      }
    }
  }

  reconcileProvider(
    providerId: ProviderInstanceId,
    existingScan?: ReconcileStatus,
    restoreOwned = false,
  ): Promise<void> {
    const entry = this.registry.get(providerId)
    if (!entry) return Promise.resolve()
    const scan = existingScan ?? this.createScanRecord(providerId, entry.epoch)

    const work = (async (): Promise<void> => {
      try {
        // ADR-0012 §1 Stage 4 / M15: restore persisted ownership BEFORE discover() for the
        // current registration epoch, including across provider.resyncRequired / explicit rescans.
        if (
          entry.implementation.restoreOwnership
          && (restoreOwned || this.epochRestored.get(providerId) !== entry.epoch)
        ) {
          await this.ensureEpochRestored(providerId, entry.epoch, entry.implementation)
          if (this.registry.get(providerId)?.epoch !== entry.epoch) return
          if (this.reconcileStatuses.get(providerId) !== scan) return
        }

        const allItems: SessionObservation[] = []
        let cursor: Cursor | undefined
        const seenCursors = new Set<string>()
        for (;;) {
          const page = await entry.implementation.discover(cursor ? { cursor } : undefined)
          if (this.registry.get(providerId)?.epoch !== entry.epoch) return
          if (this.reconcileStatuses.get(providerId) !== scan) return
          allItems.push(...page.items)
          if (!page.nextCursor || seenCursors.has(page.nextCursor)) break
          seenCursors.add(page.nextCursor)
          cursor = page.nextCursor
        }
        if (this.reconcileStatuses.get(providerId) !== scan) return
        this.persistState(
          applySnapshotReconcile(this.state, providerId, allItems, entry.epoch, {
            preserveLiveIds: scan.fullTouched,
            pendingDeltas: scan.pendingDeltas,
            fullScan: true,
          }),
        )
        scan.status = 'ready'
      } catch (err) {
        if (this.reconcileStatuses.get(providerId) === scan) scan.status = 'failed'
        throw err
      } finally {
        this.notifyReconcileChanged()
      }
    })()

    if (!existingScan) {
      // Explicit reconcileProvider() callers also publish the real scan promise so
      // getProviderReadyPromise() and awaitProvidersReconciled() never see a stale placeholder.
      scan.promise = work.catch(() => {})
    }
    return work
  }

  startReconcile(providerId: ProviderInstanceId, epoch: number, restoreOwned = false): void {
    const record = this.createScanRecord(providerId, epoch)
    record.promise = this.reconcileProvider(providerId, record, restoreOwned).catch(() => {
      // Documented fallback: failed reconciliation keeps writes unavailable until a later reconcile succeeds.
      if (this.reconcileStatuses.get(providerId) === record) record.status = 'failed'
      this.logger?.warn(`conductable-session: snapshot reconcile failed for provider '${providerId}'`)
      this.notifyReconcileChanged()
    })
  }

  getProviderReadyPromise = (providerId: ProviderInstanceId): Promise<void> | undefined => {
    const pending = this.reconcileStatuses.get(providerId)
    return pending && pending.status === 'pending' ? pending.promise : undefined
  }

  isProviderReconciled = (providerId: ProviderInstanceId): boolean => {
    const entry = this.registry.get(providerId)
    if (!entry) return false
    const status = this.reconcileStatuses.get(providerId)
    return status !== undefined && status.epoch === entry.epoch && status.status === 'ready'
  }

  async awaitProvidersReconciled(signal?: AbortSignal): Promise<ProviderReconcileSummary> {
    if (signal?.aborted) {
      throw conductableError('UNAVAILABLE', 'Aborted waiting for provider reconciliation')
    }
    // Event-driven wait: wake on any scan creation, settlement, or provider disposal so
    // an obsolete disposed provider whose promise never settles can never block replacements,
    // and explicit reconcileProvider() calls never spin the event loop.
    for (;;) {
      let hasPending = false
      for (const [providerId, rec] of this.reconcileStatuses.entries()) {
        const entry = this.registry.get(providerId)
        if (!entry) continue
        if (rec.epoch === entry.epoch && rec.status === 'pending') {
          hasPending = true
          break
        }
      }
      if (!hasPending) break
      await new Promise<void>((resolve, reject) => {
        const onWake = () => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = () => {
          this.reconcileChangeWaiters.delete(onWake)
          reject(conductableError('UNAVAILABLE', 'Aborted waiting for provider reconciliation'))
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        this.reconcileChangeWaiters.add(onWake)
      })
    }
    const failedProviders: ProviderInstanceId[] = []
    let total = 0
    for (const [providerId, rec] of this.reconcileStatuses.entries()) {
      const entry = this.registry.get(providerId)
      if (!entry || rec.epoch !== entry.epoch) continue
      total += 1
      if (rec.status === 'failed') failedProviders.push(providerId)
    }
    return { total, failedProviders }
  }

  private trackDuringReconcile(activeRec: ReconcileStatus, event: RuntimeEventV1): void {
    if (event.kind === 'session.observed') {
      activeRec.fullTouched.add(event.observation.ref.id)
      return
    }
    if (event.kind === 'session.removed') {
      activeRec.fullTouched.add(event.sessionRef.id)
      return
    }
    if (event.kind === 'request.opened' || event.kind === 'request.updated') {
      const sid = event.request.sessionRef.id
      const map = activeRec.pendingDeltas.get(sid) ?? new Map<string, PendingRequest | 'closed'>()
      map.set(event.request.nativeRequestId, event.request)
      activeRec.pendingDeltas.set(sid, map)
      return
    }
    if (event.kind === 'request.closed') {
      const sid = event.sessionRef.id
      const map = activeRec.pendingDeltas.get(sid) ?? new Map<string, PendingRequest | 'closed'>()
      map.set(event.nativeRequestId, 'closed')
      activeRec.pendingDeltas.set(sid, map)
    }
  }

  onProviderEvent = (event: RuntimeEventV1, registrationEpoch: number): void => {
    const reduced = reduceRuntimeEvent(this.state, event, registrationEpoch)
    if (!reduced.applied) return
    const activeRec = this.reconcileStatuses.get(event.providerInstanceId)
    if (activeRec && activeRec.epoch === registrationEpoch && activeRec.status === 'pending') {
      this.trackDuringReconcile(activeRec, event)
    }
    this.persistState(reduced.state)
    if (event.kind === 'command.settled') {
      const settled = this.ledger.settle(
        event.requestId,
        event.providerInstanceId,
        registrationEpoch,
        event.sessionRef?.id,
        event.outcome,
        event.error,
        event,
      )
      if (settled) {
        this.broadcast({ ...event, requestId: settled.callerRequestId }, settled.namespace)
      }
    } else {
      this.broadcast(event)
    }
    if (reduced.needsResync) this.startReconcile(event.providerInstanceId, registrationEpoch)
  }

  onSessionCreated = async (
    providerId: ProviderInstanceId,
    data: CreateSessionReceiptDataV1,
  ): Promise<void> => {
    const entry = this.registry.get(providerId)
    if (!entry) return
    const nativeState = nativeStateOf(data)
    const existing = this.state.sessions.get(data.sessionRef.id)
    if (existing) {
      if (existing.nativeState !== nativeState) {
        this.persistState(applySnapshotReconcile(this.state, providerId, [{ ...existing, nativeState }], entry.epoch))
      }
      return
    }
    try {
      const obs = await entry.implementation.snapshot(data.sessionRef)
      if (this.registry.get(providerId)?.epoch !== entry.epoch) return
      this.persistState(
        applySnapshotReconcile(this.state, providerId, [{ ...obs, nativeState: obs.nativeState ?? nativeState }], entry.epoch),
      )
    } catch {
      this.logger?.warn(`conductable-session: post-create snapshot failed for session '${data.sessionRef.id}'`)
    }
  }

  registerProvider(spec: ProviderRegistrationV1): Disposer {
    const dispose = this.registry.register(spec, this.onProviderEvent, id => {
      this.reconcileStatuses.delete(id)
      this.epochRestored.delete(id)
      this.epochRestorePromises.delete(id)
      this.ledger.markUnsettledInDoubt(id)
      this.notifyReconcileChanged()
    })
    const epoch = this.registry.getEpoch(spec.id)
    if (epoch > 1) this.ledger.markUnsettledInDoubt(spec.id)
    const expired = expireProviderPendingRequests(this.state, spec.id)
    if (expired.expiredRequests.length > 0) {
      this.persistState(expired.state)
      this.notifyExpiredRequests(expired.expiredRequests)
    }
    this.startReconcile(spec.id, epoch, true)
    return dispose
  }

  registerToolAttachmentResolver(resolver: ToolAttachmentResolverV1): Disposer {
    if (this.toolAttachmentResolver !== undefined) {
      throw conductableError('CONFLICT', 'A ToolAttachmentResolverV1 is already registered')
    }
    this.toolAttachmentResolver = resolver
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      if (this.toolAttachmentResolver === resolver) this.toolAttachmentResolver = undefined
    }
  }

  addSubscription = (
    principal: AccessPrincipalV1,
    filter: SessionEventFilterV1,
    listener: SessionEventListenerV1,
  ): Disposer => {
    const sub: EventSubscription = { principal, filter, listener }
    this.subscriptions.add(sub)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.subscriptions.delete(sub)
    }
  }

  clientDeps(): SessionClientDeps {
    const queryCtx: QueryContext = { getState: this.getState, registry: this.registry, ledger: this.ledger }
    const commandCtx: CommandContext = {
      getState: this.getState,
      registry: this.registry,
      ledger: this.ledger,
      clock: this.clock,
      getToolAttachmentResolver: this.getToolAttachmentResolver,
      getProviderReadyPromise: this.getProviderReadyPromise,
      isProviderReconciled: this.isProviderReconciled,
      onSessionCreated: this.onSessionCreated,
      warn: this.warn,
    }
    return { queryCtx, commandCtx, addSubscription: this.addSubscription }
  }

  dispose(): void {
    this.registry.disposeAll()
    this.reconcileStatuses.clear()
    this.epochRestored.clear()
    this.epochRestorePromises.clear()
    this.notifyReconcileChanged()
    this.subscriptions.clear()
    this.toolAttachmentResolver = undefined
    this.repo.close?.()
  }
}

/** Creates a `SessionRegistryHandle` implementing `SessionRegistryV1` and bound-view opening. */
export function createSessionRegistry(options?: SessionRegistryOptions): SessionRegistryHandle {
  const runtime = new SessionRuntime(options)
  const deps = runtime.clientDeps()
  function register(kind: 'provider', spec: ProviderRegistrationV1): Disposer
  function register(kind: 'toolAttachmentResolver', resolver: ToolAttachmentResolverV1): Disposer
  function register(
    kind: 'provider' | 'toolAttachmentResolver',
    target: ProviderRegistrationV1 | ToolAttachmentResolverV1,
  ): Disposer {
    if (kind === 'provider') return runtime.registerProvider(target as ProviderRegistrationV1)
    if (kind === 'toolAttachmentResolver') return runtime.registerToolAttachmentResolver(target as ToolAttachmentResolverV1)
    throw conductableError('UNSUPPORTED', 'Unsupported session registration kind')
  }

  return {
    apiVersion: SESSION_API_VERSION,
    register,
    openView: principal => buildSessionClient(principal, deps),
    reconcileProvider: providerId => runtime.reconcileProvider(providerId),
    awaitProvidersReconciled: signal => runtime.awaitProvidersReconciled(signal),
    dispose: () => runtime.dispose(),
  }
}
