/**
 * Caller-scoped `SessionServiceV1` facade builder extracted from `createSessionService` (CODE_STYLE §3).
 * Enforces owner-only provider registration and binds caller identity to every query, command, and
 * event subscription without putting caller fields into untrusted request DTOs.
 */
import { conductableError, type Disposer } from '@conductable/api-v1/common'
import {
  SESSION_API_VERSION,
  type ProviderRegistrationV1,
  type SessionCommandsV1,
  type SessionEventFilterV1,
  type SessionEventListenerV1,
  type SessionQueriesV1,
  type SessionServiceV1,
} from '@conductable/api-v1/session'
import type { CallerIdentity } from '../domain/policy.js'
import { handleCreateCommand, handleSessionCommand, type CommandContext } from './commands.js'
import {
  handleCapabilitiesQuery,
  handleCommandStatusQuery,
  handleGetQuery,
  handleHistoryQuery,
  handleListQuery,
  type QueryContext,
} from './queries.js'

/** Internal dependencies passed from `createSessionService` to `buildSessionFacade`. */
export interface SessionFacadeDeps {
  /** Query handler context. */
  readonly queryCtx: QueryContext
  /** Command handler context. */
  readonly commandCtx: CommandContext
  /** Registers a validated provider implementation on behalf of the host owner. */
  readonly registerProvider: (spec: ProviderRegistrationV1) => Disposer
  /** Registers an authorized event listener bound to `caller`. */
  readonly addSubscription: (
    caller: CallerIdentity,
    filter: SessionEventFilterV1,
    listener: SessionEventListenerV1,
  ) => Disposer
}

/** Constructs a `SessionServiceV1` view bound to `caller`. */
export function buildSessionFacade(
  caller: CallerIdentity,
  deps: SessionFacadeDeps,
): SessionServiceV1 {
  return {
    apiVersion: SESSION_API_VERSION,

    async query<K extends keyof SessionQueriesV1>(
      name: K,
      input: SessionQueriesV1[K]['input'],
    ): Promise<SessionQueriesV1[K]['output']> {
      switch (name) {
        case 'list':
          return handleListQuery(deps.queryCtx, caller, input as SessionQueriesV1['list']['input']) as Promise<SessionQueriesV1[K]['output']>
        case 'get':
          return handleGetQuery(deps.queryCtx, caller, input as SessionQueriesV1['get']['input']) as Promise<SessionQueriesV1[K]['output']>
        case 'history':
          return handleHistoryQuery(deps.queryCtx, caller, input as SessionQueriesV1['history']['input']) as Promise<SessionQueriesV1[K]['output']>
        case 'capabilities':
          return handleCapabilitiesQuery(deps.queryCtx, caller, input as SessionQueriesV1['capabilities']['input']) as Promise<SessionQueriesV1[K]['output']>
        case 'commandStatus':
          return handleCommandStatusQuery(deps.queryCtx, caller, input as SessionQueriesV1['commandStatus']['input']) as Promise<SessionQueriesV1[K]['output']>
        default:
          throw conductableError('INVALID', 'Unknown SessionServiceV1 query')
      }
    },

    async command<K extends keyof SessionCommandsV1>(
      name: K,
      input: SessionCommandsV1[K]['input'],
    ): Promise<SessionCommandsV1[K]['output']> {
      if (name === 'create') {
        return handleCreateCommand(deps.commandCtx, caller, input as SessionCommandsV1['create']['input']) as Promise<SessionCommandsV1[K]['output']>
      }
      if (
        name === 'resume' ||
        name === 'send' ||
        name === 'steer' ||
        name === 'interrupt' ||
        name === 'detach' ||
        name === 'resolveRequest'
      ) {
        return handleSessionCommand(deps.commandCtx, caller, name, input as unknown as Record<string, unknown>) as Promise<SessionCommandsV1[K]['output']>
      }
      throw conductableError('INVALID', 'Unknown SessionServiceV1 command')
    },

    register(kind: 'provider', spec: ProviderRegistrationV1): Disposer {
      if (!caller.isOwner) {
        throw conductableError('FORBIDDEN', 'Only the host owner may register runtime providers')
      }
      if (kind !== 'provider') {
        throw conductableError('UNSUPPORTED', 'Unsupported registration kind')
      }
      return deps.registerProvider(spec)
    },

    subscribe(filter: SessionEventFilterV1, listener: SessionEventListenerV1): Disposer {
      return deps.addSubscription(caller, filter, listener)
    },
  }
}
