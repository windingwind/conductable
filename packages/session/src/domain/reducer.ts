/**
 * Pure, replayable session projection reducer (spec pp.20, 24-25).
 * Drops duplicate, out-of-order, and stale-generation events; flags sequence gaps for snapshot resync.
 */
import type {
  PendingRequest,
  ProviderInstanceId,
  RuntimeEventV1,
  SessionId,
  SessionObservation,
} from '@conductable/api-v1/session'

/** Per-provider cursor tracking the highest seen generation and sequence number. */
export interface ProviderEventCursor {
  /** Monotonic provider generation. */
  readonly generation: number
  /** Highest sequence number applied within `generation`. */
  readonly lastSequence: number
}

/** Immutable projection state reduced from runtime events and authoritative snapshots. */
export interface SessionProjectionState {
  /** Current session observations keyed by canonical `SessionId`. */
  readonly sessions: ReadonlyMap<SessionId, SessionObservation>
  /** Event sequence cursors keyed by `ProviderInstanceId`. */
  readonly cursors: ReadonlyMap<ProviderInstanceId, ProviderEventCursor>
}

/** Outcome of reducing one `RuntimeEventV1`. */
export interface ReduceResult {
  /** Updated (or unchanged) projection state. */
  readonly state: SessionProjectionState
  /** True when the event was accepted; false when dropped as duplicate/out-of-order/stale. */
  readonly applied: boolean
  /** True when a sequence gap, reconnect, or explicit resync signal requires snapshot reconciliation. */
  readonly needsResync: boolean
}

/** Creates an empty projection state. */
export function createProjectionState(
  initialSessions: readonly SessionObservation[] = [],
): SessionProjectionState {
  const sessions = new Map<SessionId, SessionObservation>()
  for (const obs of initialSessions) sessions.set(obs.ref.id, obs)
  return { sessions, cursors: new Map() }
}

function upsertPendingRequest(
  obs: SessionObservation,
  req: PendingRequest,
): SessionObservation {
  const next = obs.pendingRequests.filter(r => r.nativeRequestId !== req.nativeRequestId)
  next.push(req)
  return { ...obs, pendingRequests: next, observedAt: req.createdAt }
}

function removePendingRequest(
  obs: SessionObservation,
  nativeRequestId: string,
  occurredAt: SessionObservation['observedAt'],
): SessionObservation {
  return {
    ...obs,
    pendingRequests: obs.pendingRequests.filter(r => r.nativeRequestId !== nativeRequestId),
    observedAt: occurredAt,
  }
}

function applyEventBody(
  sessions: Map<SessionId, SessionObservation>,
  event: RuntimeEventV1,
): boolean {
  switch (event.kind) {
    case 'session.observed':
      sessions.set(event.observation.ref.id, event.observation)
      return false
    case 'session.removed':
      sessions.delete(event.sessionRef.id)
      return false
    case 'request.opened':
    case 'request.updated': {
      const existing = sessions.get(event.request.sessionRef.id)
      if (existing) sessions.set(existing.ref.id, upsertPendingRequest(existing, event.request))
      return false
    }
    case 'request.closed': {
      const existing = sessions.get(event.sessionRef.id)
      if (existing) sessions.set(existing.ref.id, removePendingRequest(existing, event.nativeRequestId, event.occurredAt))
      return false
    }
    case 'provider.connectivity':
      return event.connectivity === 'connected'
    case 'provider.resyncRequired':
      return true
    case 'command.settled':
    case 'turn.completed':
      return false
  }
}

/** Applies a single `RuntimeEventV1`, fencing against `activeGeneration` and detecting sequence gaps. */
export function reduceRuntimeEvent(
  state: SessionProjectionState,
  event: RuntimeEventV1,
  activeGeneration: number,
): ReduceResult {
  if (event.generation < activeGeneration) {
    return { state, applied: false, needsResync: false }
  }
  const prev = state.cursors.get(event.providerInstanceId)
  if (prev && event.generation < prev.generation) {
    return { state, applied: false, needsResync: false }
  }
  if (prev && event.generation === prev.generation && event.sequence <= prev.lastSequence) {
    return { state, applied: false, needsResync: false }
  }

  const hasGap = prev !== undefined && event.generation === prev.generation && event.sequence > prev.lastSequence + 1
  const sessions = new Map(state.sessions)
  const bodyNeedsResync = applyEventBody(sessions, event)
  const cursors = new Map(state.cursors)
  cursors.set(event.providerInstanceId, { generation: event.generation, lastSequence: event.sequence })

  return {
    state: { sessions, cursors },
    applied: true,
    needsResync: hasGap || bodyNeedsResync,
  }
}

/** Reconciles authoritative snapshot observations for `providerId` without deleting other providers' sessions. */
export function applySnapshotReconcile(
  state: SessionProjectionState,
  providerId: ProviderInstanceId,
  observations: readonly SessionObservation[],
  generation: number,
): SessionProjectionState {
  const sessions = new Map(state.sessions)
  for (const obs of observations) {
    sessions.set(obs.ref.id, obs)
  }
  const cursors = new Map(state.cursors)
  const prev = cursors.get(providerId)
  if (!prev || prev.generation < generation) {
    cursors.set(providerId, { generation, lastSequence: 0 })
  }
  return { sessions, cursors }
}

/** Expires volatile pending requests belonging to generations older than `minGeneration` (spec pp.24-25). */
export function expireRequestsBeforeGeneration(
  state: SessionProjectionState,
  providerId: ProviderInstanceId,
  minGeneration: number,
): { readonly state: SessionProjectionState; readonly expiredRequests: readonly PendingRequest[] } {
  const sessions = new Map(state.sessions)
  const expiredRequests: PendingRequest[] = []

  for (const [id, obs] of sessions) {
    if (obs.ref.providerInstanceId !== providerId) continue
    const kept: PendingRequest[] = []
    for (const req of obs.pendingRequests) {
      if (req.generation < minGeneration) {
        expiredRequests.push({ ...req, status: 'expired' })
      } else {
        kept.push(req)
      }
    }
    if (kept.length !== obs.pendingRequests.length) {
      sessions.set(id, { ...obs, pendingRequests: kept })
    }
  }
  return { state: { sessions, cursors: state.cursors }, expiredRequests }
}
