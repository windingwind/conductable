/**
 * Bound `SessionClientV1` view factory opened by `AccessServiceV1` for one `AccessPrincipalV1`
 * (ADR-0007 §2). Automatically terminates all subscriptions when the principal is invalidated.
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import { conductableError, fail, type Disposer, type ResultV1 } from '@conductable/api-v1/common'
import type {
  SessionClientCommandsV1,
  SessionClientQueriesV1,
  SessionClientV1,
  SessionCommandReceiptV1,
  SessionEventFilterV1,
  SessionEventListenerV1,
} from '@conductable/api-v1/session'
import { handleCreateCommand, handleSessionCommand, type CommandContext } from './commands.js'
import {
  handleCapabilitiesQuery,
  handleCommandStatusQuery,
  handleGetQuery,
  handleHistoryQuery,
  handleListQuery,
  type QueryContext,
} from './queries.js'

/** Internal dependencies passed from `SessionRuntime` to `buildSessionClient`. */
export interface SessionClientDeps {
  /** Query handler context. */
  readonly queryCtx: QueryContext
  /** Command handler context. */
  readonly commandCtx: CommandContext
  /** Registers an authorized event listener bound to `principal`. */
  readonly addSubscription: (
    principal: AccessPrincipalV1,
    filter: SessionEventFilterV1,
    listener: SessionEventListenerV1,
  ) => Disposer
}

/** Constructs a `SessionClientV1` bound to `principal`. */
export function buildSessionClient(
  principal: AccessPrincipalV1,
  deps: SessionClientDeps,
): SessionClientV1 {
  const activeSubs = new Set<Disposer>()
  principal.onInvalidated(() => {
    for (const dispose of Array.from(activeSubs)) dispose()
    activeSubs.clear()
  })

  return {
    async query<K extends keyof SessionClientQueriesV1>(
      name: K,
      input: SessionClientQueriesV1[K]['input'],
    ): Promise<ResultV1<SessionClientQueriesV1[K]['output']>> {
      switch (name) {
        case 'list':
          return handleListQuery(deps.queryCtx, principal, input as SessionClientQueriesV1['list']['input']) as Promise<ResultV1<SessionClientQueriesV1[K]['output']>>
        case 'get':
          return handleGetQuery(deps.queryCtx, principal, input as SessionClientQueriesV1['get']['input']) as Promise<ResultV1<SessionClientQueriesV1[K]['output']>>
        case 'history':
          return handleHistoryQuery(deps.queryCtx, principal, input as SessionClientQueriesV1['history']['input']) as Promise<ResultV1<SessionClientQueriesV1[K]['output']>>
        case 'capabilities':
          return handleCapabilitiesQuery(deps.queryCtx, principal, input as SessionClientQueriesV1['capabilities']['input']) as Promise<ResultV1<SessionClientQueriesV1[K]['output']>>
        case 'commandStatus':
          return handleCommandStatusQuery(deps.queryCtx, principal, input as SessionClientQueriesV1['commandStatus']['input']) as Promise<ResultV1<SessionClientQueriesV1[K]['output']>>
        default:
          return fail(conductableError('INVALID', 'Unknown SessionClientV1 query'))
      }
    },

    async command<K extends keyof SessionClientCommandsV1>(
      name: K,
      input: SessionClientCommandsV1[K]['input'],
    ): Promise<ResultV1<SessionCommandReceiptV1>> {
      if (name === 'create') {
        return handleCreateCommand(deps.commandCtx, principal, input as SessionClientCommandsV1['create']['input'])
      }
      if (
        name === 'resume' ||
        name === 'send' ||
        name === 'steer' ||
        name === 'interrupt' ||
        name === 'detach' ||
        name === 'resolveRequest'
      ) {
        return handleSessionCommand(deps.commandCtx, principal, name, input as unknown as Record<string, unknown>)
      }
      return fail(conductableError('INVALID', 'Unknown SessionClientV1 command'))
    },

    subscribe(filter: SessionEventFilterV1, listener: SessionEventListenerV1): Disposer {
      if (!principal.check().ok) return () => {}
      const innerDispose = deps.addSubscription(principal, filter, listener)
      let disposed = false
      const wrapped: Disposer = () => {
        if (disposed) return
        disposed = true
        activeSubs.delete(wrapped)
        innerDispose()
      }
      activeSubs.add(wrapped)
      return wrapped
    },
  }
}
