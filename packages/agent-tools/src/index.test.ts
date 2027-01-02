/**
 * Unit & Cordis lifecycle regression tests for `@conductable/agent-tools` PI-01 production wiring:
 * - Zero-injected-callbacks activation (`apply(ctx)` with no config)
 * - Default `getAuthority`, `bindExecutionEndpoint`, and `getSessionClient` via `ctx.inject`
 * - Always-subscribed `onBindingInvalidated` and re-wiring after authority/messaging/access/session reload
 * - Loud `UNAVAILABLE` warning log + status when dependencies are missing or unloaded
 */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type AuthorityAdapterV1,
  type BoundClientV1,
  type IngressVerifierV1,
} from '@conductable/api-v1/access'
import {
  asRequestId,
  conductableError,
  fail,
  nowIsoTimestamp,
  ok,
  type Disposer,
} from '@conductable/api-v1/common'
import {
  MESSAGING_SERVICE_KEY,
  type DeliveryId,
  type EndpointProviderId,
  type EndpointTransportV1,
  type MessageId,
  type MessagingRegistryV1,
  type OutboundDeliveryV1,
} from '@conductable/api-v1/messaging'
import type { BindingId, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  SESSION_SERVICE_KEY,
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type SessionClientV1,
  type SessionRegistryV1,
  type ToolAttachmentResolverV1,
} from '@conductable/api-v1/session'
import {
  AGENT_TOOLS_MCP_INGRESS_ID,
  DEFAULT_AGENT_TRANSPORT_IDS,
  apply,
  createOwnerExecutionEndpointBinder,
  type AgentToolsDependencyStatus,
} from './index.js'

async function flushAsync(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

interface StubAuthorityHandle {
  readonly adapter: AuthorityAdapterV1
  invalidate(bindingId: BindingId): void
  readonly invalidationSubscribers: () => number
  setActiveBinding(endpointRef: EndpointRef, binding: { bindingId: BindingId; participantId: ParticipantId; epoch: number } | null): void
}

function createStubAuthority(): StubAuthorityHandle {
  const bindings = new Map<EndpointRef, { bindingId: BindingId; participantId: ParticipantId; epoch: number }>()
  const listeners = new Set<(bindingId: BindingId) => void>()
  return {
    adapter: {
      async resolveBinding(endpoint) {
        const hit = bindings.get(endpoint.endpointRef)
        if (!hit) return fail(conductableError('NOT_FOUND', 'no binding'))
        if (endpoint.epoch !== undefined && endpoint.epoch !== hit.epoch) {
          return fail(conductableError('FORBIDDEN', 'epoch mismatch'))
        }
        return ok(hit)
      },
      isBindingActive(bindingId, epoch) {
        for (const b of bindings.values()) {
          if (b.bindingId === bindingId && b.epoch === epoch) return true
        }
        return false
      },
      ownerParticipant: () => 'p_owner' as ParticipantId,
      authorize: async () => ok(undefined),
      onBindingInvalidated(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    invalidate(bindingId) {
      for (const [ep, b] of Array.from(bindings.entries())) {
        if (b.bindingId === bindingId) bindings.delete(ep)
      }
      for (const cb of Array.from(listeners)) cb(bindingId)
    },
    invalidationSubscribers: () => listeners.size,
    setActiveBinding(endpointRef, binding) {
      if (binding) bindings.set(endpointRef, binding)
      else bindings.delete(endpointRef)
    },
  }
}

function createStubAccess(opts?: {
  readonly sessionCommands?: Array<{ name: string; input: unknown }>
  readonly bindCommands?: Array<{ participantId: ParticipantId; endpointRef: EndpointRef; replaceActiveExecution?: boolean | undefined }>
  readonly orgViewAvailable?: () => boolean
  readonly agentParticipantIds?: readonly ParticipantId[]
}) {
  let authority: AuthorityAdapterV1 | undefined
  const authListeners = new Set<(adapter: AuthorityAdapterV1 | undefined) => void>()
  const ingresses = new Map<string, IngressVerifierV1>()
  const secret = 'host-owner-secret-stub-0123456789abcdef'

  const notify = () => {
    for (const cb of Array.from(authListeners)) cb(authority)
  }

  const makeOwnerClient = (): BoundClientV1 => {
    const invListeners = new Set<() => void>()
    const orgClient = {
      query: async (name: string) => {
        if (opts?.orgViewAvailable && !opts.orgViewAvailable()) {
          return fail(conductableError('UNAVAILABLE', 'organization view not registered'))
        }
        if (name === 'participants') {
          const ids = opts?.agentParticipantIds ?? (['p_worker', 'p_agent'] as ParticipantId[])
          return ok({
            items: ids.map(id => ({ id, kind: 'agent', name: id, status: 'active' })),
          })
        }
        return fail(conductableError('UNSUPPORTED', 'unused'))
      },
      command: async (name: string, input: Record<string, unknown>) => {
        if (opts?.orgViewAvailable && !opts.orgViewAvailable()) {
          return fail(conductableError('UNAVAILABLE', 'organization view not registered'))
        }
        if (name === 'bindEndpoint') {
          const participantId = input['participantId'] as ParticipantId
          const endpointRef = input['endpointRef'] as EndpointRef
          opts?.bindCommands?.push({
            participantId,
            endpointRef,
            replaceActiveExecution: input['replaceActiveExecution'] as boolean | undefined,
          })
          return ok({ bindingId: `bind_${participantId}` as BindingId, epoch: 1 })
        }
        return fail(conductableError('UNSUPPORTED', name))
      },
      subscribe: () => () => {},
    }
    const sessClient: SessionClientV1 = {
      query: async () => fail(conductableError('UNSUPPORTED', 'unused')),
      command: async (name, input) => {
        opts?.sessionCommands?.push({ name, input })
        return ok({
          requestId: (input as { requestId?: string }).requestId ?? asRequestId('r'),
          state: 'dispatched',
          updatedAt: nowIsoTimestamp(),
        }) as never
      },
      subscribe: () => () => {},
    }
    return {
      organization: orgClient as never,
      messaging: {
        query: async () => fail(conductableError('UNSUPPORTED', 'unused')),
        command: async () => fail(conductableError('UNSUPPORTED', 'unused')),
        subscribe: () => () => {},
      } as never,
      session: sessClient,
      check: () => ok(undefined),
      onInvalidated: (cb) => {
        invListeners.add(cb)
        return () => { invListeners.delete(cb) }
      },
    }
  }

  const service: AccessServiceV1 & { getOwnerSecret(): string } = {
    apiVersion: '1.0.0',
    getOwnerSecret: () => secret,
    getAuthority: () => authority,
    onAuthorityChanged(listener) {
      authListeners.add(listener)
      listener(authority)
      return () => { authListeners.delete(listener) }
    },
    async authenticate(credential) {
      if (credential.kind === 'localOwner') {
        if (credential.secret !== secret) return fail(conductableError('FORBIDDEN', 'bad secret'))
        return ok(makeOwnerClient())
      }
      if (!authority) return fail(conductableError('UNAVAILABLE', 'authority missing'))
      const verifier = ingresses.get(credential.ingressId)
      if (!verifier) return fail(conductableError('UNAVAILABLE', 'ingress missing'))
      const verified = await verifier.verify(credential)
      if (!verified) return fail(conductableError('FORBIDDEN', 'rejected'))
      const resolved = await authority.resolveBinding(verified)
      if (!resolved.ok) return fail(resolved.error)
      return ok(makeOwnerClient())
    },
    register(kind: 'authority' | 'ingress' | 'view', target: unknown): Disposer {
      if (kind === 'authority') {
        authority = target as AuthorityAdapterV1
        notify()
        return () => {
          if (authority === target) {
            authority = undefined
            notify()
          }
        }
      }
      if (kind === 'ingress') {
        const v = target as IngressVerifierV1
        ingresses.set(v.id, v)
        return () => {
          if (ingresses.get(v.id) === v) ingresses.delete(v.id)
        }
      }
      return () => {}
    },
  }

  return { service, ingresses }
}

function createStubSessionRegistry() {
  let resolver: ToolAttachmentResolverV1 | undefined
  const registry = {
    apiVersion: '1.0.0',
    register(kind: string, target: unknown): Disposer {
      if (kind === 'toolAttachmentResolver') {
        resolver = target as ToolAttachmentResolverV1
        return () => {
          if (resolver === target) resolver = undefined
        }
      }
      return () => {}
    },
  } as unknown as SessionRegistryV1
  return { registry, getResolver: () => resolver }
}

function createStubMessagingRegistry() {
  const transports = new Map<EndpointProviderId, EndpointTransportV1>()
  const registry = {
    apiVersion: '1.0.0',
    register(kind: string, target: unknown): Disposer {
      if (kind === 'endpoint') {
        const t = target as EndpointTransportV1
        if (transports.has(t.id)) {
          throw conductableError('CONFLICT', `endpoint transport already registered: ${t.id}`)
        }
        transports.set(t.id, t)
        return () => {
          if (transports.get(t.id) === t) transports.delete(t.id)
        }
      }
      return () => {}
    },
  } as unknown as MessagingRegistryV1
  return { registry, transports }
}

describe('@conductable/agent-tools PI-01 production wiring', () => {
  it('activates with NO injected callbacks, resolves defaults via ctx.inject, subscribes invalidation, and delivers agent wakes', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ctx = new Context()
    const sessionCommands: Array<{ name: string; input: unknown }> = []
    const bindCommands: Array<{ participantId: ParticipantId; endpointRef: EndpointRef; replaceActiveExecution?: boolean | undefined }> = []
    const accessStub = createStubAccess({ sessionCommands, bindCommands })
    const authStub = createStubAuthority()
    const sessionStub = createStubSessionRegistry()
    const messagingStub = createStubMessagingRegistry()

    try {
      ctx.provide(ACCESS_SERVICE_KEY as never, accessStub.service)
      ctx.provide(SESSION_SERVICE_KEY as never, sessionStub.registry)
      ctx.provide(MESSAGING_SERVICE_KEY as never, messagingStub.registry)
      const disposeAuth = accessStub.service.register('authority', authStub.adapter)

      // Activate with NO config / NO injected JS callbacks.
      const pluginFork = ctx.plugin({ name: 'conductable-agent-tools', apply })
      await flushAsync(10)

      // 1. Ingresses, resolver, and all 3 default agent transports are registered automatically.
      expect(accessStub.ingresses.has(AGENT_TOOLS_MCP_INGRESS_ID)).toBe(true)
      const resolver = sessionStub.getResolver()
      expect(resolver).toBeDefined()
      expect(Array.from(messagingStub.transports.keys()).toSorted()).toEqual(
        [...DEFAULT_AGENT_TRANSPORT_IDS].toSorted(),
      )

      // 2. Binding invalidation is ALREADY subscribed before any tool call.
      expect(authStub.invalidationSubscribers()).toBe(1)

      // 3. Resolver uses default getAuthority -> resolves active binding -> mints MCP credential;
      //    revoking the binding immediately invalidates the MCP credential.
      const sessionRef = makeSessionRef(asProviderInstanceId('codex:local'), asNativeSessionId('thread-1'))
      const endpointRef = 'codex:local:thread-1' as EndpointRef
      authStub.setActiveBinding(endpointRef, {
        bindingId: 'bind_1' as BindingId,
        participantId: 'p_agent' as ParticipantId,
        epoch: 1,
      })
      const resolved = await resolver!.resolve({ kind: 'sessionRef', sessionRef })
      expect(resolved).toBeDefined()
      const token = resolved!.launch.env['CONDUCTABLE_BINDING_TOKEN']!
      const authBefore = await accessStub.service.authenticate({
        kind: 'endpointBinding',
        ingressId: AGENT_TOOLS_MCP_INGRESS_ID,
        token,
      })
      expect(authBefore.ok).toBe(true)

      authStub.invalidate('bind_1' as BindingId)
      const authAfter = await accessStub.service.authenticate({
        kind: 'endpointBinding',
        ingressId: AGENT_TOOLS_MCP_INGRESS_ID,
        token,
      })
      expect(authAfter.ok).toBe(false)

      // 4. Default getSessionClient wakes agent session through the registered codex transport.
      const codexTransport = messagingStub.transports.get('codex' as EndpointProviderId)!
      const address = { providerId: 'codex' as EndpointProviderId, accountId: 'local', conversationId: 'thread-1' }
      const delivery: OutboundDeliveryV1 = {
        wake: true,
        members: [
          {
            deliveryId: 'del-1' as DeliveryId,
            message: {
              id: 'msg-1' as MessageId,
              correlationId: 'corr-1' as never,
              kind: 'direct',
              delivery: 'wake',
              priority: 0,
              hopCount: 0,
              from: 'p_sender' as ParticipantId,
              fromBindingEpoch: 1,
              to: 'p_agent' as ParticipantId,
              scopeId: 's_1' as ScopeId,
              content: [{ kind: 'text', text: 'hello via default wiring' }],
              createdAt: nowIsoTimestamp(),
            },
          },
        ],
      }
      const receipts = await codexTransport.deliver(address, delivery)
      expect(receipts).toHaveLength(1)
      expect(receipts[0]?.receipt.kind).toBe('delivered')
      expect(sessionCommands).toHaveLength(1)
      expect(sessionCommands[0]?.name).toBe('send')

      disposeAuth()
      await pluginFork.dispose()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('reports UNAVAILABLE loudly when dependencies are missing and re-wires cleanly after authority & messaging reloads', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const statuses: AgentToolsDependencyStatus[] = []
    const ctx = new Context()

    try {
      // Start with NO services provided -> must log UNAVAILABLE loudly (never silent no-op).
      const pluginFork = ctx.plugin(
        { name: 'conductable-agent-tools', apply },
        { onStatusChange: s => statuses.push(s) },
      )
      await flushAsync(10)

      expect(statuses.at(-1)?.status).toBe('unavailable')
      expect(statuses.at(-1)?.missing).toEqual([
        ACCESS_SERVICE_KEY,
        SESSION_SERVICE_KEY,
        'authority',
        MESSAGING_SERVICE_KEY,
      ])
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[conductable-agent-tools] UNAVAILABLE:'))

      // Provide access, session, messaging, and authority 1 -> transitions to ready.
      const accessStub = createStubAccess()
      const sessionStub = createStubSessionRegistry()
      const messaging1 = createStubMessagingRegistry()
      const auth1 = createStubAuthority()

      ctx.provide(ACCESS_SERVICE_KEY as never, accessStub.service)
      ctx.provide(SESSION_SERVICE_KEY as never, sessionStub.registry)
      const msgFork1 = ctx.plugin({
        name: 'stub-messaging-1',
        apply(subCtx) {
          subCtx.provide(MESSAGING_SERVICE_KEY as never, messaging1.registry)
        },
      })
      const disposeAuth1 = accessStub.service.register('authority', auth1.adapter)
      await flushAsync(10)

      expect(statuses.at(-1)?.status).toBe('ready')
      expect(auth1.invalidationSubscribers()).toBe(1)
      expect(messaging1.transports.size).toBe(3)

      // Reload organization (unregister auth1 -> UNAVAILABLE, register auth2 -> re-subscribed on auth2).
      warnSpy.mockClear()
      disposeAuth1()
      await flushAsync(4)
      expect(auth1.invalidationSubscribers()).toBe(0)
      expect(statuses.at(-1)?.status).toBe('unavailable')
      expect(statuses.at(-1)?.missing).toContain('authority')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('UNAVAILABLE'))

      const auth2 = createStubAuthority()
      const disposeAuth2 = accessStub.service.register('authority', auth2.adapter)
      await flushAsync(4)
      expect(statuses.at(-1)?.status).toBe('ready')
      expect(auth2.invalidationSubscribers()).toBe(1)

      // Reload messaging (dispose messaging1 -> transports cleaned up; provide messaging2 -> re-registered).
      await msgFork1.dispose()
      await flushAsync(6)
      expect(messaging1.transports.size).toBe(0)
      expect(statuses.at(-1)?.status).toBe('unavailable')
      expect(statuses.at(-1)?.missing).toContain(MESSAGING_SERVICE_KEY)

      const messaging2 = createStubMessagingRegistry()
      ctx.plugin({
        name: 'stub-messaging-2',
        apply(subCtx) {
          subCtx.provide(MESSAGING_SERVICE_KEY as never, messaging2.registry)
        },
      })
      await flushAsync(10)
      expect(statuses.at(-1)?.status).toBe('ready')
      expect(messaging2.transports.size).toBe(3)

      disposeAuth2()
      await pluginFork.dispose()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('binds execution endpoints via owner-authenticated organization.command(bindEndpoint), retries once on stale view, and reports UNAVAILABLE loudly when org is absent', async () => {
    const warnings: string[] = []
    let orgReady = false
    const bindCommands: Array<{ participantId: ParticipantId; endpointRef: EndpointRef; replaceActiveExecution?: boolean | undefined }> = []
    const accessStub = createStubAccess({ bindCommands, orgViewAvailable: () => orgReady })
    let clears = 0

    const binder = createOwnerExecutionEndpointBinder({
      getOwnerClient: () => accessStub.service.authenticate({ kind: 'localOwner', secret: accessStub.service.getOwnerSecret() }),
      clearOwnerClient: () => {
        clears += 1
        // Simulate organization view becoming available on the fresh owner client retry.
        if (clears === 1) orgReady = true
      },
      logUnavailable: msg => warnings.push(msg),
    })

    // First attempt hits UNAVAILABLE -> clears cache -> retries fresh -> succeeds with replaceActiveExecution: true.
    const res1 = await binder({
      participantId: 'p_worker' as ParticipantId,
      endpointRef: 'codex:local:sess-9' as EndpointRef,
    })
    expect(res1.ok).toBe(true)
    expect(clears).toBe(1)
    expect(bindCommands).toEqual([
      {
        participantId: 'p_worker',
        endpointRef: 'codex:local:sess-9',
        replaceActiveExecution: true,
      },
    ])
    expect(warnings).toHaveLength(0)

    // Non-agent (human) participant is refused FORBIDDEN with zero bindEndpoint calls and no unnecessary retry.
    const clearsBeforeHuman = clears
    const resHuman = await binder({
      participantId: 'p_human' as ParticipantId,
      endpointRef: 'codex:local:sess-human' as EndpointRef,
    })
    expect(resHuman.ok).toBe(false)
    if (!resHuman.ok) expect(resHuman.error.code).toBe('FORBIDDEN')
    expect(bindCommands).toHaveLength(1)
    expect(clears).toBe(clearsBeforeHuman)

    // When organization remains unavailable across retry, fails loudly with UNAVAILABLE + diagnostic warning.
    orgReady = false
    const res2 = await binder({
      participantId: 'p_worker' as ParticipantId,
      endpointRef: 'codex:local:sess-10' as EndpointRef,
    })
    expect(res2.ok).toBe(false)
    if (!res2.ok) expect(res2.error.code).toBe('UNAVAILABLE')
    expect(warnings.some(w => w.includes('organization bindEndpoint failed (UNAVAILABLE)'))).toBe(true)
  })

  it('logs CONFLICT and skips duplicate default transport when another plugin already registered the same id', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ctx = new Context()
    const accessStub = createStubAccess()
    const authStub = createStubAuthority()
    const sessionStub = createStubSessionRegistry()
    const messagingStub = createStubMessagingRegistry()

    try {
      ctx.provide(ACCESS_SERVICE_KEY as never, accessStub.service)
      ctx.provide(SESSION_SERVICE_KEY as never, sessionStub.registry)
      ctx.provide(MESSAGING_SERVICE_KEY as never, messagingStub.registry)
      const disposeAuth = accessStub.service.register('authority', authStub.adapter)
      const customDsh: EndpointTransportV1 = {
        id: 'dsh' as EndpointProviderId,
        deliver: async () => [],
      }
      const disposeCustom = messagingStub.registry.register('endpoint', customDsh)

      const pluginFork = ctx.plugin({ name: 'conductable-agent-tools', apply })
      await flushAsync(10)

      expect(messagingStub.transports.get('dsh' as EndpointProviderId)).toBe(customDsh)
      expect(messagingStub.transports.has('codex' as EndpointProviderId)).toBe(true)
      expect(messagingStub.transports.has('claude' as EndpointProviderId)).toBe(true)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("CONFLICT: endpoint transport 'dsh'"))

      await pluginFork.dispose()
      disposeCustom()
      disposeAuth()
    } finally {
      warnSpy.mockRestore()
    }
  })
})
