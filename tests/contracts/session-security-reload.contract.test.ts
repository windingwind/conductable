/**
 * Security, expiry, reload-gating, paginated discovery, and fresh-instance epoch regressions
 * for `@conductable/session` (`SessionServiceV1`).
 */
import { describe, expect, it } from 'vitest'
import {
  asCursor,
  asRequestId,
  isConductableErrorV1,
  nowIsoTimestamp,
  type IsoTimestamp,
} from '../../packages/api-v1/src/common/index.js'
import {
  asNativeSessionId,
  makeSessionRef,
  type PendingRequest,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionObservation,
  type SessionServiceV1,
} from '../../packages/api-v1/src/session/index.js'
import { createSessionService } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

function noop(): void {}

describe('SessionServiceV1 security, expiry, and reload regressions', () => {
  it('rejects caller-supplied kind override, enforces owner-only register, and authorizes event delivery', async () => {
    const svc = createSessionService()
    const harness = createFakeProviderHarness({ id: 'fake:sec' })
    const pid = harness.provider.describe().id
    const nonOwner = svc.asCaller({ callerId: 'agent-1', isOwner: false })

    // Non-owner cannot register a provider.
    let regErr: unknown
    try {
      nonOwner.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: [], implementation: harness.provider })
    } catch (err) {
      regErr = err
    }
    expect(isConductableErrorV1(regErr) && regErr.code === 'FORBIDDEN').toBe(true)

    const disposeProv = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: harness.provider.describe().supportedCapabilities,
      implementation: harness.provider,
    })

    // Non-owner subscriber must not receive owner create events when standalone.
    const nonOwnerEvents: RuntimeEventV1[] = []
    const disposeSub = nonOwner.subscribe({}, ev => nonOwnerEvents.push(ev))
    try {
      const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('sec-create') })
      const sessionId = created.data?.sessionRef.id
      if (!sessionId) throw new TypeError('expected sessionId')
      expect(nonOwnerEvents).toHaveLength(0)

      // Allow only 'send' and 'get'; attempting kind:'interrupt' via command('send', ...) must be rejected.
      const detachOrg = svc.attachAuthorityAdapter({
        authorize: (caller, op) =>
          caller.callerId === 'agent-1' && (op === 'send' || op === 'get') ? { allowed: true } : { allowed: false },
      })
      const spoofed = await nonOwner.command('send', {
        sessionId,
        requestId: asRequestId('sec-spoof'),
        content: 'x',
        kind: 'interrupt',
      } as unknown as Parameters<SessionServiceV1['command']>[1] & { sessionId: typeof sessionId; requestId: ReturnType<typeof asRequestId>; content: string })
      expect(spoofed.status).toBe('rejected')
      expect(spoofed.error?.code).toBe('INVALID')

      // Authorized non-owner receives events while adapter is attached, then stops once detached.
      await nonOwner.command('send', { sessionId, requestId: asRequestId('sec-ok'), content: 'hi' })
      const countWhileAttached = nonOwnerEvents.length
      expect(countWhileAttached).toBeGreaterThan(0)

      detachOrg()
      await svc.command('send', { sessionId, requestId: asRequestId('sec-after-detach'), content: 'owner-only' })
      expect(nonOwnerEvents.length).toBe(countWhileAttached)
    } finally {
      disposeSub()
      disposeProv()
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('rejects expired pending requests before dispatch using injected clock', async () => {
    let currentTime = '2026-12-31T12:00:00.000Z' as IsoTimestamp
    const svc = createSessionService({ clock: () => currentTime })
    const base = createFakeProviderHarness({ id: 'fake:exp' })
    let resolveCalls = 0
    let emitFn: ((ev: RuntimeEventV1) => void) | null = null
    const wrapped: RuntimeProviderV1 = {
      ...base.provider,
      execute: async (ref, cmd) => {
        if (cmd.kind === 'resolveRequest') resolveCalls += 1
        return base.provider.execute(ref, cmd)
      },
      subscribe: fn => {
        emitFn = fn
        const baseDisp = base.provider.subscribe(fn)
        return () => {
          emitFn = null
          baseDisp()
        }
      },
    }
    const pid = wrapped.describe().id
    const disposeProv = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: wrapped.describe().supportedCapabilities,
      implementation: wrapped,
    })
    try {
      const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('exp-create') })
      const ref = created.data?.sessionRef
      if (!ref) throw new TypeError('expected sessionRef')

      const req: PendingRequest = {
        nativeRequestId: 'nr-exp-1',
        sessionRef: ref,
        kind: 'approval',
        status: 'pending',
        actionDigest: 'sha256:exp',
        summary: 'Expiring approval',
        generation: 1,
        createdAt: currentTime,
        expiresAt: '2026-12-31T12:01:00.000Z' as IsoTimestamp,
      }
      const emit = emitFn as ((ev: RuntimeEventV1) => void) | null
      emit?.({
        kind: 'request.opened',
        providerInstanceId: pid,
        generation: 1,
        sequence: 99,
        occurredAt: currentTime,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: ref,
        request: req,
      })

      // Advance clock past expiresAt: resolveRequest must fail EXPIRED without calling provider.execute.
      currentTime = '2026-12-31T12:02:00.000Z' as IsoTimestamp
      const res = await svc.command('resolveRequest', {
        sessionId: ref.id,
        requestId: asRequestId('exp-resolve'),
        nativeRequestId: req.nativeRequestId,
        actionDigest: req.actionDigest,
        generation: req.generation,
        decision: { action: 'approve' },
      })
      expect(res.status).toBe('rejected')
      expect(res.error?.code).toBe('EXPIRED')
      expect(resolveCalls).toBe(0)
    } finally {
      disposeProv()
      base.dispose?.()
      svc.dispose()
    }
  })

  it('holds writes until reload reconcile finishes, consumes all discover pages, and accepts fresh instance gen 1', async () => {
    const svc = createSessionService()
    const h1 = createFakeProviderHarness({ id: 'fake:reconcile' })
    const pid = h1.provider.describe().id

    const dispose1 = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: h1.provider.describe().supportedCapabilities,
      implementation: h1.provider,
    })

    const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('rec-create-1') })
    const ref1 = created.data?.sessionRef
    if (!ref1) throw new TypeError('expected ref1')
    dispose1()
    h1.dispose?.()

    // Second fresh instance starts at generation 1, returns 2 pages in discover (ref1 now observed + ref2).
    const h2 = createFakeProviderHarness({ id: 'fake:reconcile' })
    const ref2 = makeSessionRef(pid, asNativeSessionId('page-2-sess'))
    const obs1NowObserved: SessionObservation = {
      ref: ref1,
      lifecycle: 'live',
      ownership: 'observed',
      activity: 'idle',
      connectivity: 'connected',
      pendingRequests: [],
      observedAt: nowIsoTimestamp(),
      source: 'snapshot',
      confidence: 'authoritative',
      generation: 1,
    }
    const obs2: SessionObservation = { ...obs1NowObserved, ref: ref2, ownership: 'managed' }

    let releaseDiscover: () => void = noop
    const discoverGate = new Promise<void>(r => { releaseDiscover = r })
    let sendCallsOnH2 = 0
    const pagedProvider: RuntimeProviderV1 = {
      ...h2.provider,
      discover: async query => {
        await discoverGate
        if (!query?.cursor) return { items: [obs1NowObserved], nextCursor: asCursor('page-2') }
        return { items: [obs2] }
      },
      execute: async (ref, cmd) => {
        if (cmd.kind === 'send') sendCallsOnH2 += 1
        return h2.provider.execute(ref, cmd)
      },
    }

    const dispose2 = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: pagedProvider.describe().supportedCapabilities,
      implementation: pagedProvider,
    })

    try {
      // Issue send while discover is pending: must wait for reconcile, see new 'observed' ownership, reject FORBIDDEN.
      const sendPromise = svc.command('send', {
        sessionId: ref1.id,
        requestId: asRequestId('rec-send-blocked'),
        content: 'should wait and fail',
      })
      releaseDiscover()
      const sendResult = await sendPromise
      expect(sendResult.status).toBe('rejected')
      expect(sendResult.error?.code).toBe('FORBIDDEN')
      expect(sendCallsOnH2).toBe(0)

      // Page 2 session was reconciled too.
      expect((await svc.query('get', { sessionId: ref2.id })).ref.id).toBe(ref2.id)

      // Fresh instance starting at generation 1, sequence 1 produces accepted events (not dropped!).
      const freshCreate = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('rec-create-2') })
      const freshRef = freshCreate.data?.sessionRef
      if (!freshRef) throw new TypeError('expected freshRef')
      const freshSend = await svc.command('send', { sessionId: freshRef.id, requestId: asRequestId('rec-send-fresh'), content: 'ok' })
      expect(freshSend.status).toBe('accepted')
      expect((await svc.query('commandStatus', { requestId: asRequestId('rec-send-fresh') })).state).toBe('completed')
    } finally {
      dispose2()
      h2.dispose?.()
      svc.dispose()
    }
  })

  it('deduplicates concurrent identical commands and rejects cross-provider create requestId reuse', async () => {
    const svc = createSessionService()
    const hA = createFakeProviderHarness({ id: 'fake:conc-a' })
    const hB = createFakeProviderHarness({ id: 'fake:conc-b' })
    let releaseSend: () => void = noop
    const sendGate = new Promise<void>(r => { releaseSend = r })
    let sendCalls = 0
    const slowA: RuntimeProviderV1 = {
      ...hA.provider,
      execute: async (ref, cmd) => {
        if (cmd.kind === 'send') {
          sendCalls += 1
          await sendGate
        }
        return hA.provider.execute(ref, cmd)
      },
    }
    const dA = svc.register('provider', { id: slowA.describe().id, apiRange: '^1.0.0', capabilities: slowA.describe().supportedCapabilities, implementation: slowA })
    const dB = svc.register('provider', { id: hB.provider.describe().id, apiRange: '^1.0.0', capabilities: hB.provider.describe().supportedCapabilities, implementation: hB.provider })
    try {
      const cA = await svc.command('create', { providerInstanceId: slowA.describe().id, requestId: asRequestId('same-create-id') })
      expect(cA.status).toBe('accepted')
      const sessionId = cA.data?.sessionRef.id
      if (!sessionId) throw new TypeError('expected sessionId')

      // Reusing same requestId on provider B must return CONFLICT, not provider A's session.
      const cB = await svc.command('create', { providerInstanceId: hB.provider.describe().id, requestId: asRequestId('same-create-id') })
      expect(cB.status).toBe('rejected')
      expect(cB.error?.code).toBe('CONFLICT')

      // Concurrent identical sends execute once and share receipt.
      const p1 = svc.command('send', { sessionId, requestId: asRequestId('conc-send-1'), content: 'hello' })
      const p2 = svc.command('send', { sessionId, requestId: asRequestId('conc-send-1'), content: 'hello' })
      releaseSend()
      const [r1, r2] = await Promise.all([p1, p2])
      expect(sendCalls).toBe(1)
      expect(r1).toEqual(r2)
    } finally {
      dA()
      dB()
      hA.dispose?.()
      hB.dispose?.()
      svc.dispose()
    }
  })

  it('re-evaluates authorization after reload wait when authority adapter is removed mid-wait', async () => {
    const svc = createSessionService()
    const h1 = createFakeProviderHarness({ id: 'fake:auth-wait' })
    const pid = h1.provider.describe().id
    const d1 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: h1.provider.describe().supportedCapabilities, implementation: h1.provider })
    const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('aw-create-1') })
    const ref1 = created.data?.sessionRef
    if (!ref1) throw new TypeError('expected ref1')
    d1()

    let releaseDiscover: () => void = noop
    const discoverGate = new Promise<void>(r => { releaseDiscover = r })
    let providerWrites = 0
    const gatedProvider: RuntimeProviderV1 = {
      ...h1.provider,
      discover: async q => {
        await discoverGate
        return h1.provider.discover(q)
      },
      create: async input => {
        providerWrites += 1
        return h1.provider.create(input)
      },
      execute: async (ref, cmd) => {
        providerWrites += 1
        return h1.provider.execute(ref, cmd)
      },
    }
    const d2 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: gatedProvider.describe().supportedCapabilities, implementation: gatedProvider })
    const detachOrg = svc.attachAuthorityAdapter({
      authorize: (caller, op) =>
        caller.callerId === 'agent-1' && (op === 'send' || op === 'create') ? { allowed: true } : { allowed: false },
    })
    const nonOwner = svc.asCaller({ callerId: 'agent-1', isOwner: false })

    try {
      const sendPending = nonOwner.command('send', { sessionId: ref1.id, requestId: asRequestId('aw-send'), content: 'hi' })
      const createPending = nonOwner.command('create', { providerInstanceId: pid, requestId: asRequestId('aw-create-2') })

      // Detach adapter while both commands are waiting on reload discovery, then release discovery.
      detachOrg()
      releaseDiscover()

      const [sendRes, createRes] = await Promise.all([sendPending, createPending])
      expect(sendRes.status).toBe('rejected')
      expect(sendRes.error?.code).toBe('FORBIDDEN')
      expect(createRes.status).toBe('rejected')
      expect(createRes.error?.code).toBe('FORBIDDEN')
      expect(providerWrites).toBe(0)
    } finally {
      d2()
      h1.dispose?.()
      svc.dispose()
    }
  })

  it('keeps writes UNAVAILABLE on failed or incomplete reload while preserving retained records for reads', async () => {
    const svc = createSessionService()
    const h1 = createFakeProviderHarness({ id: 'fake:fail-reload' })
    const pid = h1.provider.describe().id
    const d1 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: h1.provider.describe().supportedCapabilities, implementation: h1.provider })
    const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('fr-create') })
    const ref1 = created.data?.sessionRef
    if (!ref1) throw new TypeError('expected ref1')
    d1()

    // Case A: replacement discover() throws -> writes UNAVAILABLE, retained record still readable.
    let execCalls = 0
    const throwingProvider: RuntimeProviderV1 = {
      ...h1.provider,
      discover: async () => { throw new TypeError('discover failed') },
      execute: async (ref, cmd) => {
        execCalls += 1
        return h1.provider.execute(ref, cmd)
      },
    }
    const d2 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: throwingProvider.describe().supportedCapabilities, implementation: throwingProvider })
    const failSend = await svc.command('send', { sessionId: ref1.id, requestId: asRequestId('fr-send-throw'), content: 'x' })
    expect(failSend.status).toBe('rejected')
    expect(failSend.error?.code).toBe('UNAVAILABLE')
    expect((await svc.query('get', { sessionId: ref1.id })).ref.id).toBe(ref1.id)
    expect(execCalls).toBe(0)
    d2()

    // Case B: replacement discover() returns empty page -> retained for reads/history (M4), writes UNAVAILABLE until reconfirmed.
    const emptyProvider: RuntimeProviderV1 = {
      ...h1.provider,
      discover: async () => ({ items: [] }),
      history: async () => ({ items: [{ id: 'h-1', role: 'user', content: 'preserved history' }] }),
      execute: async (ref, cmd) => {
        execCalls += 1
        return h1.provider.execute(ref, cmd)
      },
    }
    const d3 = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: emptyProvider.describe().supportedCapabilities, implementation: emptyProvider })
    try {
      const unconfirmedSend = await svc.command('send', { sessionId: ref1.id, requestId: asRequestId('fr-send-empty'), content: 'x' })
      expect(unconfirmedSend.status).toBe('rejected')
      expect(unconfirmedSend.error?.code).toBe('UNAVAILABLE')
      expect((await svc.query('get', { sessionId: ref1.id })).ref.id).toBe(ref1.id)
      const hist = await svc.query('history', { sessionId: ref1.id })
      expect(hist.items).toHaveLength(1)
      expect(hist.items[0]?.content).toBe('preserved history')
      expect(execCalls).toBe(0)
    } finally {
      d3()
      h1.dispose?.()
      svc.dispose()
    }
  })

  it('uses payload sessionRef for session.observed and request.* filtering and delivery-time authorization', async () => {
    const svc = createSessionService()
    const base = createFakeProviderHarness({ id: 'fake:ev-auth' })
    const pid = base.provider.describe().id
    let emitFn: ((ev: RuntimeEventV1) => void) | null = null
    const wrapped: RuntimeProviderV1 = {
      ...base.provider,
      subscribe: fn => {
        emitFn = fn
        const baseDisp = base.provider.subscribe(fn)
        return () => {
          emitFn = null
          baseDisp()
        }
      },
    }
    const dProv = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: wrapped.describe().supportedCapabilities, implementation: wrapped })
    const detachOrg = svc.attachAuthorityAdapter({
      // Allow owner everything; allow 'list-only' only 'list' (provider-wide events) and deny 'get' (session-scoped).
      authorize: (caller, op) =>
        caller.isOwner || (caller.callerId === 'list-only' && op === 'list') ? { allowed: true } : { allowed: false },
    })

    const listOnly = svc.asCaller({ callerId: 'list-only', isOwner: false })
    const listOnlyEvents: RuntimeEventV1[] = []
    const ownerFilteredEvents: RuntimeEventV1[] = []
    const targetRef = makeSessionRef(pid, asNativeSessionId('payload-only-sess'))
    const dListSub = listOnly.subscribe({}, ev => listOnlyEvents.push(ev))
    const dOwnerSub = svc.subscribe({ sessionId: targetRef.id }, ev => ownerFilteredEvents.push(ev))

    try {
      const now = nowIsoTimestamp()
      const obs: SessionObservation = {
        ref: targetRef,
        lifecycle: 'live',
        ownership: 'managed',
        activity: 'idle',
        connectivity: 'connected',
        pendingRequests: [],
        observedAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        generation: 1,
      }
      const req: PendingRequest = {
        nativeRequestId: 'nr-payload-1',
        sessionRef: targetRef,
        kind: 'approval',
        status: 'pending',
        actionDigest: 'sha256:p1',
        summary: 'Approval without envelope sessionRef',
        generation: 1,
        createdAt: now,
      }
      const emit = emitFn as ((ev: RuntimeEventV1) => void) | null
      // Deliberately omit optional envelope `sessionRef` on all three payload-bearing variants.
      emit?.({ kind: 'session.observed', providerInstanceId: pid, generation: 1, sequence: 1, occurredAt: now, source: 'native-event', confidence: 'authoritative', observation: obs })
      emit?.({ kind: 'request.opened', providerInstanceId: pid, generation: 1, sequence: 2, occurredAt: now, source: 'native-event', confidence: 'authoritative', request: req })
      emit?.({ kind: 'request.updated', providerInstanceId: pid, generation: 1, sequence: 3, occurredAt: now, source: 'native-event', confidence: 'authoritative', request: req })
      emit?.({ kind: 'provider.connectivity', providerInstanceId: pid, generation: 1, sequence: 4, occurredAt: now, source: 'native-event', confidence: 'authoritative', connectivity: 'disconnected' })

      // list-only caller must receive ONLY the provider-wide connectivity event.
      expect(listOnlyEvents.map(e => e.kind)).toEqual(['provider.connectivity'])
      // Owner subscribed with { sessionId: targetRef.id } must receive all 3 payload-referenced events.
      expect(ownerFilteredEvents.map(e => e.kind)).toEqual(['session.observed', 'request.opened', 'request.updated'])
    } finally {
      dListSub()
      dOwnerSub()
      detachOrg()
      dProv()
      base.dispose?.()
      svc.dispose()
    }
  })
})
