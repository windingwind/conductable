/**
 * Contract tests for `@conductable/session` (`SessionServiceV1` + Cordis plugin entry).
 * Uses the test-only fake provider for deterministic verification; real-host integration belongs to M3.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  isConductableErrorV1,
  nowIsoTimestamp,
} from '../../packages/api-v1/src/common/index.js'
import {
  SESSION_SERVICE_KEY,
  asProviderInstanceId,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionServiceV1,
} from '../../packages/api-v1/src/session/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import { createSessionService } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

describe('SessionServiceV1 contract (M2)', () => {
  it('activates as a Cordis plugin providing conductableSessionV1', async () => {
    const ctx = new Context()
    const fork = ctx.plugin(sessionPlugin)
    await fork.await()
    try {
      const svc = ctx.get(SESSION_SERVICE_KEY) as SessionServiceV1 | undefined
      expect(svc).toBeDefined()
      expect(svc?.apiVersion).toBe('1.0.0')
    } finally {
      fork.dispose()
    }
    expect(ctx.get(SESSION_SERVICE_KEY)).toBeUndefined()
  })

  it('registers provider, runs create/get/list/send/detach/resume, and filters subscribed events', async () => {
    const svc = createSessionService()
    const harness = createFakeProviderHarness({ id: 'fake:s1' })
    const disposeProvider = svc.register('provider', {
      id: harness.provider.describe().id,
      apiRange: '^1.0.0',
      capabilities: harness.provider.describe().supportedCapabilities,
      implementation: harness.provider,
    })

    const received: RuntimeEventV1[] = []
    const disposeSub = svc.subscribe({ kinds: ['command.settled'] }, ev => received.push(ev))

    try {
      const createReceipt = await svc.command('create', {
        providerInstanceId: harness.provider.describe().id,
        requestId: asRequestId('s-create-1'),
        title: 'hello',
      })
      expect(createReceipt.status).toBe('accepted')
      const sessionId = createReceipt.data?.sessionRef.id
      if (!sessionId) throw new TypeError('expected sessionRef.id')

      const got = await svc.query('get', { sessionId })
      expect(got.title).toBe('hello')

      const page1 = await svc.query('list', { limit: 1 })
      expect(page1.items).toHaveLength(1)
      expect(page1.total).toBe(1)

      const sendReceipt = await svc.command('send', {
        sessionId,
        requestId: asRequestId('s-send-1'),
        content: 'ping',
      })
      expect(sendReceipt.status).toBe('accepted')
      expect(received.some(e => e.kind === 'command.settled' && e.requestId === 's-send-1')).toBe(true)

      const status = await svc.query('commandStatus', { requestId: asRequestId('s-send-1') })
      expect(status.state).toBe('completed')

      const det = await svc.command('detach', { sessionId, requestId: asRequestId('s-det-1') })
      expect(det.status).toBe('accepted')
      const res = await svc.command('resume', { sessionId, requestId: asRequestId('s-res-1') })
      expect(res.status).toBe('accepted')
    } finally {
      disposeSub()
      disposeProvider()
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('enforces ledger idempotency and IN_DOUBT without blindly re-sending', async () => {
    const svc = createSessionService()
    const base = createFakeProviderHarness({ id: 'fake:indoubt' })
    let sendCalls = 0
    const flakyProvider: RuntimeProviderV1 = {
      ...base.provider,
      execute: async (ref, cmd) => {
        if (cmd.kind === 'send') {
          sendCalls += 1
          throw new TypeError('transport dropped mid-send')
        }
        return base.provider.execute(ref, cmd)
      },
    }
    const disposeProvider = svc.register('provider', {
      id: flakyProvider.describe().id,
      apiRange: '^1.0.0',
      capabilities: flakyProvider.describe().supportedCapabilities,
      implementation: flakyProvider,
    })

    try {
      const created = await svc.command('create', {
        providerInstanceId: flakyProvider.describe().id,
        requestId: asRequestId('indoubt-create'),
      })
      const sessionId = created.data?.sessionRef.id
      if (!sessionId) throw new TypeError('expected sessionRef.id')

      const r1 = await svc.command('send', { sessionId, requestId: asRequestId('indoubt-send'), content: 'hi' })
      expect(r1.status).toBe('in-doubt')
      expect(r1.error?.code).toBe('IN_DOUBT')

      // Retrying the same requestId returns IN_DOUBT without re-dispatching.
      const r2 = await svc.command('send', { sessionId, requestId: asRequestId('indoubt-send'), content: 'hi' })
      expect(r2.status).toBe('in-doubt')
      expect(sendCalls).toBe(1)

      const st = await svc.query('commandStatus', { requestId: asRequestId('indoubt-send') })
      expect(st.state).toBe('in-doubt')
    } finally {
      disposeProvider()
      base.dispose?.()
      svc.dispose()
    }
  })

  it('fences provider reload, preserves sessions/ledger, expires stale pending requests, and reconciles', async () => {
    const svc = createSessionService()
    const harness = createFakeProviderHarness({ id: 'fake:reload' })
    const pid = harness.provider.describe().id

    const dispose1 = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: harness.provider.describe().supportedCapabilities,
      implementation: harness.provider,
    })

    try {
      const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('rel-create') })
      const ref = created.data?.sessionRef
      if (!ref) throw new TypeError('expected sessionRef')
      const pending = await harness.triggerPendingRequest(ref)

      // Unload provider: commands fail UNAVAILABLE, but session and ledger remain intact.
      dispose1()
      const whileDown = await svc.command('send', { sessionId: ref.id, requestId: asRequestId('rel-down'), content: 'x' })
      expect(whileDown.status).toBe('rejected')
      expect(whileDown.error?.code).toBe('UNAVAILABLE')
      expect((await svc.query('get', { sessionId: ref.id })).ref.id).toBe(ref.id)
      expect((await svc.query('commandStatus', { requestId: asRequestId('rel-create') })).receiptStatus).toBe('accepted')

      // Re-register a restarted provider instance whose discover() has no live volatile pending requests.
      const restartedProvider: RuntimeProviderV1 = {
        ...harness.provider,
        discover: async q => {
          const page = await harness.provider.discover(q)
          return { ...page, items: page.items.map(obs => ({ ...obs, pendingRequests: [] })) }
        },
      }
      const dispose2 = svc.register('provider', {
        id: pid,
        apiRange: '^1.0.0',
        capabilities: restartedProvider.describe().supportedCapabilities,
        implementation: restartedProvider,
      })
      try {
        const staleResolve = await svc.command('resolveRequest', {
          sessionId: ref.id,
          requestId: asRequestId('rel-stale-approve'),
          nativeRequestId: pending.nativeRequestId,
          actionDigest: pending.actionDigest,
          generation: pending.generation,
          decision: { action: 'approve' },
        })
        expect(staleResolve.status).toBe('rejected')
        expect(staleResolve.error?.code).toBe('EXPIRED')
      } finally {
        dispose2()
      }
    } finally {
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('enforces observed ownership, pending request digest binding, and fail-closed authority adapter', async () => {
    const svc = createSessionService()
    const harness = createFakeProviderHarness({ id: 'fake:auth' })
    const pid = harness.provider.describe().id
    const disposeProvider = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: harness.provider.describe().supportedCapabilities,
      implementation: harness.provider,
    })

    try {
      const observedRef = await harness.seedObservedSession()
      await svc.reconcileProvider(pid)

      const obsSend = await svc.command('send', {
        sessionId: observedRef.id,
        requestId: asRequestId('obs-send'),
        content: 'blocked',
      })
      expect(obsSend.status).toBe('rejected')
      expect(obsSend.error?.code).toBe('FORBIDDEN')

      const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('auth-create') })
      const ref = created.data?.sessionRef
      if (!ref) throw new TypeError('expected sessionRef')
      const pending = await harness.triggerPendingRequest(ref)

      const badDigest = await svc.command('resolveRequest', {
        sessionId: ref.id,
        requestId: asRequestId('auth-bad-digest'),
        nativeRequestId: pending.nativeRequestId,
        actionDigest: 'sha256:wrong',
        generation: pending.generation,
        decision: { action: 'approve' },
      })
      expect(badDigest.status).toBe('rejected')
      expect(badDigest.error?.code).toBe('CONFLICT')

      // Standalone denies non-owner caller; attaching org adapter permits; detaching fails closed.
      const nonOwner = svc.asCaller({ callerId: 'agent-1', isOwner: false })
      const deniedStandalone = await nonOwner.command('send', {
        sessionId: ref.id,
        requestId: asRequestId('auth-no-1'),
        content: 'hi',
      })
      expect(deniedStandalone.status).toBe('rejected')
      expect(deniedStandalone.error?.code).toBe('FORBIDDEN')

      const detachAdapter = svc.attachAuthorityAdapter({
        authorize: (caller, op) => (caller.callerId === 'agent-1' && op === 'send' ? { allowed: true } : { allowed: false }),
      })
      const allowedByOrg = await nonOwner.command('send', {
        sessionId: ref.id,
        requestId: asRequestId('auth-org-ok'),
        content: 'hi',
      })
      expect(allowedByOrg.status).toBe('accepted')

      detachAdapter()
      const deniedAfterDetach = await nonOwner.command('send', {
        sessionId: ref.id,
        requestId: asRequestId('auth-org-gone'),
        content: 'hi',
      })
      expect(deniedAfterDetach.status).toBe('rejected')
      expect(deniedAfterDetach.error?.code).toBe('FORBIDDEN')
    } finally {
      disposeProvider()
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('rejects incompatible provider apiRange and duplicate registrations with typed errors', () => {
    const svc = createSessionService()
    const harness = createFakeProviderHarness({ id: 'fake:neg' })
    const pid = harness.provider.describe().id

    try {
      let caughtRange: unknown
      try {
        svc.register('provider', {
          id: pid,
          apiRange: '^2.0.0',
          capabilities: ['session.create'],
          implementation: harness.provider,
        })
      } catch (err) {
        caughtRange = err
      }
      expect(isConductableErrorV1(caughtRange) && caughtRange.code === 'UNSUPPORTED').toBe(true)

      const dispose = svc.register('provider', {
        id: pid,
        apiRange: '^1.0.0',
        capabilities: ['session.create'],
        implementation: harness.provider,
      })
      let caughtDup: unknown
      try {
        svc.register('provider', {
          id: pid,
          apiRange: '^1.0.0',
          capabilities: ['session.create'],
          implementation: harness.provider,
        })
      } catch (err) {
        caughtDup = err
      } finally {
        dispose()
      }
      expect(isConductableErrorV1(caughtDup) && caughtDup.code === 'CONFLICT').toBe(true)
    } finally {
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('triggers snapshot reconcile on event sequence gaps and drops duplicate/stale events', async () => {
    const svc = createSessionService()
    const pid = asProviderInstanceId('fake:gap')
    let discoverCalls = 0
    let emitRef: ((ev: RuntimeEventV1) => void) | null = null
    const stub: RuntimeProviderV1 = {
      describe: () => ({ id: pid, harness: 'stub', displayName: 'Stub', version: '0.0.0', supportedCapabilities: [] }),
      discover: async () => {
        discoverCalls += 1
        return { items: [] }
      },
      snapshot: async () => { throw new TypeError('unused') },
      capabilities: async () => ({ providerInstanceId: pid, capabilities: {}, observedAt: nowIsoTimestamp() }),
      create: async () => { throw new TypeError('unused') },
      execute: async () => { throw new TypeError('unused') },
      subscribe: fn => {
        emitRef = fn
        return () => { emitRef = null }
      },
    }

    const received: number[] = []
    const disposeSub = svc.subscribe({ providerInstanceId: pid }, ev => received.push(ev.sequence))
    const disposeProv = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: [], implementation: stub })
    try {
      await Promise.resolve()
      const initialDiscover = discoverCalls
      const base = {
        kind: 'provider.connectivity' as const,
        providerInstanceId: pid,
        occurredAt: nowIsoTimestamp(),
        source: 'native-event' as const,
        confidence: 'authoritative' as const,
        connectivity: 'disconnected' as const,
      }
      const emit = emitRef as ((ev: RuntimeEventV1) => void) | null
      emit?.({ ...base, generation: 1, sequence: 1 })
      emit?.({ ...base, generation: 1, sequence: 1 }) // duplicate -> dropped
      emit?.({ ...base, generation: 0, sequence: 2 }) // stale generation -> dropped
      emit?.({ ...base, generation: 1, sequence: 5 }) // gap -> applied + triggers discover
      await Promise.resolve()

      expect(received).toEqual([1, 5])
      expect(discoverCalls).toBeGreaterThan(initialDiscover)
    } finally {
      disposeSub()
      disposeProv()
      svc.dispose()
    }
  })
})
