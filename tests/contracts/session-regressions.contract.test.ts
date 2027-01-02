/**
 * Security, reload, and audit (M3, M4, m1) contract regressions for `@conductable/session`
 * migrated to the `AccessServiceV1` + `SessionRegistryV1` + `SessionClientV1` baseline.
 */
import { describe, expect, it } from 'vitest'
import type { AuthorityAdapterV1, IngressId } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, conductableError, fail, ok, toIsoTimestamp, type Disposer, type IsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import type { BindingId, EndpointRef, ParticipantId } from '../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  makeSessionRef,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionClientV1,
  type SessionObservation,
} from '../../packages/api-v1/src/session/index.js'
import { createAccessService, createSessionRegistry } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

const INGRESS = 'agent-tools' as IngressId
const BIND_A = 'bind-a' as BindingId
const PART_A = 'part-a' as ParticipantId
const EP_A = 'ep-a' as EndpointRef

function createHarness(clock?: () => IsoTimestamp) {
  const access = createAccessService()
  const registry = createSessionRegistry(clock ? { clock } : {})
  const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
  return {
    access,
    registry,
    async ownerClient(): Promise<SessionClientV1> {
      const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      if (!auth.ok) throw new TypeError('expected owner auth')
      return auth.value.session
    },
    dispose() {
      dView()
      registry.dispose()
      access.dispose()
    },
  }
}

function wrapEmitter(base: RuntimeProviderV1): { provider: RuntimeProviderV1; emit(ev: RuntimeEventV1): void } {
  const listeners = new Set<(ev: RuntimeEventV1) => void>()
  const provider: RuntimeProviderV1 = {
    ...base,
    subscribe(listener): Disposer {
      listeners.add(listener)
      const inner = base.subscribe(listener)
      return () => {
        listeners.delete(listener)
        inner()
      }
    },
  }
  return {
    provider,
    emit(ev: RuntimeEventV1): void {
      for (const l of listeners) l(ev)
    },
  }
}

function makeObs(pid: RuntimeProviderV1['describe'] extends () => infer D ? D extends { id: infer I } ? I : never : never, native: string, nowMs: number): SessionObservation {
  return {
    ref: makeSessionRef(pid, asNativeSessionId(native)),
    ownership: 'observed',
    lifecycle: 'live',
    activity: 'idle',
    connectivity: 'connected',
    pendingRequests: [],
    observedAt: toIsoTimestamp(nowMs),
    source: 'snapshot',
    confidence: 'authoritative',
    generation: 1,
  }
}

describe('Session security, reload, and audit regressions (M3, M4, m1)', () => {
  it('rejects caller-supplied kind override and expired pending requests via injected clock', async () => {
    let nowMs = 1_700_000_000_000
    const env = createHarness(() => toIsoTimestamp(nowMs))
    const client = await env.ownerClient()
    const h = createFakeProviderHarness({ id: 'fake:sec' })
    const wrapped = wrapEmitter(h.provider)
    const pid = wrapped.provider.describe().id
    const dProv = env.registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: wrapped.provider.describe().supportedCapabilities, implementation: wrapped.provider })

    try {
      const created = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('sec-c1') })
      if (!created.ok || !created.value.sessionId) throw new TypeError('expected created')
      const sid = created.value.sessionId

      // Forged kind field on send input -> INVALID.
      const forged = await client.command('send', {
        sessionId: sid,
        requestId: asRequestId('sec-forged'),
        content: 'hi',
        kind: 'interrupt',
      } as unknown as { sessionId: typeof sid; requestId: ReturnType<typeof asRequestId>; content: string })
      expect(!forged.ok && forged.error.code === 'INVALID').toBe(true)

      // Open a pending request with short expiry, advance clock, and assert EXPIRED before dispatch.
      const obs = await client.query('get', { sessionId: sid })
      if (!obs.ok) throw new TypeError('expected obs')
      wrapped.emit({
        kind: 'request.opened',
        providerInstanceId: pid,
        generation: 1,
        sequence: 90,
        occurredAt: toIsoTimestamp(nowMs),
        source: 'native-event',
        confidence: 'authoritative',
        request: {
          nativeRequestId: 'nr-exp',
          sessionRef: obs.value.ref,
          kind: 'approval',
          status: 'pending',
          summary: 'approve?',
          createdAt: toIsoTimestamp(nowMs),
          expiresAt: toIsoTimestamp(nowMs + 1000),
          actionDigest: 'sha256:test',
          generation: 1,
        },
      })
      nowMs += 2000
      const expired = await client.command('resolveRequest', {
        sessionId: sid,
        requestId: asRequestId('sec-exp'),
        nativeRequestId: 'nr-exp',
        actionDigest: 'sha256:test',
        generation: 1,
        decision: { action: 'approve' },
      })
      expect(!expired.ok && expired.error.code === 'EXPIRED').toBe(true)
    } finally {
      dProv()
      h.dispose?.()
      env.dispose()
    }
  })

  it('isolates throwing subscribers (m1) and drops spoofed cross-provider events and cross-session settlements (M3)', async () => {
    const env = createHarness()
    const client = await env.ownerClient()
    const hA = createFakeProviderHarness({ id: 'fake:m3-a' })
    const hB = createFakeProviderHarness({ id: 'fake:m3-b' })
    const wA = wrapEmitter(hA.provider)
    const wB = wrapEmitter(hB.provider)
    const pidA = wA.provider.describe().id
    const pidB = wB.provider.describe().id
    const dA = env.registry.register('provider', { id: pidA, apiRange: '^1.0.0', capabilities: wA.provider.describe().supportedCapabilities, implementation: wA.provider })
    const dB = env.registry.register('provider', { id: pidB, apiRange: '^1.0.0', capabilities: wB.provider.describe().supportedCapabilities, implementation: wB.provider })

    try {
      const received: string[] = []
      const dSub1 = client.subscribe({}, () => { throw new Error('boom') })
      const dSub2 = client.subscribe({}, ev => { received.push(ev.kind) })

      const c1 = await client.command('create', { providerInstanceId: pidA, requestId: asRequestId('m3-c1') })
      const c2 = await client.command('create', { providerInstanceId: pidA, requestId: asRequestId('m3-c2') })
      if (!c1.ok || !c1.value.sessionId || !c2.ok || !c2.value.sessionId) throw new TypeError('expected creates')
      expect(received.length).toBeGreaterThan(0)
      dSub1()
      dSub2()

      // Spoofed event from provider B claiming providerInstanceId A is dropped.
      const spoofObs = makeObs(pidA, 'spoofed', Date.now())
      wB.emit({
        kind: 'session.observed',
        providerInstanceId: pidA,
        generation: 1,
        sequence: 50,
        occurredAt: toIsoTimestamp(Date.now()),
        source: 'native-event',
        confidence: 'authoritative',
        observation: spoofObs,
      })
      const spoofed = await client.query('get', { sessionId: spoofObs.ref.id })
      expect(!spoofed.ok && spoofed.error.code === 'NOT_FOUND').toBe(true)

      // Unknown correlationId settlement and cross-session settlement are ignored.
      const settledSpy: RuntimeEventV1[] = []
      const dSub3 = client.subscribe({}, ev => settledSpy.push(ev))
      wA.emit({
        kind: 'command.settled',
        providerInstanceId: pidA,
        generation: 1,
        sequence: 91,
        occurredAt: toIsoTimestamp(Date.now()),
        source: 'native-event',
        confidence: 'authoritative',
        requestId: asRequestId('unknown-corr'),
        outcome: 'completed',
      })
      wA.emit({
        kind: 'command.settled',
        providerInstanceId: pidA,
        generation: 1,
        sequence: 92,
        occurredAt: toIsoTimestamp(Date.now()),
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: makeSessionRef(pidA, asNativeSessionId('n2')),
        requestId: asRequestId('still-unknown'),
        outcome: 'completed',
      })
      expect(settledSpy).toHaveLength(0)
      dSub3()
    } finally {
      dA()
      dB()
      hA.dispose?.()
      hB.dispose?.()
      env.dispose()
    }
  })

  it('discards superseded discovery scan A when resyncRequired starts and completes scan B (M4)', async () => {
    const env = createHarness()
    const client = await env.ownerClient()
    const h = createFakeProviderHarness({ id: 'fake:m4-scan' })
    const pid = h.provider.describe().id
    const obsOld = makeObs(pid, 'old-s', Date.now())
    const obsNew = makeObs(pid, 'new-s', Date.now())

    let releaseScanA: (() => void) | null = null
    let scanCount = 0
    const custom: RuntimeProviderV1 = {
      ...h.provider,
      discover: async () => {
        scanCount += 1
        if (scanCount === 1) {
          await new Promise<void>(r => { releaseScanA = r })
          return { items: [obsOld] }
        }
        return { items: [obsNew] }
      },
    }
    const wrapped = wrapEmitter(custom)
    const dProv = env.registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: wrapped.provider.describe().supportedCapabilities, implementation: wrapped.provider })

    try {
      wrapped.emit({
        kind: 'provider.resyncRequired',
        providerInstanceId: pid,
        generation: 1,
        sequence: 1,
        occurredAt: toIsoTimestamp(Date.now()),
        source: 'native-event',
        confidence: 'authoritative',
        reason: 'gap',
      })
      await new Promise(r => setTimeout(r, 15))
      const triggerA = releaseScanA as (() => void) | null
      triggerA?.()
      await new Promise(r => setTimeout(r, 15))

      const listed = await client.query('list', {})
      expect(listed.ok).toBe(true)
      if (!listed.ok) throw new TypeError('expected list ok')
      const ids = listed.value.items.map(s => s.ref.id)
      expect(ids).toContain(obsNew.ref.id)
      expect(ids).not.toContain(obsOld.ref.id)
    } finally {
      dProv()
      h.dispose?.()
      env.dispose()
    }
  })

  it('keeps writes UNAVAILABLE when reload discover fails while preserving retained record for reads (M4)', async () => {
    const env = createHarness()
    const client = await env.ownerClient()
    const h = createFakeProviderHarness({ id: 'fake:m4-fail' })
    const pid = h.provider.describe().id
    const d1 = env.registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: h.provider.describe().supportedCapabilities, implementation: h.provider })
    const c = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('m4-c1') })
    if (!c.ok || !c.value.sessionId) throw new TypeError('expected create')
    const sid = c.value.sessionId
    d1()

    const failingProv: RuntimeProviderV1 = {
      ...h.provider,
      discover: async () => { throw conductableError('UNAVAILABLE', 'backend down') },
    }
    const d2 = env.registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: failingProv.describe().supportedCapabilities, implementation: failingProv })
    try {
      await env.registry.reconcileProvider(pid).catch(() => undefined)
      const writeRes = await client.command('send', { sessionId: sid, requestId: asRequestId('m4-s1'), content: 'blocked' })
      expect(!writeRes.ok && writeRes.error.code === 'UNAVAILABLE').toBe(true)
      const readRes = await client.query('get', { sessionId: sid })
      expect(readRes.ok && readRes.value.ref.id === sid).toBe(true)
    } finally {
      d2()
      h.dispose?.()
      env.dispose()
    }
  })

  it('enforces payload-ref filtering and delivery-time authorization on session events without envelope sessionRef', async () => {
    const env = createHarness()
    let allowTarget: string | null = null
    const authority: AuthorityAdapterV1 = {
      resolveBinding: async () => ok({ bindingId: BIND_A, participantId: PART_A, epoch: 1 }),
      isBindingActive: () => true,
      ownerParticipant: () => undefined,
      authorize: async (_p, op) => {
        if (op.action === 'session.get' && op.resourceRef === allowTarget) return ok(undefined)
        return fail(conductableError('FORBIDDEN', 'denied'))
      },
      onBindingInvalidated: () => () => undefined,
    }
    const dAuth = env.access.register('authority', authority)
    const dIng = env.access.register('ingress', {
      id: INGRESS,
      accepts: ['endpointBinding'],
      verify: async () => ({ endpointRef: EP_A, epoch: 1 }),
    })

    const h = createFakeProviderHarness({ id: 'fake:ev-auth' })
    const wrapped = wrapEmitter(h.provider)
    const pid = wrapped.provider.describe().id
    const dProv = env.registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: wrapped.provider.describe().supportedCapabilities, implementation: wrapped.provider })

    try {
      const authA = await env.access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token: 'tok' })
      if (!authA.ok) throw new TypeError('expected auth')
      const clientA = authA.value.session
      const allowedObs = makeObs(pid, 'ok-1', Date.now())
      const deniedObs = makeObs(pid, 'no-1', Date.now())
      allowTarget = allowedObs.ref.id

      const seen: string[] = []
      const dSub = clientA.subscribe({}, ev => {
        if (ev.kind === 'session.observed') seen.push(ev.observation.ref.id)
      })
      wrapped.emit({
        kind: 'session.observed',
        providerInstanceId: pid,
        generation: 1,
        sequence: 10,
        occurredAt: toIsoTimestamp(Date.now()),
        source: 'native-event',
        confidence: 'authoritative',
        observation: deniedObs,
      })
      wrapped.emit({
        kind: 'session.observed',
        providerInstanceId: pid,
        generation: 1,
        sequence: 11,
        occurredAt: toIsoTimestamp(Date.now()),
        source: 'native-event',
        confidence: 'authoritative',
        observation: allowedObs,
      })
      await new Promise(r => setTimeout(r, 15))
      expect(seen).toEqual([allowedObs.ref.id])
      dSub()
    } finally {
      dProv()
      dIng()
      dAuth()
      h.dispose?.()
      env.dispose()
    }
  })

  it('rejects non-array and invalid list query filters with INVALID from JS callers (P9)', async () => {
    const env = createHarness()
    const client = await env.ownerClient()
    try {
      const scalarLifecycle = await client.query('list', { lifecycle: 'live' } as unknown as Record<string, never>)
      expect(!scalarLifecycle.ok && scalarLifecycle.error.code === 'INVALID').toBe(true)

      const scalarOwnership = await client.query('list', { ownership: 'managed' } as unknown as Record<string, never>)
      expect(!scalarOwnership.ok && scalarOwnership.error.code === 'INVALID').toBe(true)

      const badLifecycleVal = await client.query('list', { lifecycle: ['not-a-lifecycle'] } as unknown as Record<string, never>)
      expect(!badLifecycleVal.ok && badLifecycleVal.error.code === 'INVALID').toBe(true)

      const emptyProvider = await client.query('list', { providerInstanceId: '' } as unknown as Record<string, never>)
      expect(!emptyProvider.ok && emptyProvider.error.code === 'INVALID').toBe(true)

      const valid = await client.query('list', { lifecycle: ['live'], ownership: ['managed'] })
      expect(valid.ok && valid.value.total === 0).toBe(true)
    } finally {
      env.dispose()
    }
  })
})
