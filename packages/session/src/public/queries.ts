/**
 * Read-only query handlers for `SessionClientV1.query` (ADR-0007 §2, §5; spec pp.14, 16-17).
 * Every call checks `principal.check()` and `principal.authorize(...)`, returns `ResultV1`,
 * never wakes cold agents, and maps SPI errors through `toConductableError`.
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import {
  asCursor,
  conductableError,
  fail,
  isNonEmptyString,
  ok,
  toConductableError,
  validatePageQuery,
  validateStrictObject,
  type PageV1,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  SESSION_LIFECYCLES,
  SESSION_OWNERSHIPS,
  type CapabilitySet,
  type HistoryEntryV1,
  type ProviderInstanceId,
  type SessionClientQueriesV1,
  type SessionCommandRecordV1,
  type SessionId,
  type SessionLifecycle,
  type SessionListQueryV1,
  type SessionObservation,
  type SessionOwnership,
} from '@conductable/api-v1/session'
import type { CommandLedger } from '../domain/ledger.js'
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
}

function decodeOffsetCursor(cursor: string | undefined): ResultV1<number> {
  if (cursor === undefined) return ok(0)
  const parsed = Number.parseInt(cursor, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== cursor) {
    return fail(conductableError('INVALID', 'Invalid pagination cursor'))
  }
  return ok(parsed)
}

const VALID_LIFECYCLES: ReadonlySet<string> = new Set(SESSION_LIFECYCLES)
const VALID_OWNERSHIPS: ReadonlySet<string> = new Set(SESSION_OWNERSHIPS)

function validateEnumArray<T extends string>(
  raw: unknown,
  allowed: ReadonlySet<string>,
  fieldName: string,
): ResultV1<readonly T[] | undefined> {
  if (raw === undefined) return ok(undefined)
  if (!Array.isArray(raw)) {
    return fail(conductableError('INVALID', `SessionListQueryV1.${fieldName} must be an array`))
  }
  const out: T[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !allowed.has(item)) {
      return fail(conductableError('INVALID', `SessionListQueryV1.${fieldName} contains an invalid value`))
    }
    out.push(item as T)
  }
  return ok(out)
}

function validateListFilters(obj: Readonly<Record<string, unknown>>): ResultV1<SessionListQueryV1> {
  const providerInstanceId = obj['providerInstanceId']
  if (providerInstanceId !== undefined && !isNonEmptyString(providerInstanceId)) {
    return fail(conductableError('INVALID', 'SessionListQueryV1.providerInstanceId must be a non-empty string'))
  }
  const workspaceRoot = obj['workspaceRoot']
  if (workspaceRoot !== undefined && !isNonEmptyString(workspaceRoot)) {
    return fail(conductableError('INVALID', 'SessionListQueryV1.workspaceRoot must be a non-empty string'))
  }
  const lifecycle = validateEnumArray<SessionLifecycle>(obj['lifecycle'], VALID_LIFECYCLES, 'lifecycle')
  if (!lifecycle.ok) return lifecycle
  const ownership = validateEnumArray<SessionOwnership>(obj['ownership'], VALID_OWNERSHIPS, 'ownership')
  if (!ownership.ok) return ownership
  return ok({
    ...(providerInstanceId !== undefined ? { providerInstanceId: providerInstanceId as ProviderInstanceId } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(lifecycle.value !== undefined ? { lifecycle: lifecycle.value } : {}),
    ...(ownership.value !== undefined ? { ownership: ownership.value } : {}),
  })
}

function filterSessions(items: SessionObservation[], query: SessionListQueryV1): SessionObservation[] {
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

/** Handles `SessionClientV1.query('list', input)`. */
export async function handleListQuery(
  ctx: QueryContext,
  principal: AccessPrincipalV1,
  input: SessionClientQueriesV1['list']['input'],
): Promise<ResultV1<PageV1<SessionObservation>>> {
  const valid = principal.check()
  if (!valid.ok) return valid
  const auth = await principal.authorize({ action: 'session.list' })
  if (!auth.ok) return auth

  const obj = validateStrictObject(
    input ?? {},
    ['limit', 'cursor', 'providerInstanceId', 'lifecycle', 'ownership', 'workspaceRoot'],
    'SessionListQueryV1',
  )
  if (!obj.ok) return obj

  const pageCheck = validatePageQuery(
    {
      ...(obj.value['limit'] !== undefined ? { limit: obj.value['limit'] } : {}),
      ...(obj.value['cursor'] !== undefined ? { cursor: obj.value['cursor'] } : {}),
    },
    'SessionListQueryV1',
  )
  if (!pageCheck.ok) return pageCheck

  const filters = validateListFilters(obj.value)
  if (!filters.ok) return filters

  const offsetRes = decodeOffsetCursor(pageCheck.value.cursor)
  if (!offsetRes.ok) return offsetRes

  const candidates = filterSessions(Array.from(ctx.getState().sessions.values()), filters.value)
  const readable: SessionObservation[] = []
  for (const obs of candidates) {
    const canRead = await principal.authorize({ action: 'session.get', resourceRef: obs.ref.id })
    if (canRead.ok) readable.push(obs)
  }

  const offset = offsetRes.value
  const limit = pageCheck.value.limit
  const slice = limit !== undefined ? readable.slice(offset, offset + limit) : readable.slice(offset)
  const nextOffset = offset + slice.length
  return ok(
    nextOffset < readable.length
      ? { items: slice, nextCursor: asCursor(String(nextOffset)), total: readable.length }
      : { items: slice, total: readable.length },
  )
}

/** Handles `SessionClientV1.query('get', input)`. Returns `NOT_FOUND` when missing or unreadable. */
export async function handleGetQuery(
  ctx: QueryContext,
  principal: AccessPrincipalV1,
  input: SessionClientQueriesV1['get']['input'],
): Promise<ResultV1<SessionObservation>> {
  const valid = principal.check()
  if (!valid.ok) return valid
  const obj = validateStrictObject(input, ['sessionId'], 'GetSessionQueryV1')
  if (!obj.ok) return obj
  if (!isNonEmptyString(obj.value['sessionId'])) {
    return fail(conductableError('INVALID', 'GetSessionQueryV1.sessionId must be a non-empty string'))
  }
  const sessionId = obj.value['sessionId'] as SessionId
  const auth = await principal.authorize({ action: 'session.get', resourceRef: sessionId })
  if (!auth.ok) {
    const stillValid = principal.check()
    return stillValid.ok ? fail(conductableError('NOT_FOUND', `Session not found: ${sessionId}`)) : stillValid
  }
  const obs = ctx.getState().sessions.get(sessionId)
  if (!obs) return fail(conductableError('NOT_FOUND', `Session not found: ${sessionId}`))
  return ok(obs)
}

/** Handles `SessionClientV1.query('history', input)`. */
export async function handleHistoryQuery(
  ctx: QueryContext,
  principal: AccessPrincipalV1,
  input: SessionClientQueriesV1['history']['input'],
): Promise<ResultV1<PageV1<HistoryEntryV1>>> {
  const valid = principal.check()
  if (!valid.ok) return valid
  const obj = validateStrictObject(input, ['sessionId', 'limit', 'cursor'], 'HistoryQueryV1')
  if (!obj.ok) return obj
  if (!isNonEmptyString(obj.value['sessionId'])) {
    return fail(conductableError('INVALID', 'HistoryQueryV1.sessionId must be a non-empty string'))
  }
  const sessionId = obj.value['sessionId'] as SessionId
  const auth = await principal.authorize({ action: 'session.history', resourceRef: sessionId })
  if (!auth.ok) return auth

  const obs = ctx.getState().sessions.get(sessionId)
  if (!obs) return fail(conductableError('NOT_FOUND', `Session not found: ${sessionId}`))
  const provider = ctx.registry.get(obs.ref.providerInstanceId)
  if (!provider) return fail(conductableError('UNAVAILABLE', `Provider unavailable: ${obs.ref.providerInstanceId}`))
  if (!provider.implementation.history) {
    return fail(conductableError('UNSUPPORTED', `Provider '${obs.ref.providerInstanceId}' does not support session.history`))
  }
  const pageQuery = validatePageQuery(
    {
      ...(obj.value['limit'] !== undefined ? { limit: obj.value['limit'] } : {}),
      ...(obj.value['cursor'] !== undefined ? { cursor: obj.value['cursor'] } : {}),
    },
    'HistoryQueryV1',
  )
  if (!pageQuery.ok) return pageQuery

  try {
    return ok(await provider.implementation.history(obs.ref, pageQuery.value))
  } catch (err) {
    return fail(toConductableError(err))
  }
}

/** Handles `SessionClientV1.query('capabilities', input)`. */
export async function handleCapabilitiesQuery(
  ctx: QueryContext,
  principal: AccessPrincipalV1,
  input: SessionClientQueriesV1['capabilities']['input'],
): Promise<ResultV1<CapabilitySet>> {
  const valid = principal.check()
  if (!valid.ok) return valid
  const obj = validateStrictObject(input ?? {}, ['sessionId', 'providerInstanceId'], 'CapabilitiesQueryV1')
  if (!obj.ok) return obj

  const sessionId = obj.value['sessionId']
  const providerId = obj.value['providerInstanceId']
  if (sessionId !== undefined) {
    if (!isNonEmptyString(sessionId)) return fail(conductableError('INVALID', 'CapabilitiesQueryV1.sessionId must be non-empty'))
    const auth = await principal.authorize({ action: 'session.capabilities', resourceRef: sessionId })
    if (!auth.ok) return auth
    const obs = ctx.getState().sessions.get(sessionId as SessionId)
    if (!obs) return fail(conductableError('NOT_FOUND', `Session not found: ${sessionId}`))
    const provider = ctx.registry.get(obs.ref.providerInstanceId)
    if (!provider) return fail(conductableError('UNAVAILABLE', `Provider unavailable: ${obs.ref.providerInstanceId}`))
    try {
      return ok(await provider.implementation.capabilities(obs.ref))
    } catch (err) {
      return fail(toConductableError(err))
    }
  }
  if (!isNonEmptyString(providerId)) {
    return fail(conductableError('INVALID', 'CapabilitiesQueryV1 requires sessionId or providerInstanceId'))
  }
  const auth = await principal.authorize({ action: 'session.capabilities', resourceRef: providerId })
  if (!auth.ok) return auth
  const provider = ctx.registry.get(providerId as ProviderInstanceId)
  if (!provider) return fail(conductableError('UNAVAILABLE', `Provider unavailable: ${providerId}`))
  try {
    return ok(await provider.implementation.capabilities())
  } catch (err) {
    return fail(toConductableError(err))
  }
}

/** Handles `SessionClientV1.query('commandStatus', input)` scoped to `principal.namespace`. */
export async function handleCommandStatusQuery(
  ctx: QueryContext,
  principal: AccessPrincipalV1,
  input: SessionClientQueriesV1['commandStatus']['input'],
): Promise<ResultV1<SessionCommandRecordV1>> {
  const valid = principal.check()
  if (!valid.ok) return valid
  const obj = validateStrictObject(input, ['requestId'], 'CommandStatusQueryV1')
  if (!obj.ok) return obj
  if (!isNonEmptyString(obj.value['requestId'])) {
    return fail(conductableError('INVALID', 'CommandStatusQueryV1.requestId must be a non-empty string'))
  }
  const auth = await principal.authorize({ action: 'session.commandStatus' })
  if (!auth.ok) return auth
  const record = ctx.ledger.getRecord(principal.namespace, obj.value['requestId'] as RequestId)
  if (!record) return fail(conductableError('NOT_FOUND', 'Command not found'))
  return ok(record)
}
