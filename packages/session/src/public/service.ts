/**
 * Public `SessionServiceV1` factory wiring registry, reducer, ledger, policy, and repository.
 * Enforces reload reconciliation gating (M4), subscriber exception isolation (m1), payload-ref
 * delivery authorization, and concise factory structure via `SessionRuntime` (m11).
 */
import {
  nowIsoTimestamp,
  type Cursor,
  type Disposer,
  type IsoTimestamp,
} from '@conductable/api-v1/common'
import {
  SESSION_API_VERSION,
  type CreateSessionReceiptDataV1,
  type PendingRequest,
  type ProviderInstanceId,
  type ProviderRegistrationV1,
  type RuntimeEventV1,
  type SessionEventFilterV1,
  type SessionEventListenerV1,
  type SessionId,
  type SessionObservation,
  type SessionServiceV1,
} from '@conductable/api-v1/session'
import { CommandLedger } from '../domain/ledger.js'
import {
  OWNER_CALLER,
  SessionPolicyController,
  type AuthorityAdapter,
  type CallerIdentity,
} from '../domain/policy.js'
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
import { buildSessionFacade, type SessionFacadeDeps } from './facade.js'
import type { QueryContext } from './queries.js'

/** Minimal structured logger contract injected from Cordis (`ctx.logger`). */
export interface SessionLogger {
  /** Logs a non-fatal warning (e.g. background reconciliation failure or throwing subscriber). */
  warn(message: string): void
}

/** Configuration options for `createSessionService`. */
export interface SessionServiceOptions {
  /** Package-private repository; defaults to an in-memory repository until ADR-0005 SQLite is wired. */
  readonly repository?: SessionRepository
  /** Wall-clock timestamp provider; defaults to `nowIsoTimestamp`. */
  readonly clock?: () => IsoTimestamp
  /** Optional structured logger (e.g. `ctx.logger`). */
  readonly logger?: SessionLogger
  /** Default caller identity for unscoped calls; defaults to `OWNER_CALLER`. */
  readonly defaultCaller?: CallerIdentity
}

/** Extended handle returned by `createSessionService` for host lifecycle and authority wiring. */
export interface SessionServiceHandle extends SessionServiceV1 {
  /** Attaches an organization authority adapter; disposing it fails closed for non-owner callers. */
  attachAuthorityAdapter(adapter: AuthorityAdapter): Disposer
  /** Returns a `SessionServiceV1` view bound to an authenticated host caller identity. */
  asCaller(caller: CallerIdentity): SessionServiceV1
  /** Reconciles session projections for `providerId` across all `discover()` pages. */
  reconcileProvider(providerId: ProviderInstanceId): Promise<void>
  /** Disposes active provider subscriptions and listeners without deleting persisted sessions or ledger. */
  dispose(): void
}

interface EventSubscription {
  readonly caller: CallerIdentity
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
  readonly policy = new SessionPolicyController()
  readonly ledger: CommandLedger
  readonly registry: ProviderRegistry
  private readonly subscriptions = new Set<EventSubscription>()
  private readonly reconcileStatuses = new Map<ProviderInstanceId, ReconcileStatus>()
  private state: SessionProjectionState

  constructor(options?: SessionServiceOptions) {
    this.repo = options?.repository ?? new InMemorySessionRepository()
    this.clock = options?.clock ?? nowIsoTimestamp
    if (options?.logger) this.logger = options.logger
    this.ledger = new CommandLedger(this.repo, this.clock)
    this.registry = new ProviderRegistry(SESSION_API_VERSION, this.repo)
    this.state = createProjectionState(this.repo.listSessions())
  }

  getState = (): SessionProjectionState => this.state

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

  private broadcast(event: RuntimeEventV1, restrictToCaller?: string): void {
    const sessionId = resolveEventSessionId(event)
    const readOp = sessionId !== undefined ? 'get' : 'list'
    for (const sub of Array.from(this.subscriptions)) {
      if (restrictToCaller !== undefined && sub.caller.callerId !== restrictToCaller) continue
      if (!matchesFilter(sub.filter, event)) continue
      if (!this.policy.evaluate(sub.caller, readOp, sessionId).allowed) continue
      try {
        sub.listener(event)
      } catch {
        // m1: isolate throwing subscribers so later listeners and provider emit() are never disrupted.
        this.logger?.warn(`conductable-session: event subscriber threw on '${event.kind}'`)
      }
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

  private createScanRecord(providerId: ProviderInstanceId, epoch: number): ReconcileStatus {
    const record: ReconcileStatus = {
      epoch,
      status: 'pending',
      promise: Promise.resolve(),
      fullTouched: new Set(),
      pendingDeltas: new Map(),
    }
    this.reconcileStatuses.set(providerId, record)
    return record
  }

  async reconcileProvider(providerId: ProviderInstanceId, existingScan?: ReconcileStatus): Promise<void> {
    const entry = this.registry.get(providerId)
    if (!entry) return
    const scan = existingScan ?? this.createScanRecord(providerId, entry.epoch)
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
      }),
    )
    scan.status = 'ready'
  }

  startReconcile(providerId: ProviderInstanceId, epoch: number): void {
    const record = this.createScanRecord(providerId, epoch)
    record.promise = this.reconcileProvider(providerId, record).catch(() => {
      // Documented fallback: failed reconciliation keeps writes unavailable until a later reconcile succeeds.
      if (this.reconcileStatuses.get(providerId) === record) record.status = 'failed'
      this.logger?.warn(`conductable-session: snapshot reconcile failed for provider '${providerId}'`)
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
        event.detail,
      )
      if (settled) {
        this.broadcast({ ...event, requestId: settled.callerRequestId }, settled.caller)
      }
    } else {
      this.broadcast(event)
    }
    if (reduced.needsResync) this.startReconcile(event.providerInstanceId, registrationEpoch)
  }

  onSessionCreated = async (
    providerId: ProviderInstanceId,
    ref: CreateSessionReceiptDataV1['sessionRef'],
  ): Promise<void> => {
    if (this.state.sessions.has(ref.id)) return
    const entry = this.registry.get(providerId)
    if (!entry) return
    try {
      const obs = await entry.implementation.snapshot(ref)
      if (this.registry.get(providerId)?.epoch !== entry.epoch) return
      this.persistState(applySnapshotReconcile(this.state, providerId, [obs], entry.epoch))
    } catch {
      // Documented fallback: if immediate snapshot fails, rely on subsequent provider events/reconcile.
      this.logger?.warn(`conductable-session: post-create snapshot failed for session '${ref.id}'`)
    }
  }

  registerProvider = (spec: ProviderRegistrationV1): Disposer => {
    const dispose = this.registry.register(spec, this.onProviderEvent, id => {
      this.reconcileStatuses.delete(id)
      this.ledger.markAcceptedInDoubt(id)
    })
    const epoch = this.registry.getEpoch(spec.id)
    if (epoch > 1) this.ledger.markAcceptedInDoubt(spec.id)
    const expired = expireProviderPendingRequests(this.state, spec.id)
    if (expired.expiredRequests.length > 0) {
      this.persistState(expired.state)
      this.notifyExpiredRequests(expired.expiredRequests)
    }
    this.startReconcile(spec.id, epoch)
    return dispose
  }

  addSubscription = (
    caller: CallerIdentity,
    filter: SessionEventFilterV1,
    listener: SessionEventListenerV1,
  ): Disposer => {
    const sub: EventSubscription = { caller, filter, listener }
    this.subscriptions.add(sub)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.subscriptions.delete(sub)
    }
  }

  facadeDeps(): SessionFacadeDeps {
    const queryCtx: QueryContext = { getState: this.getState, registry: this.registry, ledger: this.ledger, policy: this.policy }
    const commandCtx: CommandContext = {
      getState: this.getState,
      registry: this.registry,
      ledger: this.ledger,
      policy: this.policy,
      clock: this.clock,
      getProviderReadyPromise: this.getProviderReadyPromise,
      isProviderReconciled: this.isProviderReconciled,
      onSessionCreated: this.onSessionCreated,
    }
    return { queryCtx, commandCtx, registerProvider: this.registerProvider, addSubscription: this.addSubscription }
  }

  dispose(): void {
    this.registry.disposeAll()
    this.reconcileStatuses.clear()
    this.subscriptions.clear()
  }
}

/** Creates a `SessionServiceHandle` implementing `SessionServiceV1`. */
export function createSessionService(options?: SessionServiceOptions): SessionServiceHandle {
  const runtime = new SessionRuntime(options)
  const deps = runtime.facadeDeps()
  return {
    ...buildSessionFacade(options?.defaultCaller ?? OWNER_CALLER, deps),
    attachAuthorityAdapter: adapter => runtime.policy.attachAuthorityAdapter(adapter),
    asCaller: caller => buildSessionFacade(caller, deps),
    reconcileProvider: providerId => runtime.reconcileProvider(providerId),
    dispose: () => runtime.dispose(),
  }
}
