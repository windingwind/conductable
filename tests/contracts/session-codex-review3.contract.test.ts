/**
 * Regression tests for dsh-codex-review3 Majors 1-5 on PR #15, driving every repro through
 * the real `AccessServiceV1` + `SessionRegistryV1` + `SessionClientV1` entry points.
 */
import { describe, expect, it } from 'vitest'
import type { AuthorityAdapterV1, IngressId } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, conductableError, ok, toIsoTimestamp, type Disposer } from '../../packages/api-v1/src/common/index.js'
import type { BindingId, EndpointRef, ParticipantId } from '../../packages/api-v1/src/organization/index.js'
import {
  asNativeSessionId,
  createResolvedToolAttachment,
  makeSessionRef,
  type CapabilityProfileRef,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionClientV1,
  type SessionToolBindingV1,
  type ToolAttachmentRef,
  type ToolAttachmentResolverV1,
  type ToolsetRef,
} from '../../packages/api-v1/src/session/index.js'
import { createAccessService, createSessionRegistry } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

const INGRESS = 'agent-tools' as IngressId
const BIND_A = 'bind-a' as BindingId
const PART_A = 'part-a' as ParticipantId
const EP_A = 'ep-a' as EndpointRef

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

describe('PR #15 dsh-codex-review3 Majors 1-5 regressions', () => {
  it('Major 1 (M2): atomic reserve joins identical concurrent calls and returns CONFLICT on mismatched payloads after auth barrier', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })

    let barrierResolvers: Array<() => void> = []
    let notifyBarrier: (() => void) | null = null
    const waitForBarrier = async (count: number): Promise<void> => {
      while (barrierResolvers.length < count) {
        await new Promise<void>(r => { notifyBarrier = r })
      }
    }
    const releaseBarrier = (): void => {
      const fns = barrierResolvers
      barrierResolvers = []
      for (const fn of fns) fn()
    }
    const authority: AuthorityAdapterV1 = {
      resolveBinding: async () => ok({ bindingId: BIND_A, participantId: PART_A, epoch: 1 }),
      isBindingActive: () => true,
      ownerParticipant: () => undefined,
      authorize: async () => {
        await new Promise<void>(r => {
          barrierResolvers.push(r)
          const wake = notifyBarrier
          notifyBarrier = null
          wake?.()
        })
        return ok(undefined)
      },
      onBindingInvalidated: () => () => undefined,
    }
    const dAuth = access.register('authority', authority)
    const dIng = access.register('ingress', {
      id: INGRESS,
      accepts: ['endpointBinding'],
      verify: async () => ({ endpointRef: EP_A, epoch: 1 }),
    })

    const base = createFakeProviderHarness({ id: 'fake:m2-race' })
    const pid = base.provider.describe().id
    let createCalls = 0
    const prov: RuntimeProviderV1 = {
      ...base.provider,
      create: async (input, opts) => {
        createCalls += 1
        return base.provider.create(input, opts)
      },
    }
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov.describe().supportedCapabilities, implementation: prov })

    try {
      const auth = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token: 'tok' })
      if (!auth.ok) throw new TypeError('expected auth ok')
      const client = auth.value.session

      // Case A: Two identical create calls both miss history and block at authorize(), then release together.
      const p1 = client.command('create', { providerInstanceId: pid, requestId: asRequestId('race-same'), title: 'hello' })
      const p2 = client.command('create', { providerInstanceId: pid, requestId: asRequestId('race-same'), title: 'hello' })
      await waitForBarrier(2)
      expect(barrierResolvers).toHaveLength(2)
      releaseBarrier()
      const [r1, r2] = await Promise.all([p1, p2])
      expect(createCalls).toBe(1)
      expect(r1.ok && r2.ok).toBe(true)
      if (!r1.ok || !r2.ok) throw new TypeError('expected ok')
      expect([r1.value.replayed, r2.value.replayed].toSorted()).toEqual([false, true])

      // Case B: Two different-payload create calls with same requestId held at authorize() -> one succeeds, one CONFLICT.
      createCalls = 0
      const c1 = client.command('create', { providerInstanceId: pid, requestId: asRequestId('race-diff'), title: 'first' })
      const c2 = client.command('create', { providerInstanceId: pid, requestId: asRequestId('race-diff'), title: 'second' })
      await waitForBarrier(2)
      expect(barrierResolvers).toHaveLength(2)
      releaseBarrier()
      const [d1, d2] = await Promise.all([c1, c2])
      expect(createCalls).toBe(1)
      const okCount = [d1, d2].filter(r => r.ok).length
      const conflictCount = [d1, d2].filter(r => !r.ok && r.error.code === 'CONFLICT').length
      expect(okCount).toBe(1)
      expect(conflictCount).toBe(1)
    } finally {
      dProv()
      dIng()
      dAuth()
      dView()
      base.dispose?.()
      registry.dispose()
      access.dispose()
    }
  })

  it('Major 2 (M3): defers create-correlation settlement until ref matches and rejects contradictory terminal settlements', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    const base = createFakeProviderHarness({ id: 'fake:m3-create' })
    const pid = base.provider.describe().id
    const refA = makeSessionRef(pid, asNativeSessionId('sess-a'))
    let emitMismatch = true
    let seq = 10
    let emitter: ((ev: RuntimeEventV1) => void) | null = null

    const custom: RuntimeProviderV1 = {
      ...base.provider,
      create: async input => {
        const res = await base.provider.create(input)
        // Before returning session B, emit an early command.settled claiming session A (mismatch) or actual ref (match).
        const targetRef = emitMismatch ? refA : res.data?.sessionRef
        seq += 1
        emitter?.({
          kind: 'command.settled',
          providerInstanceId: pid,
          generation: 1,
          sequence: seq,
          occurredAt: toIsoTimestamp(Date.now()),
          source: 'native-event',
          confidence: 'authoritative',
          ...(targetRef ? { sessionRef: targetRef } : {}),
          requestId: input.requestId,
          outcome: 'completed',
        })
        return res
      },
    }
    const wrapped = wrapEmitter(custom)
    emitter = wrapped.emit
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: wrapped.provider.describe().supportedCapabilities, implementation: wrapped.provider })

    try {
      const seenSettled: RuntimeEventV1[] = []
      const dSub = client.subscribe({ kinds: ['command.settled'] }, ev => seenSettled.push(ev))

      // 1. Mismatched early settlement for session A while create returns session B -> ignored & not broadcast.
      const mismatched = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('m3-mis') })
      await new Promise(r => setTimeout(r, 15))
      expect(mismatched.ok && mismatched.value.state === 'dispatched').toBe(true)
      expect(seenSettled).toHaveLength(0)

      // 2. Matching early settlement -> deferred until receipt, then applied & broadcast.
      emitMismatch = false
      const matched = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('m3-ok') })
      await new Promise(r => setTimeout(r, 15))
      expect(matched.ok && matched.value.state === 'completed').toBe(true)
      expect(seenSettled).toHaveLength(1)

      // 3. Contradictory late 'failed' settlement on already-completed record -> rejected.
      const req2 = asRequestId('m3-term')
      if (!matched.ok || !matched.value.sessionId) throw new TypeError('expected sessionId')
      let lastCorr: ReturnType<typeof asRequestId> | undefined
      const sendSpy: RuntimeProviderV1 = {
        ...wrapped.provider,
        execute: async (ref, cmd) => {
          lastCorr = cmd.requestId
          return base.provider.execute(ref, cmd)
        },
      }
      const w2 = wrapEmitter(sendSpy)
      dProv()
      const dProv2 = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: w2.provider.describe().supportedCapabilities, implementation: w2.provider })
      try {
        await registry.reconcileProvider(pid)
        const sRes = await client.command('send', { sessionId: matched.value.sessionId, requestId: req2, content: 'hi' })
        expect(sRes.ok).toBe(true)
        if (!lastCorr) throw new TypeError('expected correlation id')
        w2.emit({
          kind: 'command.settled',
          providerInstanceId: pid,
          generation: 1,
          sequence: 100,
          occurredAt: toIsoTimestamp(Date.now()),
          source: 'native-event',
          confidence: 'authoritative',
          requestId: lastCorr,
          outcome: 'completed',
        })
        w2.emit({
          kind: 'command.settled',
          providerInstanceId: pid,
          generation: 1,
          sequence: 101,
          occurredAt: toIsoTimestamp(Date.now()),
          source: 'native-event',
          confidence: 'authoritative',
          requestId: lastCorr,
          outcome: 'failed',
          error: conductableError('UNAVAILABLE', 'contradictory late failure'),
        })
        await new Promise(r => setTimeout(r, 15))
        const status = await client.query('commandStatus', { requestId: req2 })
        expect(status.ok && status.value.state === 'completed').toBe(true)
      } finally {
        dProv2()
      }
      dSub()
    } finally {
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })

  it('Major 3 (M4): full rescan in same epoch invalidates omitted confirmations while keeping reads and history', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    const base = createFakeProviderHarness({ id: 'fake:m4-rescan' })
    const pid = base.provider.describe().id
    let returnEmpty = false
    const prov: RuntimeProviderV1 = {
      ...base.provider,
      discover: async q => (returnEmpty ? { items: [] } : base.provider.discover(q)),
    }
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov.describe().supportedCapabilities, implementation: prov })

    try {
      const created = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('m4-r1') })
      if (!created.ok || !created.value.sessionId) throw new TypeError('expected created')
      const sid = created.value.sessionId

      // Full rescan in the SAME epoch (epoch 1) returns empty -> S loses confirmation.
      returnEmpty = true
      await registry.reconcileProvider(pid)

      const writeRes = await client.command('send', { sessionId: sid, requestId: asRequestId('m4-s1'), content: 'blocked' })
      expect(!writeRes.ok && writeRes.error.code === 'UNAVAILABLE').toBe(true)
      const readRes = await client.query('get', { sessionId: sid })
      expect(readRes.ok && readRes.value.ref.id === sid).toBe(true)
    } finally {
      dProv()
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })

  it('Major 4 (ADR-0007 §7): checks operation capability and effective provider input before reserving with zero provider calls', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client: SessionClientV1 = auth.value.session

    // Provider lacks session.send AND session.createEmpty, but supports session.create + session.toolAttachment.
    const base = createFakeProviderHarness({ id: 'fake:no-send', createEmpty: false })
    const pid = base.provider.describe().id
    let createCalls = 0
    let executeCalls = 0
    const limitedCaps = ['session.discover', 'session.create', 'session.toolAttachment'] as const
    const prov: RuntimeProviderV1 = {
      ...base.provider,
      describe: () => ({ ...base.provider.describe(), supportedCapabilities: [...limitedCaps] }),
      create: async (input, opts) => {
        createCalls += 1
        return base.provider.create(input, opts)
      },
      execute: async (ref, cmd, opts) => {
        executeCalls += 1
        return base.provider.execute(ref, cmd, opts)
      },
    }
    const resolver: ToolAttachmentResolverV1 = {
      resolve: async () => undefined,
      confirm: async () => { throw conductableError('UNAVAILABLE', 'unused') },
      release: async () => undefined,
    }
    const dRes = registry.register('toolAttachmentResolver', resolver)
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: [...limitedCaps], implementation: prov })

    try {
      // 1. Attached create WITH initialPrompt strips prompt before dispatch -> needs session.createEmpty -> UNSUPPORTED, no ledger entry, no create call.
      const attachedRes = await client.command('create', {
        providerInstanceId: pid,
        requestId: asRequestId('cap-c-att'),
        initialPrompt: 'hello',
        toolAttachmentRef: 'tref-cap' as ToolAttachmentRef,
      })
      expect(!attachedRes.ok && attachedRes.error.code === 'UNSUPPORTED').toBe(true)
      expect(createCalls).toBe(0)
      const noAttLedger = await client.query('commandStatus', { requestId: asRequestId('cap-c-att') })
      expect(!noAttLedger.ok && noAttLedger.error.code === 'NOT_FOUND').toBe(true)

      // 2. Ordinary create WITH initialPrompt succeeds; then send on a provider lacking session.send -> UNSUPPORTED, no ledger entry, no execute call.
      const okCreate = await client.command('create', {
        providerInstanceId: pid,
        requestId: asRequestId('cap-c-ok'),
        initialPrompt: 'hello',
      })
      if (!okCreate.ok || !okCreate.value.sessionId) throw new TypeError('expected create ok')
      const sendRes = await client.command('send', {
        sessionId: okCreate.value.sessionId,
        requestId: asRequestId('cap-send'),
        content: 'blocked',
      })
      expect(!sendRes.ok && sendRes.error.code === 'UNSUPPORTED').toBe(true)
      expect(executeCalls).toBe(0)
      const noSendLedger = await client.query('commandStatus', { requestId: asRequestId('cap-send') })
      expect(!noSendLedger.ok && noSendLedger.error.code === 'NOT_FOUND').toBe(true)
    } finally {
      dProv()
      dRes()
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })

  it('Major 5: unregistering provider while resolver.resolve is pending skips provider I/O and releases attachment', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    const binding: SessionToolBindingV1 = {
      bindingId: BIND_A,
      participantId: PART_A,
      toolsetRef: 'conductable-core' as ToolsetRef,
      capabilityProfileRef: 'default' as CapabilityProfileRef,
      epoch: 1,
    }
    const resolved = createResolvedToolAttachment(binding, {
      kind: 'mcp-stdio',
      serverName: 'conductable',
      command: 'node',
      args: ['bridge.js'],
      env: {},
    })

    let releaseResolve: (() => void) | null = null
    const releasedRefs: string[] = []
    const resolver: ToolAttachmentResolverV1 = {
      resolve: async () => {
        await new Promise<void>(r => { releaseResolve = r })
        return resolved
      },
      confirm: async () => binding,
      release: async ref => { releasedRefs.push(ref) },
    }

    const base = createFakeProviderHarness({ id: 'fake:m5-unreg' })
    const pid = base.provider.describe().id
    let createCalls = 0
    const prov: RuntimeProviderV1 = {
      ...base.provider,
      create: async (input, opts) => {
        createCalls += 1
        return base.provider.create(input, opts)
      },
    }
    const dRes = registry.register('toolAttachmentResolver', resolver)
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov.describe().supportedCapabilities, implementation: prov })

    try {
      const pendingCreate = client.command('create', {
        providerInstanceId: pid,
        requestId: asRequestId('m5-c1'),
        toolAttachmentRef: 'tref-unreg' as ToolAttachmentRef,
      })
      await new Promise(r => setTimeout(r, 15))
      // Unregister provider while resolver.resolve is held, then let resolve complete.
      dProv()
      const trigger = releaseResolve as (() => void) | null
      trigger?.()

      const res = await pendingCreate
      expect(createCalls).toBe(0)
      expect(releasedRefs).toEqual(['tref-unreg'])
      expect(res.ok && res.value.state === 'in-doubt').toBe(true)
    } finally {
      dRes()
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })

  it('Round-2 Major 1 (M3): two early create settlements (A then B) when receipt returns B applies and broadcasts B once', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    const base = createFakeProviderHarness({ id: 'fake:m3-two-early' })
    const pid = base.provider.describe().id
    const refA = makeSessionRef(pid, asNativeSessionId('early-a'))
    let seq = 20
    let emitter: ((ev: RuntimeEventV1) => void) | null = null

    const custom: RuntimeProviderV1 = {
      ...base.provider,
      create: async input => {
        const res = await base.provider.create(input)
        // Emit unverified settlement for A first, then matching settlement for B (res.data.sessionRef).
        seq += 1
        emitter?.({
          kind: 'command.settled',
          providerInstanceId: pid,
          generation: 1,
          sequence: seq,
          occurredAt: toIsoTimestamp(Date.now()),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refA,
          requestId: input.requestId,
          outcome: 'failed',
          error: conductableError('UNAVAILABLE', 'wrong session A'),
        })
        seq += 1
        emitter?.({
          kind: 'command.settled',
          providerInstanceId: pid,
          generation: 1,
          sequence: seq,
          occurredAt: toIsoTimestamp(Date.now()),
          source: 'native-event',
          confidence: 'authoritative',
          ...(res.data?.sessionRef ? { sessionRef: res.data.sessionRef } : {}),
          requestId: input.requestId,
          outcome: 'completed',
        })
        return res
      },
    }
    const wrapped = wrapEmitter(custom)
    emitter = wrapped.emit
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: wrapped.provider.describe().supportedCapabilities, implementation: wrapped.provider })

    try {
      const seenSettled: RuntimeEventV1[] = []
      const dSub = client.subscribe({ kinds: ['command.settled'] }, ev => seenSettled.push(ev))
      const created = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('m3-ab') })
      await new Promise(r => setTimeout(r, 15))
      expect(created.ok && created.value.state === 'completed').toBe(true)
      expect(seenSettled).toHaveLength(1)
      if (seenSettled[0]?.kind === 'command.settled') {
        expect(seenSettled[0].outcome).toBe('completed')
        expect(seenSettled[0].requestId).toBe(asRequestId('m3-ab'))
      }
      dSub()
    } finally {
      dProv()
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })

  it('Round-2 Major 2 (M4): same-epoch full rescan omitting target while resolver.resolve is held skips execute and releases attachment', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    const binding: SessionToolBindingV1 = {
      bindingId: BIND_A,
      participantId: PART_A,
      toolsetRef: 'conductable-core' as ToolsetRef,
      capabilityProfileRef: 'default' as CapabilityProfileRef,
      epoch: 1,
    }
    const resolved = createResolvedToolAttachment(binding, {
      kind: 'mcp-stdio',
      serverName: 'conductable',
      command: 'node',
      args: ['bridge.js'],
      env: {},
    })

    let releaseResolve: (() => void) | null = null
    const releasedRefs: string[] = []
    const resolver: ToolAttachmentResolverV1 = {
      resolve: async () => {
        await new Promise<void>(r => { releaseResolve = r })
        return resolved
      },
      confirm: async () => binding,
      release: async ref => { releasedRefs.push(ref) },
    }

    const base = createFakeProviderHarness({ id: 'fake:m4-resolve-omit' })
    const pid = base.provider.describe().id
    let returnEmpty = false
    let executeCalls = 0
    const prov: RuntimeProviderV1 = {
      ...base.provider,
      discover: async q => (returnEmpty ? { items: [] } : base.provider.discover(q)),
      execute: async (ref, cmd, opts) => {
        executeCalls += 1
        return base.provider.execute(ref, cmd, opts)
      },
    }
    const dRes = registry.register('toolAttachmentResolver', resolver)
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov.describe().supportedCapabilities, implementation: prov })

    try {
      // Seed an observed session and confirm it in epoch 1 so adopting resume with toolAttachmentRef is valid.
      const obsRef = await base.seedObservedSession?.()
      if (!obsRef) throw new TypeError('expected seedObservedSession')
      await registry.reconcileProvider(pid)

      // Start adopting resume (held at resolver.resolve), then run a same-epoch full rescan that omits the session.
      const pendingResume = client.command('resume', {
        sessionId: obsRef.id,
        requestId: asRequestId('m4-res-omit'),
        adopt: true,
        toolAttachmentRef: 'tref-omit' as ToolAttachmentRef,
      })
      await new Promise(r => setTimeout(r, 15))
      returnEmpty = true
      await registry.reconcileProvider(pid)

      const trigger = releaseResolve as (() => void) | null
      trigger?.()
      const res = await pendingResume
      expect(executeCalls).toBe(0)
      expect(releasedRefs).toEqual(['tref-omit'])
      expect(res.ok && res.value.state === 'in-doubt').toBe(true)
    } finally {
      dProv()
      dRes()
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })
})
