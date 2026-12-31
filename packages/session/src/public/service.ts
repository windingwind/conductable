/**
 * Public `SessionServiceV1` factory wiring registry, reducer, ledger, policy, and repository.
 * Supports caller-scoped views (`asCaller`) and organization authority adapter attachment without
 * placing caller identity fields into untrusted request DTOs (spec pp.16-17, 24-25).
 */
import {
  conductableError,
  nowIsoTimestamp,
  type Disposer,
  type IsoTimestamp,
} from '@conductable/api-v1/common'
import {
  SESSION_API_VERSION,
  type CreateSessionReceiptDataV1,
  type ProviderInstanceId,
  type ProviderRegistrationV1,
  type RuntimeEventV1,
  type SessionCommandsV1,
  type SessionEventFilterV1,
  type SessionEventListenerV1,
  type SessionQueriesV1,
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
  expireRequestsBeforeGeneration,
  reduceRuntimeEvent,
  type SessionProjectionState,
} from '../domain/reducer.js'
import { ProviderRegistry } from '../domain/registry.js'
import { InMemorySessionRepository, type SessionRepository } from '../infra/repository.js'
import { handleCreateCommand, handleSessionCommand, type CommandContext } from './commands.js'
import {
  handleCapabilitiesQuery,
  handleCommandStatusQuery,
  handleGetQuery,
  handleHistoryQuery,
  handleListQuery,
  type QueryContext,
} from './queries.js'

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
  /** Reconciles session projections for `providerId` via `provider.discover()`. */
  reconcileProvider(providerId: ProviderInstanceId): Promise<void>
  /** Disposes active provider subscriptions and listeners without deleting persisted sessions or ledger. */
  dispose(): void
}

interface EventSubscription {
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
    for (const sub of Array.from(subscriptions)) {
      if (matchesFilter(sub.filter, event)) sub.listener(event)
    }
  }

  async function reconcileProvider(providerId: ProviderInstanceId): Promise<void> {
    const entry = registry.get(providerId)
    if (!entry) return
    const page = await entry.implementation.discover()
    // Ensure generation has not changed while discover() was in flight.
    if (registry.get(providerId)?.generation !== entry.generation) return
    persistState(applySnapshotReconcile(state, providerId, page.items, entry.generation))
  }

  function triggerBackgroundReconcile(providerId: ProviderInstanceId): void {
    void reconcileProvider(providerId).catch(() => {
      // Documented fallback: background reconcile failure logs a warning and preserves prior projection.
      logger?.warn(`conductable-session: snapshot reconcile failed for provider '${providerId}'`)
    })
  }

  function onProviderEvent(event: RuntimeEventV1, activeGeneration: number): void {
    const reduced = reduceRuntimeEvent(state, event, activeGeneration)
    if (!reduced.applied) return
    persistState(reduced.state)
    if (event.kind === 'command.settled') {
      ledger.settle(event.requestId, event.outcome, event.error, event.detail)
    }
    broadcast(event)
    if (reduced.needsResync) triggerBackgroundReconcile(event.providerInstanceId)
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
      persistState(applySnapshotReconcile(state, providerId, [obs], entry.generation))
    } catch {
      // Documented fallback: if immediate snapshot fails, rely on subsequent provider events/reconcile.
      logger?.warn(`conductable-session: post-create snapshot failed for session '${ref.id}'`)
    }
  }

  const queryCtx: QueryContext = { getState: () => state, registry, ledger, policy }
  const commandCtx: CommandContext = { getState: () => state, registry, ledger, policy, onSessionCreated }

  function buildFacade(caller: CallerIdentity): SessionServiceV1 {
    return {
      apiVersion: SESSION_API_VERSION,
      async query<K extends keyof SessionQueriesV1>(
        name: K,
        input: SessionQueriesV1[K]['input'],
      ): Promise<SessionQueriesV1[K]['output']> {
        switch (name) {
          case 'list':
            return handleListQuery(queryCtx, caller, input as SessionQueriesV1['list']['input']) as Promise<SessionQueriesV1[K]['output']>
          case 'get':
            return handleGetQuery(queryCtx, caller, input as SessionQueriesV1['get']['input']) as Promise<SessionQueriesV1[K]['output']>
          case 'history':
            return handleHistoryQuery(queryCtx, caller, input as SessionQueriesV1['history']['input']) as Promise<SessionQueriesV1[K]['output']>
          case 'capabilities':
            return handleCapabilitiesQuery(queryCtx, caller, input as SessionQueriesV1['capabilities']['input']) as Promise<SessionQueriesV1[K]['output']>
          case 'commandStatus':
            return handleCommandStatusQuery(queryCtx, caller, input as SessionQueriesV1['commandStatus']['input']) as Promise<SessionQueriesV1[K]['output']>
          default:
            throw conductableError('INVALID', 'Unknown SessionServiceV1 query')
        }
      },
      async command<K extends keyof SessionCommandsV1>(
        name: K,
        input: SessionCommandsV1[K]['input'],
      ): Promise<SessionCommandsV1[K]['output']> {
        if (name === 'create') {
          return handleCreateCommand(commandCtx, caller, input as SessionCommandsV1['create']['input']) as Promise<SessionCommandsV1[K]['output']>
        }
        if (
          name === 'resume' ||
          name === 'send' ||
          name === 'steer' ||
          name === 'interrupt' ||
          name === 'detach' ||
          name === 'resolveRequest'
        ) {
          return handleSessionCommand(commandCtx, caller, name, input as unknown as Record<string, unknown>) as Promise<SessionCommandsV1[K]['output']>
        }
        throw conductableError('INVALID', 'Unknown SessionServiceV1 command')
      },
      register(kind: 'provider', spec: ProviderRegistrationV1): Disposer {
        if (kind !== 'provider') throw conductableError('UNSUPPORTED', 'Unsupported registration kind')
        const dispose = registry.register(spec, onProviderEvent)
        const activeGen = registry.getGeneration(spec.id)
        const expired = expireRequestsBeforeGeneration(state, spec.id, activeGen)
        if (expired.expiredRequests.length > 0) persistState(expired.state)
        triggerBackgroundReconcile(spec.id)
        return dispose
      },
      subscribe(filter: SessionEventFilterV1, listener: SessionEventListenerV1): Disposer {
        const sub: EventSubscription = { filter, listener }
        subscriptions.add(sub)
        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          subscriptions.delete(sub)
        }
      },
    }
  }

  const rootFacade = buildFacade(defaultCaller)
  return {
    ...rootFacade,
    attachAuthorityAdapter: adapter => policy.attachAuthorityAdapter(adapter),
    asCaller: caller => buildFacade(caller),
    reconcileProvider,
    dispose: () => {
      registry.disposeAll()
      subscriptions.clear()
    },
  }
}
