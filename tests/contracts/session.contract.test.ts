/**
 * Contract tests for `@conductable/session` (`AccessServiceV1`, `SessionRegistryV1`, `SessionClientV1`,
 * and Cordis plugin activation). Uses the test-only fake provider; real-host integration is M3.
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY, type AccessServiceV1 } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, isConductableErrorV1, nowIsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import {
  SESSION_SERVICE_KEY,
  asProviderInstanceId,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionRegistryV1,
} from '../../packages/api-v1/src/session/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import { createAccessService, createSessionRegistry } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

async function makeOwnerSessionSetup() {
  const access = createAccessService()
  const registry = createSessionRegistry()
  const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
  const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
  if (!auth.ok) throw new TypeError('expected owner authentication to succeed')
  return {
    access,
    registry,
    client: auth.value.session,
    dispose: () => {
      dView()
      registry.dispose()
      access.dispose()
    },
  }
}

describe('Session bound-view contract (ADR-0007 baseline)', () => {
  it('activates as a Cordis plugin providing both conductableAccessV1 and conductableSessionV1', async () => {
    const ctx = new Context()
    const fork = ctx.plugin(sessionPlugin, { dbPath: ':memory:' })
    await fork.await()
    try {
      const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
      const session = ctx.get(SESSION_SERVICE_KEY) as SessionRegistryV1 | undefined
      expect(access?.apiVersion).toBe('1.0.0')
      expect(session?.apiVersion).toBe('1.0.0')
    } finally {
      fork.dispose()
    }
    expect(ctx.get(ACCESS_SERVICE_KEY)).toBeUndefined()
    expect(ctx.get(SESSION_SERVICE_KEY)).toBeUndefined()
  })

  it('registers provider, runs create/get/list/send/detach/resume/commandStatus, and filters events', async () => {
    const { registry, client, dispose } = await makeOwnerSessionSetup()
    const harness = createFakeProviderHarness({ id: 'fake:s1' })
    const dProv = registry.register('provider', {
      id: harness.provider.describe().id,
      apiRange: '^1.0.0',
      capabilities: harness.provider.describe().supportedCapabilities,
      implementation: harness.provider,
    })
    const received: RuntimeEventV1[] = []
    const dSub = client.subscribe({ kinds: ['command.settled'] }, ev => received.push(ev))

    try {
      const created = await client.command('create', {
        providerInstanceId: harness.provider.describe().id,
        requestId: asRequestId('s-create-1'),
        title: 'hello',
      })
      expect(created.ok).toBe(true)
      if (!created.ok || !created.value.sessionId) throw new TypeError('expected created sessionId')
      const sessionId = created.value.sessionId

      const got = await client.query('get', { sessionId })
      expect(got.ok && got.value.title === 'hello').toBe(true)

      const page1 = await client.query('list', { limit: 1 })
      expect(page1.ok && page1.value.items.length === 1 && page1.value.total === 1).toBe(true)

      const sendRes = await client.command('send', { sessionId, requestId: asRequestId('s-send-1'), content: 'ping' })
      expect(sendRes.ok && sendRes.value.state === 'completed').toBe(true)

      // Allow async authorized broadcast microtask to deliver.
      await Promise.resolve()
      await Promise.resolve()
      expect(received.some(e => e.kind === 'command.settled' && e.requestId === 's-send-1')).toBe(true)

      const st = await client.query('commandStatus', { requestId: asRequestId('s-send-1') })
      expect(st.ok && st.value.state === 'completed').toBe(true)

      const det = await client.command('detach', { sessionId, requestId: asRequestId('s-det-1') })
      expect(det.ok).toBe(true)
      const res = await client.command('resume', { sessionId, requestId: asRequestId('s-res-1') })
      expect(res.ok).toBe(true)
    } finally {
      dSub()
      dProv()
      harness.dispose?.()
      dispose()
    }
  })

  it('enforces ledger replay and IN_DOUBT without blindly re-sending on transport throw', async () => {
    const { registry, client, dispose } = await makeOwnerSessionSetup()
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
    const dProv = registry.register('provider', {
      id: flakyProvider.describe().id,
      apiRange: '^1.0.0',
      capabilities: flakyProvider.describe().supportedCapabilities,
      implementation: flakyProvider,
    })

    try {
      const created = await client.command('create', {
        providerInstanceId: flakyProvider.describe().id,
        requestId: asRequestId('indoubt-create'),
      })
      if (!created.ok || !created.value.sessionId) throw new TypeError('expected sessionId')
      const sessionId = created.value.sessionId

      const r1 = await client.command('send', { sessionId, requestId: asRequestId('indoubt-send'), content: 'hi' })
      expect(r1.ok && r1.value.state === 'in-doubt' && r1.value.error?.code === 'IN_DOUBT').toBe(true)

      const r2 = await client.command('send', { sessionId, requestId: asRequestId('indoubt-send'), content: 'hi' })
      expect(r2.ok && r2.value.replayed && r2.value.state === 'in-doubt').toBe(true)
      expect(sendCalls).toBe(1)
    } finally {
      dProv()
      base.dispose?.()
      dispose()
    }
  })

  it('rejects incompatible provider apiRange and duplicate registrations with ConductableErrorV1', async () => {
    const { registry, dispose } = await makeOwnerSessionSetup()
    const harness = createFakeProviderHarness({ id: 'fake:neg' })
    const pid = harness.provider.describe().id
    try {
      let caughtRange: unknown
      try {
        registry.register('provider', { id: pid, apiRange: '^2.0.0', capabilities: ['session.create'], implementation: harness.provider })
      } catch (err) {
        caughtRange = err
      }
      expect(isConductableErrorV1(caughtRange) && caughtRange.code === 'UNSUPPORTED').toBe(true)

      const d1 = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: ['session.create'], implementation: harness.provider })
      let caughtDup: unknown
      try {
        registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: ['session.create'], implementation: harness.provider })
      } catch (err) {
        caughtDup = err
      } finally {
        d1()
      }
      expect(isConductableErrorV1(caughtDup) && caughtDup.code === 'CONFLICT').toBe(true)
    } finally {
      harness.dispose?.()
      dispose()
    }
  })

  it('triggers snapshot reconcile on event sequence gaps and drops duplicate/stale events', async () => {
    const { registry, client, dispose } = await makeOwnerSessionSetup()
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
    const dSub = client.subscribe({ providerInstanceId: pid }, ev => received.push(ev.sequence))
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: [], implementation: stub })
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
      await Promise.resolve()

      expect(received).toEqual([1, 5])
      expect(discoverCalls).toBeGreaterThan(initialDiscover)
    } finally {
      dSub()
      dProv()
      dispose()
    }
  })
})
