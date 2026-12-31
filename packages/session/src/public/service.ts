/**
 * Public `SessionServiceV1` factory wiring registry, reducer, ledger, policy, and repository.
 * Enforces reload reconciliation gating, paginated discovery, registration-epoch fencing, and
 * delivery-time read authorization for subscribers (spec pp.16-17, 24-25).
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
  type ProviderInstanceId,
  type ProviderRegistrationV1,
  type RuntimeEventV1,
  type SessionEventFilterV1,
  type SessionEventListenerV1,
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
import { buildSessionFacade } from './facade.js'
import type { QueryContext } from './queries.js'

/** Minimal structured logger contract injected from Cordis (`ctx.logger`). */
export interface SessionLogger {
  /** Logs a non-fatal warning (e.g. background reconciliation failure). */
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

function matchesFilter(filter: SessionEventFilterV1, event: RuntimeEventV1): boolean {
  if (filter.providerInstanceId && event.providerInstanceId !== filter.providerInstanceId) return false
  if (filter.sessionId && event.sessionRef?.id !== filter.sessionId) return false
  if (filter.kinds && filter.kinds.length > 0 && !filter.kinds.includes(event.kind)) return false
  return true
}

/** Creates a `SessionServiceHandle` implementing `SessionServiceV1`. */
export function createSessionService(options?: SessionServiceOptions): SessionServiceHandle {
  const repo = options?.repository ?? new InMemorySessionRepository()
  const clock = options?.clock ?? nowIsoTimestamp
  const logger = options?.logger
  const defaultCaller = options?.defaultCaller ?? OWNER_CALLER

  const policy = new SessionPolicyController()
  const ledger = new CommandLedger(repo, clock)
  const registry = new ProviderRegistry(SESSION_API_VERSION, repo)
  const subscriptions = new Set<EventSubscription>()
  const reconciling = new Map<ProviderInstanceId, { epoch: number; promise: Promise<void> }>()
  let state: SessionProjectionState = createProjectionState(repo.listSessions())

  function persistState(next: SessionProjectionState): void {
    const prev = state
    state = next
    for (const [id, obs] of next.sessions) {
      if (prev.sessions.get(id) !== obs) repo.putSession(obs)
    }
    for (const id of prev.sessions.keys()) {
      if (!next.sessions.has(id)) repo.deleteSession(id)
    }
  }

  function broadcast(event: RuntimeEventV1): void {
    const readOp = event.sessionRef ? 'get' : 'list'
    const sessionId = event.sessionRef?.id
    for (const sub of Array.from(subscriptions)) {
      if (!matchesFilter(sub.filter, event)) continue
      if (!policy.evaluate(sub.caller, readOp, sessionId).allowed) continue
      sub.listener(event)
    }
  }

  async function reconcileProvider(providerId: ProviderInstanceId): Promise<void> {
    const entry = registry.get(providerId)
    if (!entry) return
    const allItems: SessionObservation[] = []
    let cursor: Cursor | undefined
    const seenCursors = new Set<string>()
    for (;;) {
      const page = await entry.implementation.discover(cursor ? { cursor } : undefined)
      if (registry.get(providerId)?.epoch !== entry.epoch) return
      allItems.push(...page.items)
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) break
      seenCursors.add(page.nextCursor)
      cursor = page.nextCursor
    }
    persistState(applySnapshotReconcile(state, providerId, allItems, entry.epoch))
  }

  function startReconcile(providerId: ProviderInstanceId, epoch: number): void {
    const promise = reconcileProvider(providerId)
      .catch(() => {
        // Documented fallback: background reconcile failure logs a warning and preserves prior projection.
        logger?.warn(`conductable-session: snapshot reconcile failed for provider '${providerId}'`)
      })
      .finally(() => {
        if (reconciling.get(providerId)?.epoch === epoch) reconciling.delete(providerId)
      })
    reconciling.set(providerId, { epoch, promise })
  }

  async function waitForProviderReady(providerId: ProviderInstanceId): Promise<void> {
    const pending = reconciling.get(providerId)
    if (pending) await pending.promise
  }

  function onProviderEvent(event: RuntimeEventV1, registrationEpoch: number): void {
    const reduced = reduceRuntimeEvent(state, event, registrationEpoch)
    if (!reduced.applied) return
    persistState(reduced.state)
    if (event.kind === 'command.settled') {
      ledger.settle(event.requestId, event.outcome, event.error, event.detail)
    }
    broadcast(event)
    if (reduced.needsResync) startReconcile(event.providerInstanceId, registrationEpoch)
  }

  async function onSessionCreated(
    providerId: ProviderInstanceId,
    ref: CreateSessionReceiptDataV1['sessionRef'],
  ): Promise<void> {
    if (state.sessions.has(ref.id)) return
    const entry = registry.get(providerId)
    if (!entry) return
    try {
      const obs = await entry.implementation.snapshot(ref)
      if (registry.get(providerId)?.epoch !== entry.epoch) return
      persistState(applySnapshotReconcile(state, providerId, [obs], entry.epoch))
    } catch {
      // Documented fallback: if immediate snapshot fails, rely on subsequent provider events/reconcile.
      logger?.warn(`conductable-session: post-create snapshot failed for session '${ref.id}'`)
    }
  }

  function registerProvider(spec: ProviderRegistrationV1): Disposer {
    const dispose = registry.register(spec, onProviderEvent, id => {
      reconciling.delete(id)
    })
    const epoch = registry.getEpoch(spec.id)
    const expired = expireProviderPendingRequests(state, spec.id)
    if (expired.expiredRequests.length > 0) persistState(expired.state)
    startReconcile(spec.id, epoch)
    return dispose
  }

  function addSubscription(
    caller: CallerIdentity,
    filter: SessionEventFilterV1,
    listener: SessionEventListenerV1,
  ): Disposer {
    const sub: EventSubscription = { caller, filter, listener }
    subscriptions.add(sub)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      subscriptions.delete(sub)
    }
  }

  const queryCtx: QueryContext = { getState: () => state, registry, ledger, policy }
  const commandCtx: CommandContext = {
    getState: () => state,
    registry,
    ledger,
    policy,
    clock,
    waitForProviderReady,
    onSessionCreated,
  }
  const facadeDeps = { queryCtx, commandCtx, registerProvider, addSubscription }

  return {
    ...buildSessionFacade(defaultCaller, facadeDeps),
    attachAuthorityAdapter: adapter => policy.attachAuthorityAdapter(adapter),
    asCaller: caller => buildSessionFacade(caller, facadeDeps),
    reconcileProvider,
    dispose: () => {
      registry.disposeAll()
      reconciling.clear()
      subscriptions.clear()
    },
  }
}
