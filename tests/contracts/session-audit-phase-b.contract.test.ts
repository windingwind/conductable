/**
 * Phase B audit regression tests for `@conductable/session` and `@conductable/api-v1/session`
 * covering M1, M3, M4, m1, and m8.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, nowIsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionObservation,
} from '../../packages/api-v1/src/session/index.js'
import { createSessionService } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

function noop(): void {}

describe('Phase B audit regressions (M1, M3, M4, m1, m8)', () => {
  it('M1: returns the recorded receipt on retry even after approval closes or provider unloads', async () => {
    const svc = createSessionService()
    const harness = createFakeProviderHarness({ id: 'fake:m1' })
    const pid = harness.provider.describe().id
    const dispose = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: harness.provider.describe().supportedCapabilities,
      implementation: harness.provider,
    })

    try {
      const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('m1-c') })
      const ref = created.data?.sessionRef
      if (!ref) throw new TypeError('expected ref')
      const pending = await harness.triggerPendingRequest(ref)

      // Approve once, then retry with same requestId after request is closed -> must still return accepted.
      const approveInput = {
        sessionId: ref.id,
        requestId: asRequestId('m1-approve'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: pending.actionDigest,
        generation: pending.generation,
        decision: { action: 'approve' as const },
      }
      const r1 = await svc.command('resolveRequest', approveInput)
      const r2 = await svc.command('resolveRequest', approveInput)
      expect(r1.status).toBe('accepted')
      expect(r2).toEqual(r1)

      // Send once, unload provider, then retry with same requestId -> must return original accepted receipt.
      const s1 = await svc.command('send', { sessionId: ref.id, requestId: asRequestId('m1-send'), content: 'hi' })
      dispose()
      const s2 = await svc.command('send', { sessionId: ref.id, requestId: asRequestId('m1-send'), content: 'hi' })
      expect(s1.status).toBe('accepted')
      expect(s2).toEqual(s1)
    } finally {
      dispose()
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('M3: drops spoofed cross-provider events and rejects cross-provider command settlement', async () => {
    const svc = createSessionService()
    const hA = createFakeProviderHarness({ id: 'fake:m3-a' })
    const hB = createFakeProviderHarness({ id: 'fake:m3-b' })
    const pidA = hA.provider.describe().id
    const pidB = hB.provider.describe().id

    let emitA: ((ev: RuntimeEventV1) => void) | null = null
    const provA: RuntimeProviderV1 = {
      ...hA.provider,
      subscribe: fn => {
        emitA = fn
        const baseDisp = hA.provider.subscribe(fn)
        return () => {
          emitA = null
          baseDisp()
        }
      },
    }
    const provBNoSettle: RuntimeProviderV1 = {
      ...hB.provider,
      execute: async (_ref, cmd) => ({ requestId: cmd.requestId, status: 'accepted' }),
    }
    const dA = svc.register('provider', { id: pidA, apiRange: '^1.0.0', capabilities: provA.describe().supportedCapabilities, implementation: provA })
    const dB = svc.register('provider', { id: pidB, apiRange: '^1.0.0', capabilities: provBNoSettle.describe().supportedCapabilities, implementation: provBNoSettle })

    try {
      const createdB = await svc.command('create', { providerInstanceId: pidB, requestId: asRequestId('m3-cb') })
      const refB = createdB.data?.sessionRef
      if (!refB) throw new TypeError('expected refB')
      await svc.command('send', { sessionId: refB.id, requestId: asRequestId('m3-sb'), content: 'work' })

      const now = nowIsoTimestamp()
      const emit = emitA as ((ev: RuntimeEventV1) => void) | null
      // Provider A tries to spoof B's observation and settle B's command as failed.
      emit?.({
        kind: 'session.observed',
        providerInstanceId: pidB,
        generation: 1,
        sequence: 99,
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        observation: {
          ref: refB,
          lifecycle: 'live',
          ownership: 'observed',
          activity: 'idle',
          connectivity: 'connected',
          pendingRequests: [],
          observedAt: now,
          source: 'native-event',
          confidence: 'authoritative',
          generation: 1,
        },
      })
      emit?.({
        kind: 'command.settled',
        providerInstanceId: pidA,
        generation: 1,
        sequence: 100,
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        requestId: asRequestId('m3-sb'),
        outcome: 'failed',
      })

      expect((await svc.query('get', { sessionId: refB.id })).ownership).toBe('managed')
      expect((await svc.query('commandStatus', { requestId: asRequestId('m3-sb') })).state).toBe('accepted')
    } finally {
      dA()
      dB()
      hA.dispose?.()
      hB.dispose?.()
      svc.dispose()
    }
  })

  it('M4: preserves newer live events over stale discover snapshots, marks accepted -> IN_DOUBT, notifies expired requests', async () => {
    const svc = createSessionService()
    const h1 = createFakeProviderHarness({ id: 'fake:m4' })
    const pid = h1.provider.describe().id
    const prov1NoSettle: RuntimeProviderV1 = {
      ...h1.provider,
      execute: async (_ref, cmd) => ({ requestId: cmd.requestId, status: 'accepted' }),
    }
    const d1 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov1NoSettle.describe().supportedCapabilities, implementation: prov1NoSettle })
    const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('m4-c1') })
    const ref1 = created.data?.sessionRef
    if (!ref1) throw new TypeError('expected ref1')
    const pending = await h1.triggerPendingRequest(ref1)
    await svc.command('send', { sessionId: ref1.id, requestId: asRequestId('m4-unsettled'), content: 'go' })
    d1()

    const expiredEvents: RuntimeEventV1[] = []
    const dSub = svc.subscribe({ kinds: ['request.closed'] }, ev => expiredEvents.push(ev))

    let releaseDiscover: () => void = noop
    const discoverGate = new Promise<void>(r => { releaseDiscover = r })
    let emit2: ((ev: RuntimeEventV1) => void) | null = null
    const now = nowIsoTimestamp()
    const staleIdleObs: SessionObservation = {
      ref: ref1,
      lifecycle: 'live',
      ownership: 'managed',
      activity: 'idle',
      connectivity: 'connected',
      pendingRequests: [],
      observedAt: now,
      source: 'snapshot',
      confidence: 'authoritative',
      generation: 1,
    }
    const liveRunningObs: SessionObservation = { ...staleIdleObs, activity: 'running', source: 'native-event' }
    const prov2: RuntimeProviderV1 = {
      ...h1.provider,
      discover: async () => {
        await discoverGate
        return { items: [staleIdleObs] }
      },
      subscribe: fn => {
        emit2 = fn
        return () => { emit2 = null }
      },
    }

    const d2 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov2.describe().supportedCapabilities, implementation: prov2 })
    try {
      // Unsettled accepted command transitions to in-doubt on reload, and expired pending request notifies subscribers.
      expect((await svc.query('commandStatus', { requestId: asRequestId('m4-unsettled') })).state).toBe('in-doubt')
      expect(
        expiredEvents.some(e => e.kind === 'request.closed' && e.nativeRequestId === pending.nativeRequestId && e.status === 'expired'),
      ).toBe(true)

      // Live event arrives while discover() is in flight -> stale discover snapshot must NOT revert activity to 'idle'.
      const emit = emit2 as ((ev: RuntimeEventV1) => void) | null
      emit?.({
        kind: 'session.observed',
        providerInstanceId: pid,
        generation: 1,
        sequence: 1,
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        observation: liveRunningObs,
      })
      releaseDiscover()
      await Promise.resolve()
      await Promise.resolve()

      expect((await svc.query('get', { sessionId: ref1.id })).activity).toBe('running')
    } finally {
      dSub()
      d2()
      h1.dispose?.()
      svc.dispose()
    }
  })

  it('m1: isolates a throwing subscriber so later subscribers receive events and provider emit does not throw', async () => {
    const warnings: string[] = []
    const svc = createSessionService({ logger: { warn: msg => warnings.push(msg) } })
    const harness = createFakeProviderHarness({ id: 'fake:m1-sub' })
    const pid = harness.provider.describe().id
    const dProv = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: harness.provider.describe().supportedCapabilities, implementation: harness.provider })

    const secondReceived: string[] = []
    const d1 = svc.subscribe({}, () => { throw new TypeError('broken subscriber') })
    const d2 = svc.subscribe({}, ev => secondReceived.push(ev.kind))
    try {
      const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('sub-c1') })
      expect(created.status).toBe('accepted')
      expect(secondReceived).toContain('session.observed')
      expect(warnings.length).toBeGreaterThan(0)
    } finally {
      d1()
      d2()
      dProv()
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('m8: toSessionId encodes UTF-8 with TextEncoder identically to base64url without Buffer', () => {
    const pid = asProviderInstanceId('codex:local')
    const nid = asNativeSessionId('sess-\uD83D\uDE80-1')
    const id = toSessionId(pid, nid)
    const expected = `sess_v1_${Buffer.from(`${pid.length}:${pid}:${nid}`, 'utf8').toString('base64url')}`
    expect(id).toBe(expected)
  })
})
