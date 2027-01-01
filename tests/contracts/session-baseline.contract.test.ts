/**
 * Baseline contract regressions for `@conductable/session` (ADR-0006, ADR-0007, directive §3-5):
 * - Tool attachment flow: resolve -> provider.create (without initialPrompt) -> confirm -> held prompt; release() on failure.
 * - `nativeState: 'reserved'` + `restoreOwnership` called BEFORE `discover()` on re-registration.
 * - Prompt-less `create` without `session.createEmpty` returns `UNSUPPORTED` before any reservation.
 * - Two-caller namespace isolation, revocation ending subscriptions, payload digest CONFLICT, M3/M4/m1.
 */
import { describe, expect, it } from 'vitest'
import type { AuthorityAdapterV1, IngressId } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, conductableError, ok } from '../../packages/api-v1/src/common/index.js'
import type { BindingId, EndpointRef, ParticipantId } from '../../packages/api-v1/src/organization/index.js'
import {
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type OwnedSessionV1,
  type RuntimeProviderV1,
  type SessionToolBindingV1,
  type ToolAttachmentRef,
  type ToolAttachmentResolverV1,
  type ToolsetRef,
} from '../../packages/api-v1/src/session/index.js'
import { createAccessService, createSessionRegistry } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

const INGRESS = 'agent-tools' as IngressId
const BIND_A = 'bind-a' as BindingId
const BIND_B = 'bind-b' as BindingId
const PART_A = 'part-a' as ParticipantId
const PART_B = 'part-b' as ParticipantId
const EP_A = 'ep-a' as EndpointRef
const EP_B = 'ep-b' as EndpointRef
const TOOL_REF = 'tref-1' as ToolAttachmentRef

describe('Session baseline features (ADR-0006 tool attachment, nativeState, restoreOwnership, createEmpty, namespaces)', () => {
  it('wires tool attachment in exact order: resolve -> create (held prompt) -> confirm -> send; calls release() on failure', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    const order: string[] = []
    let seenCreatePrompt: string | undefined = 'unset'
    let seenSendPrompt: string | undefined
    let releasedRefs: string[] = []

    const binding: SessionToolBindingV1 = {
      bindingId: BIND_A,
      participantId: PART_A,
      toolsetRef: 'conductable-core' as ToolsetRef,
      capabilityProfileRef: 'default' as CapabilityProfileRef,
      epoch: 1,
    }
    const resolvedAttachment = createResolvedToolAttachment(binding, {
      kind: 'mcp-stdio',
      serverName: 'conductable',
      command: 'node',
      args: ['bridge.js'],
      env: { CONDUCTABLE_TOKEN: 'secret-token' },
    })

    const resolver: ToolAttachmentResolverV1 = {
      resolve: async lookup => {
        order.push(`resolve:${lookup.kind}`)
        return resolvedAttachment
      },
      confirm: async (_ref, _sessionRef, _requester) => {
        order.push('confirm')
        return binding
      },
      release: async ref => {
        order.push('release')
        releasedRefs.push(ref)
      },
    }

    const base = createFakeProviderHarness({ id: 'fake:tools' })
    const prov: RuntimeProviderV1 = {
      ...base.provider,
      create: async (input, opts) => {
        order.push(`create:${opts?.toolAttachment ? 'with-tools' : 'no-tools'}`)
        seenCreatePrompt = input.initialPrompt
        return base.provider.create(input)
      },
      execute: async (ref, cmd, opts) => {
        if (cmd.kind === 'send') {
          order.push(`send:${opts?.toolAttachment ? 'with-tools' : 'no-tools'}`)
          seenSendPrompt = cmd.content
        }
        return base.provider.execute(ref, cmd)
      },
    }

    const dRes = registry.register('toolAttachmentResolver', resolver)
    const dProv = registry.register('provider', {
      id: prov.describe().id,
      apiRange: '^1.0.0',
      capabilities: prov.describe().supportedCapabilities,
      implementation: prov,
    })

    try {
      const res = await client.command('create', {
        providerInstanceId: prov.describe().id,
        requestId: asRequestId('tool-c1'),
        initialPrompt: 'hello with tools',
        toolAttachmentRef: TOOL_REF,
      })
      expect(res.ok).toBe(true)
      if (!res.ok) throw new TypeError('expected ok')
      expect(order).toEqual(['resolve:attachmentRef', 'create:with-tools', 'confirm', 'send:with-tools'])
      expect(seenCreatePrompt).toBeUndefined()
      expect(seenSendPrompt).toBe('hello with tools')
      expect(res.value.toolBinding).toEqual(binding)

      // Failure path: if confirm rejects, release() MUST be called and ledger records failed.
      dRes()
      const failingResolver: ToolAttachmentResolverV1 = {
        resolve: async () => resolvedAttachment,
        confirm: async () => { throw conductableError('CONFLICT', 'already confirmed') },
        release: async ref => { releasedRefs.push(ref) },
      }
      const dRes2 = registry.register('toolAttachmentResolver', failingResolver)
      try {
        const failed = await client.command('create', {
          providerInstanceId: prov.describe().id,
          requestId: asRequestId('tool-c2'),
          toolAttachmentRef: 'tref-fail' as ToolAttachmentRef,
        })
        expect(failed.ok && failed.value.state === 'failed' && failed.value.error?.code === 'CONFLICT').toBe(true)
        expect(releasedRefs).toContain('tref-fail')
      } finally {
        dRes2()
      }
    } finally {
      dProv()
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })

  it('rejects prompt-less create without session.createEmpty BEFORE reserving and restores reserved nativeState on reload', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    // Provider without session.createEmpty rejects prompt-less create with UNSUPPORTED and writes NO ledger entry.
    const noEmptyBase = createFakeProviderHarness({ id: 'fake:no-empty', createEmpty: false })
    const dNoEmpty = registry.register('provider', {
      id: noEmptyBase.provider.describe().id,
      apiRange: '^1.0.0',
      capabilities: noEmptyBase.provider.describe().supportedCapabilities,
      implementation: noEmptyBase.provider,
    })
    const rejected = await client.command('create', {
      providerInstanceId: noEmptyBase.provider.describe().id,
      requestId: asRequestId('no-empty-1'),
    })
    expect(!rejected.ok && rejected.error.code === 'UNSUPPORTED').toBe(true)
    const noRecord = await client.query('commandStatus', { requestId: asRequestId('no-empty-1') })
    expect(!noRecord.ok && noRecord.error.code === 'NOT_FOUND').toBe(true)
    dNoEmpty()
    noEmptyBase.dispose?.()

    // Provider returning nativeState: 'reserved' has ownership + nativeState restored via restoreOwnership before discover().
    const base = createFakeProviderHarness({ id: 'fake:restore' })
    const pid = base.provider.describe().id
    const prov1: RuntimeProviderV1 = {
      ...base.provider,
      create: async input => {
        const r = await base.provider.create(input)
        return r.status === 'accepted' && r.data
          ? { ...r, data: { ...r.data, nativeState: 'reserved' } }
          : r
      },
    }
    const d1 = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov1.describe().supportedCapabilities, implementation: prov1 })
    const created = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('res-c1') })
    expect(created.ok && created.value.created?.nativeState === 'reserved').toBe(true)
    d1()

    const callOrder: string[] = []
    let restoredOwned: readonly OwnedSessionV1[] = []
    const prov2: RuntimeProviderV1 = {
      ...base.provider,
      restoreOwnership: async owned => {
        callOrder.push('restoreOwnership')
        restoredOwned = owned
      },
      discover: async q => {
        callOrder.push('discover')
        return base.provider.discover(q)
      },
    }
    const d2 = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov2.describe().supportedCapabilities, implementation: prov2 })
    try {
      await registry.reconcileProvider(pid)
      expect(callOrder.slice(0, 2)).toEqual(['restoreOwnership', 'discover'])
      expect(restoredOwned).toHaveLength(1)
      expect(restoredOwned[0]?.ownership).toBe('managed')
      expect(restoredOwned[0]?.nativeState).toBe('reserved')
    } finally {
      d2()
      base.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })

  it('isolates two authenticated participant namespaces for identical requestIds and revokes subscriptions on binding invalidation', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })

    let revokedBinding: BindingId | null = null
    let invalidateCb: ((id: BindingId) => void) | null = null
    const authority: AuthorityAdapterV1 = {
      resolveBinding: async v =>
        v.endpointRef === EP_A
          ? ok({ bindingId: BIND_A, participantId: PART_A, epoch: 1 })
          : ok({ bindingId: BIND_B, participantId: PART_B, epoch: 1 }),
      isBindingActive: (id, epoch) => id !== revokedBinding && epoch === 1,
      ownerParticipant: () => undefined,
      authorize: async () => ok(undefined),
      onBindingInvalidated: l => {
        invalidateCb = l
        return () => { invalidateCb = null }
      },
    }
    const dAuth = access.register('authority', authority)
    const dIng = access.register('ingress', {
      id: INGRESS,
      accepts: ['endpointBinding'],
      verify: async cred =>
        cred.kind === 'endpointBinding'
          ? { endpointRef: cred.token === 'tok-a' ? EP_A : EP_B, epoch: 1 }
          : undefined,
    })

    const harness = createFakeProviderHarness({ id: 'fake:two-ns' })
    const pid = harness.provider.describe().id
    const dProv = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: harness.provider.describe().supportedCapabilities, implementation: harness.provider })

    try {
      const aAuth = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token: 'tok-a' })
      const bAuth = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token: 'tok-b' })
      if (!aAuth.ok || !bAuth.ok) throw new TypeError('expected auth ok')

      const clientA = aAuth.value.session
      const clientB = bAuth.value.session
      const rA = await clientA.command('create', { providerInstanceId: pid, requestId: asRequestId('shared-1'), title: 'same' })
      const rB = await clientB.command('create', { providerInstanceId: pid, requestId: asRequestId('shared-1'), title: 'same' })
      expect(rA.ok && rB.ok).toBe(true)
      if (!rA.ok || !rB.ok) throw new TypeError('expected ok')
      expect(rA.value.sessionId).not.toBe(rB.value.sessionId)

      // Different payload with same requestId in same namespace -> CONFLICT.
      const conflictA = await clientA.command('create', { providerInstanceId: pid, requestId: asRequestId('shared-1'), title: 'changed' })
      expect(!conflictA.ok && conflictA.error.code === 'CONFLICT').toBe(true)

      // Revoking agent A's binding immediately ends its subscriptions and rejects further calls with FORBIDDEN.
      const eventsA: string[] = []
      const dSubA = clientA.subscribe({}, ev => eventsA.push(ev.kind))
      revokedBinding = BIND_A
      const trigger = invalidateCb as ((id: BindingId) => void) | null
      trigger?.(BIND_A)

      const afterRevoke = await clientA.query('list', {})
      expect(!afterRevoke.ok && afterRevoke.error.code === 'FORBIDDEN').toBe(true)
      await clientB.command('create', { providerInstanceId: pid, requestId: asRequestId('after-revoke-b') })
      await Promise.resolve()
      await Promise.resolve()
      expect(eventsA).toHaveLength(0)
      dSubA()
    } finally {
      dProv()
      dIng()
      dAuth()
      dView()
      harness.dispose?.()
      registry.dispose()
      access.dispose()
    }
  })

  it('keeps omitted sessions readable with history on empty reload discovery while writes fail UNAVAILABLE', async () => {
    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const auth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
    if (!auth.ok) throw new TypeError('expected owner auth')
    const client = auth.value.session

    const h = createFakeProviderHarness({ id: 'fake:omit' })
    const pid = h.provider.describe().id
    const d1 = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: h.provider.describe().supportedCapabilities, implementation: h.provider })
    const created = await client.command('create', { providerInstanceId: pid, requestId: asRequestId('omit-c1') })
    if (!created.ok || !created.value.sessionId) throw new TypeError('expected sessionId')
    const sid = created.value.sessionId
    d1()

    let execCalls = 0
    const emptyProv: RuntimeProviderV1 = {
      ...h.provider,
      discover: async () => ({ items: [] }),
      history: async () => ({ items: [{ id: 'h-1', role: 'user', content: 'history kept' }] }),
      execute: async (ref, cmd) => {
        execCalls += 1
        return h.provider.execute(ref, cmd)
      },
    }
    const d2 = registry.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: emptyProv.describe().supportedCapabilities, implementation: emptyProv })
    try {
      const writeRes = await client.command('send', { sessionId: sid, requestId: asRequestId('omit-s1'), content: 'x' })
      expect(!writeRes.ok && writeRes.error.code === 'UNAVAILABLE').toBe(true)
      expect(execCalls).toBe(0)
      const readRes = await client.query('get', { sessionId: sid })
      expect(readRes.ok && readRes.value.ref.id === sid).toBe(true)
      const histRes = await client.query('history', { sessionId: sid })
      expect(histRes.ok && histRes.value.items[0]?.content === 'history kept').toBe(true)
    } finally {
      d2()
      h.dispose?.()
      dView()
      registry.dispose()
      access.dispose()
    }
  })
})
