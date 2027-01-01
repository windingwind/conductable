/**
 * Pure, replayable session projection reducer (spec pp.20, 24-25).
 * Separates registration-epoch fencing from provider-reported event generation so a fresh provider
 * instance starting at generation 1 after reload is accepted while duplicates/out-of-order/stale
 * generations within the same registration are dropped.
 */
import type {
  PendingRequest,
  ProviderInstanceId,
  RuntimeEventV1,
  SessionId,
  SessionObservation,
} from '@conductable/api-v1/session'

/** Per-provider cursor tracking registration epoch, provider generation, and sequence number. */
export interface ProviderEventCursor {
  /** Monotonic registration epoch assigned by `ProviderRegistry`. */
  readonly registrationEpoch: number
  /** Highest provider-reported event generation seen within `registrationEpoch`. */
  readonly providerGeneration: number
  /** Highest sequence number applied within `(registrationEpoch, providerGeneration)`. */
  readonly lastSequence: number
}

/** Immutable projection state reduced from runtime events and authoritative snapshots. */
export interface SessionProjectionState {
  /** Current session observations keyed by canonical `SessionId`. */
  readonly sessions: ReadonlyMap<SessionId, SessionObservation>
  /** Event sequence cursors keyed by `ProviderInstanceId`. */
  readonly cursors: ReadonlyMap<ProviderInstanceId, ProviderEventCursor>
  /** Last registration epoch that confirmed each session via snapshot, discovery, or observation. */
  readonly confirmedEpochs: ReadonlyMap<SessionId, number>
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
  return { sessions, cursors: new Map(), confirmedEpochs: new Map() }
}

function upsertPendingRequest(obs: SessionObservation, req: PendingRequest): SessionObservation {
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
      if (!existing) return true
      sessions.set(existing.ref.id, upsertPendingRequest(existing, event.request))
      return false
    }
    case 'request.closed': {
      const existing = sessions.get(event.sessionRef.id)
      if (!existing) return true
      sessions.set(existing.ref.id, removePendingRequest(existing, event.nativeRequestId, event.occurredAt))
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

/** Applies one `RuntimeEventV1` under `registrationEpoch`, dropping stale/duplicate/out-of-order events. */
export function reduceRuntimeEvent(
  state: SessionProjectionState,
  event: RuntimeEventV1,
  registrationEpoch: number,
): ReduceResult {
  const prev = state.cursors.get(event.providerInstanceId)
  if (prev && registrationEpoch < prev.registrationEpoch) {
    return { state, applied: false, needsResync: false }
  }

  const sameEpoch = prev !== undefined && registrationEpoch === prev.registrationEpoch
  if (sameEpoch && event.generation < prev.providerGeneration) {
    return { state, applied: false, needsResync: false }
  }
  if (sameEpoch && event.generation === prev.providerGeneration && event.sequence <= prev.lastSequence) {
    return { state, applied: false, needsResync: false }
  }

  const hasGap =
    sameEpoch &&
    event.generation === prev.providerGeneration &&
    event.sequence > prev.lastSequence + 1

  const sessions = new Map(state.sessions)
  const confirmedEpochs = new Map(state.confirmedEpochs)
  const bodyNeedsResync = applyEventBody(sessions, event)
  if (event.kind === 'session.observed') confirmedEpochs.set(event.observation.ref.id, registrationEpoch)
  if (event.kind === 'session.removed') confirmedEpochs.delete(event.sessionRef.id)
  const cursors = new Map(state.cursors)
  cursors.set(event.providerInstanceId, {
    registrationEpoch,
    providerGeneration: event.generation,
    lastSequence: event.sequence,
  })

  return {
    state: { sessions, cursors, confirmedEpochs },
    applied: true,
    needsResync: hasGap || bodyNeedsResync,
  }
}

/** Options controlling authoritative snapshot reconciliation (M4). */
export interface SnapshotReconcileOptions {
  /** Session IDs updated by full `session.observed`/`session.removed` events during `discover()`. */
  readonly preserveLiveIds?: ReadonlySet<SessionId>
  /** Pending-request deltas (`request.opened`/`updated`/`closed`) observed during `discover()` to merge onto snapshots. */
  readonly pendingDeltas?: ReadonlyMap<SessionId, ReadonlyMap<string, PendingRequest | 'closed'>>
  /** When true (full `discover()` resync), sessions omitted from `observations` lose their current-epoch confirmation. */
  readonly fullScan?: boolean
}

function mergePendingDeltas(
  obs: SessionObservation,
  deltas: ReadonlyMap<string, PendingRequest | 'closed'> | undefined,
): SessionObservation {
  if (!deltas || deltas.size === 0) return obs
  let next = [...obs.pendingRequests]
  for (const [nativeRequestId, change] of deltas) {
    next = next.filter(r => r.nativeRequestId !== nativeRequestId)
    if (change !== 'closed') next.push(change)
  }
  return { ...obs, pendingRequests: next }
}

/**
 * Reconciles authoritative snapshot observations for `providerId`.
 * Sessions omitted from `observations` are retained in `sessions` for reads/history with their prior
 * `confirmedEpochs` so writes remain UNAVAILABLE until reconfirmed (directive §4, M4).
 */
export function applySnapshotReconcile(
  state: SessionProjectionState,
  providerId: ProviderInstanceId,
  observations: readonly SessionObservation[],
  registrationEpoch: number,
  options?: SnapshotReconcileOptions,
): SessionProjectionState {
  const sessions = new Map(state.sessions)
  const confirmedEpochs = new Map(state.confirmedEpochs)
  const preserveLive = options?.preserveLiveIds
  const pendingDeltas = options?.pendingDeltas

  const seenIds = new Set<SessionId>()
  for (const obs of observations) {
    if (obs.ref.providerInstanceId !== providerId) continue
    seenIds.add(obs.ref.id)
    if (!preserveLive?.has(obs.ref.id)) {
      sessions.set(obs.ref.id, mergePendingDeltas(obs, pendingDeltas?.get(obs.ref.id)))
    }
    if (sessions.has(obs.ref.id)) {
      confirmedEpochs.set(obs.ref.id, registrationEpoch)
    }
  }

  if (options?.fullScan) {
    for (const [id, obs] of sessions) {
      if (obs.ref.providerInstanceId !== providerId) continue
      if (!seenIds.has(id) && !preserveLive?.has(id)) {
        confirmedEpochs.delete(id)
      }
    }
  }

  const cursors = new Map(state.cursors)
  const prev = cursors.get(providerId)
  if (!prev || prev.registrationEpoch < registrationEpoch) {
    cursors.set(providerId, { registrationEpoch, providerGeneration: 0, lastSequence: 0 })
  }
  return { sessions, cursors, confirmedEpochs }
}

/** Expires all volatile pending requests for `providerId` when a provider registration reloads (spec pp.24-25). */
export function expireProviderPendingRequests(
  state: SessionProjectionState,
  providerId: ProviderInstanceId,
): { readonly state: SessionProjectionState; readonly expiredRequests: readonly PendingRequest[] } {
  const sessions = new Map(state.sessions)
  const expiredRequests: PendingRequest[] = []

  for (const [id, obs] of sessions) {
    if (obs.ref.providerInstanceId !== providerId || obs.pendingRequests.length === 0) continue
    for (const req of obs.pendingRequests) {
      expiredRequests.push({ ...req, status: 'expired' })
    }
    sessions.set(id, { ...obs, pendingRequests: [] })
  }
  return { state: { sessions, cursors: state.cursors, confirmedEpochs: state.confirmedEpochs }, expiredRequests }
}
