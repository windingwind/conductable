/**
 * M2 Integration Candidate joint gate (directive §10, L8):
 * (4) Plugin registration order and unload/reload over the composed real packages
 * (`session`, `organization`, `messaging`, `agent-tools`) with contract fake providers.
 *
 * Proves:
 * - Any registration order of the 4 Cordis plugins resolves to the same wired services.
 * - Unloading plugins releases subscriptions, bindings/authority, ingresses, and tool attachments,
 *   and reloading restores them cleanly.
 * - Reloading a provider or restarting the host restores persisted `managed` and `adopted`
 *   ownership (never downgrading to `observed`) and re-resolves tool attachments on send.
 */
import { describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY } from '../../../packages/api-v1/src/access/index.js'
import { asRequestId, conductableError, nowIsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import { MESSAGING_SERVICE_KEY } from '../../../packages/api-v1/src/messaging/index.js'
import { ORGANIZATION_SERVICE_KEY } from '../../../packages/api-v1/src/organization/index.js'
import {
  SESSION_SERVICE_KEY,
  type OwnedSessionV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionRegistryV1,
  type ToolAttachmentResolverV1,
} from '../../../packages/api-v1/src/session/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import type { AccessServiceHandle } from '../../../packages/session/src/index.js'
import {
  composeCordisPlugins,
  composeM2Stack,
  createE2eFakeProvider,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
  type CordisPluginName,
} from '../support/compose.js'

const DUMMY_RESOLVER: ToolAttachmentResolverV1 = {
  async resolve() {
    return undefined
  },
  async confirm() {
    throw conductableError('UNSUPPORTED', 'dummy resolver')
  },
  async release() {},
}

async function waitForAgentToolsReady(access: AccessServiceHandle, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const probe = await access.authenticate({
      kind: 'hostCall',
      ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
      context: { agent: '__readiness-probe__' },
    })
    if (probe.ok || probe.error.code !== 'UNAVAILABLE' || !probe.error.message.includes('Ingress verifier unavailable')) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for agent-tools async plugin startup to register ingresses')
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

describe('M2 runtime joint gate: plugin registration order and unload/reload', () => {
  const ORDERS: ReadonlyArray<{ readonly label: string; readonly order: readonly CordisPluginName[] }> = [
    { label: 'session -> organization -> messaging -> agent-tools', order: ['session', 'organization', 'messaging', 'agent-tools'] },
    { label: 'agent-tools -> messaging -> organization -> session', order: ['agent-tools', 'messaging', 'organization', 'session'] },
    { label: 'organization -> agent-tools -> session -> messaging', order: ['organization', 'agent-tools', 'session', 'messaging'] },
    { label: 'messaging -> session -> agent-tools -> organization', order: ['messaging', 'session', 'agent-tools', 'organization'] },
  ]

  it.each(ORDERS)('resolves identical wired services for registration order $label', async ({ order }) => {
    const host = await composeCordisPlugins({ dirPrefix: 'l8-order', order })
    try {
      const access = host.ctx.get(ACCESS_SERVICE_KEY) as AccessServiceHandle | undefined
      const session = host.ctx.get(SESSION_SERVICE_KEY) as SessionRegistryV1 | undefined
      const org = host.ctx.get(ORGANIZATION_SERVICE_KEY)
      const msg = host.ctx.get(MESSAGING_SERVICE_KEY)

      expect(access).toBeDefined()
      expect(session).toBeDefined()
      expect(org).toBeDefined()
      expect(msg).toBeDefined()
      if (!access || !session) throw new Error('expected access and session services')
      await waitForAgentToolsReady(access)

      const owner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }))

      // Every domain view is wired and operational.
      const participants = unwrapOk(await owner.organization.query('participants', {}))
      expect(participants.items.length).toBeGreaterThanOrEqual(1)
      const inbox = unwrapOk(await owner.messaging.query('inbox', {}))
      expect(inbox.items).toEqual([])
      const sessions = unwrapOk(await owner.session.query('list', {}))
      expect(sessions.items).toEqual([])

      // Agent-tools DSH ingress and organization authority are both wired:
      // an unbound agent yields NOT_FOUND (not UNAVAILABLE or UNSUPPORTED).
      const unboundErr = unwrapErr(
        await access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'unbound-agent' },
        }),
      )
      expect(unboundErr.code).toBe('NOT_FOUND')

      // Agent-tools registered its ToolAttachmentResolverV1 on SessionRegistryV1 -> duplicate throws CONFLICT.
      expect(() => session.register('toolAttachmentResolver', DUMMY_RESOLVER)).toThrow()
    } finally {
      await host.dispose()
    }
  })

  it('releases subscriptions, bindings, ingresses, and tool attachments on unload and restores them on reload', async () => {
    const host = await composeCordisPlugins({
      dirPrefix: 'l8-unload',
      order: ['session', 'organization', 'messaging', 'agent-tools'],
    })
    const prov = createE2eFakeProvider({ id: 'fake:unload-prov', harness: 'unload' })

    try {
      const access = host.ctx.get(ACCESS_SERVICE_KEY) as AccessServiceHandle
      const session = host.ctx.get(SESSION_SERVICE_KEY) as SessionRegistryV1
      await waitForAgentToolsReady(access)
      const owner = unwrapOk(await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }))

      // Seed a participant + DSH binding so we can observe binding invalidation on org unload.
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('unload-seed-org'),
          changes: [
            { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker' },
            { kind: 'grantCapability', principalId: 'p_worker', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('unload-bind-worker'),
          participantId: 'p_worker',
          endpointRef: 'dsh:worker-1',
          primary: true,
        }),
      )
      const workerClient = unwrapOk(
        await access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'worker-1' },
        }),
      )
      expect(unwrapOk(await workerClient.messaging.query('inbox', {})).items).toEqual([])

      // Register provider and subscribe to session events.
      const disposeProv = session.register('provider', {
        id: prov.providerId,
        apiRange: '^1.0.0',
        capabilities: prov.provider.describe().supportedCapabilities,
        implementation: prov.provider,
      })
      const events: RuntimeEventV1[] = []
      const unsubSession = owner.session.subscribe({}, ev => events.push(ev))

      try {
        // 1. Unload agent-tools -> releases ToolAttachmentResolverV1 and MCP/DSH ingresses.
        await host.unload('agent-tools')
        expect(host.isLoaded('agent-tools')).toBe(false)

        // Resolver slot is now free (registering a fresh resolver succeeds instead of throwing CONFLICT).
        const disposeDummy = session.register('toolAttachmentResolver', DUMMY_RESOLVER)
        disposeDummy()

        // DSH ingress is no longer registered -> authenticating via hostCall fails closed.
        const afterToolsUnload = unwrapErr(
          await access.authenticate({
            kind: 'hostCall',
            ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
            context: { agent: 'worker-1' },
          }),
        )
        expect(['UNAVAILABLE', 'UNSUPPORTED', 'FORBIDDEN']).toContain(afterToolsUnload.code)

        // Reloading agent-tools restores both the DSH ingress and the tool attachment resolver.
        await host.load('agent-tools')
        await waitForAgentToolsReady(access)
        const reauthWorker = unwrapOk(
          await access.authenticate({
            kind: 'hostCall',
            ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
            context: { agent: 'worker-1' },
          }),
        )
        expect(unwrapOk(await reauthWorker.messaging.query('inbox', {})).items).toEqual([])
        expect(() => session.register('toolAttachmentResolver', DUMMY_RESOLVER)).toThrow()

        // Unload agent-tools again before tearing down messaging/organization/session.
        await host.unload('agent-tools')

        // 2. Unload messaging -> messaging view returns UNAVAILABLE; reload restores it for fresh clients.
        await host.unload('messaging')
        expect(host.ctx.get(MESSAGING_SERVICE_KEY)).toBeUndefined()
        expect(unwrapErr(await owner.messaging.query('inbox', {})).code).toBe('UNAVAILABLE')
        await host.load('messaging')
        expect(host.ctx.get(MESSAGING_SERVICE_KEY)).toBeDefined()
        const ownerAfterMsgReload = unwrapOk(
          await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
        )
        expect(unwrapOk(await ownerAfterMsgReload.messaging.query('inbox', {})).items).toEqual([])
        await host.unload('messaging')

        // 3. Unload organization -> org view returns UNAVAILABLE and participant-bound client is invalidated;
        //    reloading organization restores org queries for fresh clients cleanly.
        await host.unload('organization')
        expect(host.ctx.get(ORGANIZATION_SERVICE_KEY)).toBeUndefined()
        expect(unwrapErr(await owner.organization.query('participants', {})).code).toBe('UNAVAILABLE')
        expect(unwrapErr(await workerClient.session.query('list', {})).code).toBe('FORBIDDEN')
        await host.load('organization')
        expect(host.ctx.get(ORGANIZATION_SERVICE_KEY)).toBeDefined()
        const ownerAfterOrgReload = unwrapOk(
          await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
        )
        expect(unwrapOk(await ownerAfterOrgReload.organization.query('participants', {})).items.length).toBeGreaterThanOrEqual(2)
        await host.unload('organization')

        // 4. Unload session -> services removed, owner client invalidated, and provider subscriptions disposed.
        const eventCountBeforeUnload = events.length
        await host.unload('session')
        expect(host.ctx.get(ACCESS_SERVICE_KEY)).toBeUndefined()
        expect(host.ctx.get(SESSION_SERVICE_KEY)).toBeUndefined()
        expect(unwrapErr(await owner.session.query('list', {})).code).toBe('FORBIDDEN')

        // Emitting on the fake provider after session unload must deliver zero events to old subscribers.
        const ref = prov.seedObservedSession('after-unload')
        const afterUnloadObs = prov.getSession(ref)
        if (!afterUnloadObs) throw new Error('expected seeded observation')
        prov.emitRaw({
          kind: 'session.observed',
          providerInstanceId: prov.providerId,
          generation: prov.currentGeneration(),
          sequence: 999,
          occurredAt: nowIsoTimestamp(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: ref,
          observation: afterUnloadObs,
        })
        await flushMicrotasks()
        expect(events).toHaveLength(eventCountBeforeUnload)
      } finally {
        unsubSession()
        disposeProv()
      }
    } finally {
      prov.dispose()
      await host.dispose()
    }
  })

  it('restores managed and adopted ownership and re-resolves tool attachments across provider reload and host restart', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-reload-ownership' })
    const prov1 = createE2eFakeProvider({ id: 'fake:reload-prov', harness: 'reload', clock: stack.clock })
    const prov2 = createE2eFakeProvider({ id: 'fake:reload-prov', harness: 'reload', clock: stack.clock })
    const prov3 = createE2eFakeProvider({ id: 'fake:reload-prov', harness: 'reload', clock: stack.clock })
    let restarted: ComposedM2Stack | undefined

    try {
      const disposeProv1 = await stack.registerProvider(prov1.provider)
      const owner = await stack.authenticateOwner()

      // Create participant with attachment capability and issue a tool attachment ref.
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('reload-setup-org'),
          changes: [
            { kind: 'createParticipant', id: 'p_attached', participantKind: 'agent', name: 'Attached Agent' },
            { kind: 'grantCapability', principalId: 'p_attached', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )
      if (!stack.agentTools) throw new Error('expected agentTools in composed stack')
      const issued = unwrapOk(
        await stack.agentTools.attachments.issueAttachmentRef(
          {
            subject: { kind: 'localOwner', participantId: 'owner' },
            namespace: 'ns_local_owner' as never,
            check: () => ({ ok: true, value: undefined }),
            authorize: async () => ({ ok: true, value: undefined }),
            onInvalidated: () => () => {},
          },
          { participantId: 'p_attached' },
        ),
      )

      // 1. Create a managed session WITH a tool attachment.
      const createdManaged = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: prov1.providerId,
          requestId: asRequestId('reload-create-managed'),
          title: 'Managed Attached Session',
          toolAttachmentRef: issued,
        }),
      )
      const managedRef = createdManaged.created?.sessionRef
      if (!managedRef) throw new Error('expected managedRef')

      // 2. Seed two observed sessions; adopt one, leave the other observed.
      const adoptedRef = prov1.seedObservedSession('native-adopted-1')
      const observedRef = prov1.seedObservedSession('native-observed-1')
      await stack.session.reconcileProvider(prov1.providerId)

      unwrapOk(
        await owner.session.command('resume', {
          sessionId: adoptedRef.id,
          requestId: asRequestId('reload-adopt-1'),
          adopt: true,
        }),
      )
      await stack.session.reconcileProvider(prov1.providerId)

      expect(unwrapOk(await owner.session.query('get', { sessionId: managedRef.id })).ownership).toBe('managed')
      expect(unwrapOk(await owner.session.query('get', { sessionId: adoptedRef.id })).ownership).toBe('adopted')
      expect(unwrapOk(await owner.session.query('get', { sessionId: observedRef.id })).ownership).toBe('observed')

      // --- Phase A: Provider unload & reload (fresh provider instance discovers all 3 as observed) ---
      disposeProv1()
      prov2.seedObservedSession(managedRef.nativeId)
      prov2.seedObservedSession(adoptedRef.nativeId)
      prov2.seedObservedSession(observedRef.nativeId)

      const restoredCalls: Array<readonly OwnedSessionV1[]> = []
      const spyProv2: RuntimeProviderV1 = {
        ...prov2.provider,
        async restoreOwnership(owned) {
          restoredCalls.push(owned)
          await prov2.provider.restoreOwnership?.(owned)
        },
      }
      await stack.registerProvider(spyProv2)

      // SessionServiceV1 must have restored managed + adopted (and NOT observed) before discover().
      expect(restoredCalls).toHaveLength(1)
      const firstRestore = restoredCalls[0]
      if (!firstRestore) throw new Error('expected restoreOwnership call')
      const restoredByNative = new Map(firstRestore.map(o => [o.nativeId, o.ownership]))
      expect(restoredByNative.get(managedRef.nativeId)).toBe('managed')
      expect(restoredByNative.get(adoptedRef.nativeId)).toBe('adopted')
      expect(restoredByNative.has(observedRef.nativeId)).toBe(false)

      expect(unwrapOk(await owner.session.query('get', { sessionId: managedRef.id })).ownership).toBe('managed')
      expect(unwrapOk(await owner.session.query('get', { sessionId: adoptedRef.id })).ownership).toBe('adopted')
      expect(unwrapOk(await owner.session.query('get', { sessionId: observedRef.id })).ownership).toBe('observed')

      // Managed and adopted accept writes (with tool attachment re-resolved on prov2); observed remains read-only.
      expect(
        unwrapOk(
          await owner.session.command('send', {
            sessionId: managedRef.id,
            requestId: asRequestId('reload-send-managed-1'),
            content: 'after provider reload',
          }),
        ).state,
      ).toBe('completed')
      const prov2ManagedSend = prov2.dispatches.find(d => d.op === 'send' && d.sessionRef?.id === managedRef.id)
      expect(prov2ManagedSend?.toolAttachment).toBeDefined()
      expect(prov2ManagedSend?.toolAttachment?.launch.serverName).toBe('conductable')
      expect(
        unwrapOk(
          await owner.session.command('send', {
            sessionId: adoptedRef.id,
            requestId: asRequestId('reload-send-adopted-1'),
            content: 'after provider reload',
          }),
        ).state,
      ).toBe('completed')
      expect(
        unwrapErr(
          await owner.session.command('send', {
            sessionId: observedRef.id,
            requestId: asRequestId('reload-send-observed-1'),
            content: 'should remain forbidden',
          }),
        ).code,
      ).toBe('FORBIDDEN')

      // --- Phase B: Full host restart (new Access/Session/Org/Messaging/AgentTools + fresh provider) ---
      restarted = await stack.restart({ preserveSessionRepo: true })
      prov3.seedObservedSession(managedRef.nativeId)
      prov3.seedObservedSession(adoptedRef.nativeId)
      prov3.seedObservedSession(observedRef.nativeId)
      await restarted.registerProvider(prov3.provider)
      const restartedOwner = await restarted.authenticateOwner()

      expect(unwrapOk(await restartedOwner.session.query('get', { sessionId: managedRef.id })).ownership).toBe('managed')
      expect(unwrapOk(await restartedOwner.session.query('get', { sessionId: adoptedRef.id })).ownership).toBe('adopted')
      expect(unwrapOk(await restartedOwner.session.query('get', { sessionId: observedRef.id })).ownership).toBe('observed')

      // Sending on the previously attached session after full restart re-resolves a fresh MCP tool attachment.
      const sendAfterRestart = unwrapOk(
        await restartedOwner.session.command('send', {
          sessionId: managedRef.id,
          requestId: asRequestId('restart-send-attached'),
          content: 'cold resume with re-resolved attachment',
        }),
      )
      expect(sendAfterRestart.state).toBe('completed')
      const lastSendDispatch = prov3.dispatches.find(d => d.op === 'send' && d.sessionRef?.id === managedRef.id)
      expect(lastSendDispatch?.toolAttachment).toBeDefined()
      expect(lastSendDispatch?.toolAttachment?.launch.serverName).toBe('conductable')
    } finally {
      prov1.dispose()
      prov2.dispose()
      prov3.dispose()
      if (restarted) {
        await restarted.dispose({ removeDataDir: true })
      } else {
        await stack.dispose({ removeDataDir: true })
      }
    }
  })
})
