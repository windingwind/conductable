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

  it('PR15-B1 + M1-replay: dispatches synchronously with no extra yield, blocks replay after authority removal, enforces payload digest and commandStatus namespace', async () => {
    const svc = createSessionService()
    const h = createFakeProviderHarness({ id: 'fake:r3-auth' })
    const pid = h.provider.describe().id
    let executeStarted = false
    const prov: RuntimeProviderV1 = {
      ...h.provider,
      execute: async (ref, cmd) => {
        if (cmd.kind === 'send') executeStarted = true
        return h.provider.execute(ref, cmd)
      },
    }
    const dProv = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov.describe().supportedCapabilities, implementation: prov })
    await svc.reconcileProvider(pid)

    const detachOrg = svc.attachAuthorityAdapter({
      authorize: (caller, op) =>
        caller.isOwner || (caller.callerId === 'agent-1' && (op === 'create' || op === 'send' || op === 'commandStatus'))
          ? { allowed: true }
          : { allowed: false },
    })
    const nonOwner = svc.asCaller({ callerId: 'agent-1', isOwner: false })

    try {
      const created = await nonOwner.command('create', { providerInstanceId: pid, requestId: asRequestId('r3-c1'), title: 'a' })
      expect(created.status).toBe('accepted')
      const sid = created.data?.sessionRef.id
      if (!sid) throw new TypeError('expected sid')

      // Different payload with same requestId -> CONFLICT.
      const diffPayload = await nonOwner.command('create', { providerInstanceId: pid, requestId: asRequestId('r3-c1'), title: 'b' })
      expect(diffPayload.status).toBe('rejected')
      expect(diffPayload.error?.code).toBe('CONFLICT')

      // commandStatus is scoped to caller's identity namespace (owner cannot read agent-1's record, nor vice versa).
      expect((await nonOwner.query('commandStatus', { requestId: asRequestId('r3-c1') })).requestId).toBe('r3-c1')
      await expect(svc.query('commandStatus', { requestId: asRequestId('r3-c1') })).rejects.toMatchObject({ code: 'NOT_FOUND' })

      // Start send on already-ready provider: execute starts synchronously (zero extra await tick).
      const sendP = nonOwner.command('send', { sessionId: sid, requestId: asRequestId('r3-s1'), content: 'hi' })
      expect(executeStarted).toBe(true)
      await sendP

      // Detach adapter: repeating same create requestId must now be rejected FORBIDDEN (no stale replay).
      detachOrg()
      const replayAfterDetach = await nonOwner.command('create', { providerInstanceId: pid, requestId: asRequestId('r3-c1'), title: 'a' })
      expect(replayAfterDetach.status).toBe('rejected')
      expect(replayAfterDetach.error?.code).toBe('FORBIDDEN')
    } finally {
      detachOrg()
      dProv()
      h.dispose?.()
      svc.dispose()
    }
  })

  it('PR15-M4-settlement + late-receipt: command.settled during reload does not preserve stale managed ownership, and late accepted enters IN_DOUBT', async () => {
    const svc = createSessionService()
    const h1 = createFakeProviderHarness({ id: 'fake:r3-m4' })
    const pid = h1.provider.describe().id
    let releaseLateExec: () => void = noop
    const lateExecGate = new Promise<void>(r => { releaseLateExec = r })
    const prov1: RuntimeProviderV1 = {
      ...h1.provider,
      execute: async (ref, cmd) => {
        if (cmd.kind === 'send' && cmd.requestId === 'r3-late') {
          await lateExecGate
          return { requestId: cmd.requestId, status: 'accepted' }
        }
        return h1.provider.execute(ref, cmd)
      },
    }
    const d1 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov1.describe().supportedCapabilities, implementation: prov1 })
    const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('r3-m4-c1') })
    const ref1 = created.data?.sessionRef
    if (!ref1) throw new TypeError('expected ref1')

    // Hold send open across provider replacement.
    const lateSendPromise = svc.command('send', { sessionId: ref1.id, requestId: asRequestId('r3-late'), content: 'in-flight' })
    d1()

    let releaseDiscover: () => void = noop
    const discoverGate = new Promise<void>(r => { releaseDiscover = r })
    let emit2: ((ev: RuntimeEventV1) => void) | null = null
    const now = nowIsoTimestamp()
    const observedObs: SessionObservation = {
      ref: ref1,
      lifecycle: 'live',
      ownership: 'observed',
      activity: 'idle',
      connectivity: 'connected',
      pendingRequests: [],
      observedAt: now,
      source: 'snapshot',
      confidence: 'authoritative',
      generation: 1,
    }
    let execCalls2 = 0
    const prov2: RuntimeProviderV1 = {
      ...h1.provider,
      discover: async () => {
        await discoverGate
        return { items: [observedObs] }
      },
      execute: async (ref, cmd) => {
        execCalls2 += 1
        return h1.provider.execute(ref, cmd)
      },
      subscribe: fn => {
        emit2 = fn
        return () => { emit2 = null }
      },
    }

    const d2 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov2.describe().supportedCapabilities, implementation: prov2 })
    try {
      // Emit command.settled for ref1 during discover -> must NOT block observed snapshot from taking effect.
      const emit = emit2 as ((ev: RuntimeEventV1) => void) | null
      emit?.({
        kind: 'command.settled',
        providerInstanceId: pid,
        generation: 1,
        sequence: 1,
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: ref1,
        requestId: asRequestId('r3-unrelated'),
        outcome: 'completed',
      })
      releaseDiscover()
      releaseLateExec()
      await lateSendPromise

      // Late accepted receipt from replaced provider must be in-doubt.
      expect((await svc.query('commandStatus', { requestId: asRequestId('r3-late') })).state).toBe('in-doubt')

      // Next send must see refreshed 'observed' ownership and fail FORBIDDEN without calling prov2.execute.
      const afterReload = await svc.command('send', { sessionId: ref1.id, requestId: asRequestId('r3-after'), content: 'blocked' })
      expect(afterReload.status).toBe('rejected')
      expect(afterReload.error?.code).toBe('FORBIDDEN')
      expect(execCalls2).toBe(0)
    } finally {
      d2()
      h1.dispose?.()
      svc.dispose()
    }
  })
})
