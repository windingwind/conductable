/**
 * Read-only query handlers for `SessionServiceV1.query` (spec pp.14, 16-17).
 * Queries never wake cold agents and return normalized JSON-serializable DTOs.
 */
import {
  asCursor,
  conductableError,
  isNonEmptyString,
  validatePageQuery,
  validateStrictObject,
  type Page,
} from '@conductable/api-v1/common'
import type {
  CapabilitySet,
  CommandStatusV1,
  HistoryEntryV1,
  ListSessionsQueryV1,
  ProviderInstanceId,
  SessionId,
  SessionObservation,
  SessionQueriesV1,
} from '@conductable/api-v1/session'
import type { CommandLedger } from '../domain/ledger.js'
import type { CallerIdentity, SessionPolicyController } from '../domain/policy.js'
import type { SessionProjectionState } from '../domain/reducer.js'
import type { ProviderRegistry } from '../domain/registry.js'

/** Internal read context passed to query handlers. */
export interface QueryContext {
  /** Returns the current immutable session projection state. */
  readonly getState: () => SessionProjectionState
  /** Active provider registry. */
  readonly registry: ProviderRegistry
  /** Durable command ledger. */
  readonly ledger: CommandLedger
  /** Authorization policy controller. */
  readonly policy: SessionPolicyController
}

function assertAuthorized(
  ctx: QueryContext,
  caller: CallerIdentity,
  op: 'list' | 'get' | 'history' | 'capabilities' | 'commandStatus',
  sessionId?: SessionId,
): void {
  const decision = ctx.policy.evaluate(caller, op, sessionId)
  if (!decision.allowed) throw decision.error
}

function decodeOffsetCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  const parsed = Number.parseInt(cursor, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== cursor) {
    throw conductableError('INVALID', 'Invalid pagination cursor')
  }
  return parsed
}

function filterSessions(items: SessionObservation[], query: ListSessionsQueryV1): SessionObservation[] {
  let out = items
  if (query.providerInstanceId) out = out.filter(s => s.ref.providerInstanceId === query.providerInstanceId)
  if (query.lifecycle && query.lifecycle.length > 0) {
    const set = new Set(query.lifecycle)
    out = out.filter(s => set.has(s.lifecycle))
  }
  if (query.ownership && query.ownership.length > 0) {
    const set = new Set(query.ownership)
    out = out.filter(s => set.has(s.ownership))
  }
  if (query.workspaceRoot) out = out.filter(s => s.workspace?.rootPath === query.workspaceRoot)
  return out
}

/** Handles `SessionServiceV1.query('list', input)`. */
export async function handleListQuery(
  ctx: QueryContext,
  caller: CallerIdentity,
  input: SessionQueriesV1['list']['input'],
): Promise<Page<SessionObservation>> {
  assertAuthorized(ctx, caller, 'list')
  const obj = validateStrictObject(
    input ?? {},
    ['limit', 'cursor', 'providerInstanceId', 'lifecycle', 'ownership', 'workspaceRoot'],
    'ListSessionsQueryV1',
  )
  if (!obj.ok) throw obj.error

  const pageCheck = validatePageQuery(
    {
      ...(obj.value['limit'] !== undefined ? { limit: obj.value['limit'] } : {}),
      ...(obj.value['cursor'] !== undefined ? { cursor: obj.value['cursor'] } : {}),
    },
    'ListSessionsQueryV1',
  )
  if (!pageCheck.ok) throw pageCheck.error

  const filtered = filterSessions(Array.from(ctx.getState().sessions.values()), input)
  const offset = decodeOffsetCursor(pageCheck.value.cursor)
  const limit = pageCheck.value.limit
  const slice = limit !== undefined ? filtered.slice(offset, offset + limit) : filtered.slice(offset)
  const nextOffset = offset + slice.length
  return nextOffset < filtered.length
    ? { items: slice, nextCursor: asCursor(String(nextOffset)), total: filtered.length }
    : { items: slice, total: filtered.length }
}

/** Handles `SessionServiceV1.query('get', input)`. */
export async function handleGetQuery(
  ctx: QueryContext,
  caller: CallerIdentity,
  input: SessionQueriesV1['get']['input'],
): Promise<SessionObservation> {
  const obj = validateStrictObject(input, ['sessionId'], 'GetSessionQueryV1')
  if (!obj.ok) throw obj.error
  if (!isNonEmptyString(obj.value['sessionId'])) {
    throw conductableError('INVALID', 'GetSessionQueryV1.sessionId must be a non-empty string')
  }
  const sessionId = obj.value['sessionId'] as SessionId
  assertAuthorized(ctx, caller, 'get', sessionId)
  const obs = ctx.getState().sessions.get(sessionId)
  if (!obs) throw conductableError('NOT_FOUND', `Session not found: ${sessionId}`)
  return obs
}

/** Handles `SessionServiceV1.query('history', input)`. */
export async function handleHistoryQuery(
  ctx: QueryContext,
  caller: CallerIdentity,
  input: SessionQueriesV1['history']['input'],
): Promise<Page<HistoryEntryV1>> {
  const obj = validateStrictObject(input, ['sessionId', 'limit', 'cursor'], 'HistoryQueryV1')
  if (!obj.ok) throw obj.error
  if (!isNonEmptyString(obj.value['sessionId'])) {
    throw conductableError('INVALID', 'HistoryQueryV1.sessionId must be a non-empty string')
  }
  const sessionId = obj.value['sessionId'] as SessionId
  assertAuthorized(ctx, caller, 'history', sessionId)
  const obs = ctx.getState().sessions.get(sessionId)
  if (!obs) throw conductableError('NOT_FOUND', `Session not found: ${sessionId}`)
  const provider = ctx.registry.get(obs.ref.providerInstanceId)
  if (!provider) throw conductableError('UNAVAILABLE', `Provider unavailable: ${obs.ref.providerInstanceId}`)
  if (!provider.implementation.history) {
    throw conductableError('UNSUPPORTED', `Provider '${obs.ref.providerInstanceId}' does not support session.history`)
  }
  const pageQuery = validatePageQuery(
    {
      ...(obj.value['limit'] !== undefined ? { limit: obj.value['limit'] } : {}),
      ...(obj.value['cursor'] !== undefined ? { cursor: obj.value['cursor'] } : {}),
    },
    'HistoryQueryV1',
  )
  if (!pageQuery.ok) throw pageQuery.error
  return provider.implementation.history(obs.ref, pageQuery.value)
}

/** Handles `SessionServiceV1.query('capabilities', input)`. */
export async function handleCapabilitiesQuery(
  ctx: QueryContext,
  caller: CallerIdentity,
  input: SessionQueriesV1['capabilities']['input'],
): Promise<CapabilitySet> {
  const obj = validateStrictObject(input ?? {}, ['sessionId', 'providerInstanceId'], 'CapabilitiesQueryV1')
  if (!obj.ok) throw obj.error
  const sessionId = obj.value['sessionId']
  const providerId = obj.value['providerInstanceId']
  if (sessionId !== undefined) {
    if (!isNonEmptyString(sessionId)) throw conductableError('INVALID', 'CapabilitiesQueryV1.sessionId must be non-empty')
    assertAuthorized(ctx, caller, 'capabilities', sessionId as SessionId)
    const obs = ctx.getState().sessions.get(sessionId as SessionId)
    if (!obs) throw conductableError('NOT_FOUND', `Session not found: ${sessionId}`)
    const provider = ctx.registry.get(obs.ref.providerInstanceId)
    if (!provider) throw conductableError('UNAVAILABLE', `Provider unavailable: ${obs.ref.providerInstanceId}`)
    return provider.implementation.capabilities(obs.ref)
  }
  if (!isNonEmptyString(providerId)) {
    throw conductableError('INVALID', 'CapabilitiesQueryV1 requires sessionId or providerInstanceId')
  }
  assertAuthorized(ctx, caller, 'capabilities')
  const provider = ctx.registry.get(providerId as ProviderInstanceId)
  if (!provider) throw conductableError('UNAVAILABLE', `Provider unavailable: ${providerId}`)
  return provider.implementation.capabilities()
}

/** Handles `SessionServiceV1.query('commandStatus', input)` scoped to the caller's identity namespace. */
export async function handleCommandStatusQuery(
  ctx: QueryContext,
  caller: CallerIdentity,
  input: SessionQueriesV1['commandStatus']['input'],
): Promise<CommandStatusV1> {
  const obj = validateStrictObject(input, ['requestId'], 'CommandStatusQueryV1')
  if (!obj.ok) throw obj.error
  if (!isNonEmptyString(obj.value['requestId'])) {
    throw conductableError('INVALID', 'CommandStatusQueryV1.requestId must be a non-empty string')
  }
  assertAuthorized(ctx, caller, 'commandStatus')
  const record = ctx.ledger.getRecord(obj.value['requestId'] as CommandStatusV1['requestId'])
  if (!record || record.caller !== caller.callerId) {
    throw conductableError('NOT_FOUND', 'Command not found')
  }
  return record.status
}
