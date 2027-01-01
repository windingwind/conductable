/**
 * Unit tests for the replayable session state reducer (spec pp.20, 24-25).
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, nowIsoTimestamp } from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type PendingRequest,
  type RuntimeEventV1,
  type SessionObservation,
} from '@conductable/api-v1/session'
import {
  applySnapshotReconcile,
  createProjectionState,
  expireProviderPendingRequests,
  reduceRuntimeEvent,
} from './reducer.js'

const PROVIDER = asProviderInstanceId('fake:p1')
const REF = makeSessionRef(PROVIDER, asNativeSessionId('n1'))

function makeObs(overrides?: Partial<SessionObservation>): SessionObservation {
  return {
    ref: REF,
    lifecycle: 'live',
    ownership: 'managed',
    activity: 'idle',
    connectivity: 'connected',
    pendingRequests: [],
    observedAt: nowIsoTimestamp(),
    source: 'native-event',
    confidence: 'authoritative',
    generation: 1,
    ...overrides,
  }
}

function makePending(generation = 1): PendingRequest {
  return {
    nativeRequestId: 'nr-1',
    sessionRef: REF,
    kind: 'approval',
    status: 'pending',
    actionDigest: 'sha256:aaa',
    summary: 'Run shell command',
    generation,
    createdAt: nowIsoTimestamp(),
  }
}

describe('session state reducer', () => {
  it('applies in-order events and is replayable from empty state', () => {
    const events: RuntimeEventV1[] = [
      {
        kind: 'session.observed',
        providerInstanceId: PROVIDER,
        generation: 1,
        sequence: 1,
        occurredAt: nowIsoTimestamp(),
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: REF,
        observation: makeObs(),
      },
      {
        kind: 'request.opened',
        providerInstanceId: PROVIDER,
        generation: 1,
        sequence: 2,
        occurredAt: nowIsoTimestamp(),
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: REF,
        request: makePending(1),
      },
    ]

    let state = createProjectionState()
    for (const ev of events) {
      const res = reduceRuntimeEvent(state, ev, 1)
      expect(res.applied).toBe(true)
      expect(res.needsResync).toBe(false)
      state = res.state
    }
    expect(state.sessions.get(REF.id)?.pendingRequests).toHaveLength(1)
  })

  it('drops duplicate, out-of-order, and stale-generation events', () => {
    let state = createProjectionState()
    const base = {
      providerInstanceId: PROVIDER,
      occurredAt: nowIsoTimestamp(),
      source: 'native-event' as const,
      confidence: 'authoritative' as const,
      sessionRef: REF,
    }

    const r1 = reduceRuntimeEvent(state, { ...base, kind: 'session.observed', generation: 2, sequence: 5, observation: makeObs({ generation: 2 }) }, 2)
    expect(r1.applied).toBe(true)
    state = r1.state

    // Duplicate sequence
    const dup = reduceRuntimeEvent(state, { ...base, kind: 'session.observed', generation: 2, sequence: 5, observation: makeObs({ generation: 2, activity: 'running' }) }, 2)
    expect(dup.applied).toBe(false)

    // Out-of-order (lower sequence)
    const ooo = reduceRuntimeEvent(state, { ...base, kind: 'session.observed', generation: 2, sequence: 4, observation: makeObs({ generation: 2, activity: 'running' }) }, 2)
    expect(ooo.applied).toBe(false)

    // Stale generation
    const stale = reduceRuntimeEvent(state, { ...base, kind: 'session.observed', generation: 1, sequence: 99, observation: makeObs({ generation: 1, activity: 'running' }) }, 2)
    expect(stale.applied).toBe(false)

    expect(state.sessions.get(REF.id)?.activity).toBe('idle')
  })

  it('flags needsResync on sequence gap and on provider.resyncRequired', () => {
    let state = createProjectionState()
    const base = {
      providerInstanceId: PROVIDER,
      generation: 1,
      occurredAt: nowIsoTimestamp(),
      source: 'native-event' as const,
      confidence: 'authoritative' as const,
    }

    state = reduceRuntimeEvent(state, { ...base, kind: 'session.observed', sequence: 1, sessionRef: REF, observation: makeObs() }, 1).state
    const gap = reduceRuntimeEvent(state, { ...base, kind: 'command.settled', sequence: 4, requestId: asRequestId('r1'), outcome: 'completed' }, 1)
    expect(gap.applied).toBe(true)
    expect(gap.needsResync).toBe(true)

    const explicit = reduceRuntimeEvent(gap.state, { ...base, kind: 'provider.resyncRequired', sequence: 5, reason: 'buffer overflow' }, 1)
    expect(explicit.needsResync).toBe(true)
  })

  it('reconciles snapshots and expires stale-generation pending requests', () => {
    let state = createProjectionState()
    state = applySnapshotReconcile(state, PROVIDER, [makeObs({ generation: 1, pendingRequests: [makePending(1)] })], 1)
    expect(state.sessions.get(REF.id)?.pendingRequests).toHaveLength(1)

    const expired = expireProviderPendingRequests(state, PROVIDER)
    expect(expired.expiredRequests).toHaveLength(1)
    expect(expired.state.sessions.get(REF.id)?.pendingRequests).toHaveLength(0)
  })

  it('accepts a fresh provider instance starting at generation 1 on a newer registration epoch', () => {
    let state = createProjectionState()
    const base = {
      providerInstanceId: PROVIDER,
      occurredAt: nowIsoTimestamp(),
      source: 'native-event' as const,
      confidence: 'authoritative' as const,
      sessionRef: REF,
    }
    state = reduceRuntimeEvent(state, { ...base, kind: 'session.observed', generation: 3, sequence: 10, observation: makeObs({ generation: 3 }) }, 1).state
    // New registration epoch 2 with a fresh provider instance starting at generation 1, sequence 1.
    const fresh = reduceRuntimeEvent(state, { ...base, kind: 'session.observed', generation: 1, sequence: 1, observation: makeObs({ generation: 1, activity: 'running' }) }, 2)
    expect(fresh.applied).toBe(true)
    expect(fresh.state.sessions.get(REF.id)?.activity).toBe('running')
  })

  it('flags needsResync without fabricating a session when request.opened arrives before session.observed (P12)', () => {
    const base = {
      providerInstanceId: PROVIDER,
      generation: 1,
      occurredAt: nowIsoTimestamp(),
      source: 'native-event' as const,
      confidence: 'authoritative' as const,
      sessionRef: REF,
    }
    const empty = createProjectionState()
    const beforeObs = reduceRuntimeEvent(
      empty,
      { ...base, kind: 'request.opened', sequence: 1, request: makePending(1) },
      1,
    )
    expect(beforeObs.applied).toBe(true)
    expect(beforeObs.needsResync).toBe(true)
    expect(beforeObs.state.sessions.has(REF.id)).toBe(false)

    // Subsequent session.observed + request.opened apply cleanly without resync.
    const afterObs = reduceRuntimeEvent(
      beforeObs.state,
      { ...base, kind: 'session.observed', sequence: 2, observation: makeObs() },
      1,
    )
    expect(afterObs.applied).toBe(true)
    expect(afterObs.needsResync).toBe(false)
    const afterReq = reduceRuntimeEvent(
      afterObs.state,
      { ...base, kind: 'request.opened', sequence: 3, request: makePending(1) },
      1,
    )
    expect(afterReq.applied).toBe(true)
    expect(afterReq.needsResync).toBe(false)
    expect(afterReq.state.sessions.get(REF.id)?.pendingRequests).toHaveLength(1)
  })
})
