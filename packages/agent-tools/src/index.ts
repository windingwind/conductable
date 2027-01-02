/**
 * @conductable/agent-tools — DSH (Cordis) plugin entry (ADR-0006, ADR-0007, D300c–d).
 *
 * Registers `IngressVerifierV1`s (`endpointBinding` and `hostCall`) on `conductableAccessV1`,
 * registers `ToolAttachmentResolverV1` on `conductableSessionV1`, registers the 4 D300c tools
 * with DSH's documented `tools` service, and registers agent `EndpointTransportV1`s on
 * `conductableMessagingV1`, disposing all registrations cleanly on unload.
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type AuthorityAdapterV1,
  type BoundClientV1,
} from '@conductable/api-v1/access'
import {
  asRequestId,
  conductableError,
  fail,
  isConductableErrorV1,
  type Cursor,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  MESSAGING_SERVICE_KEY,
  type EndpointProviderId,
  type MessagingRegistryV1,
} from '@conductable/api-v1/messaging'
import {
  SESSION_SERVICE_KEY,
  type SessionClientV1,
  type SessionRegistryV1,
} from '@conductable/api-v1/session'
import { EphemeralCredentialStore } from './domain/credential-store.js'
import {
  createAgentEndpointTransport,
  type AgentEndpointTransportOptions,
  type SessionClientProvider,
} from './domain/endpoint-transport.js'
import {
  DEFAULT_CAPABILITY_PROFILE_REF,
  DEFAULT_TOOLSET_REF,
  createAttachmentController,
  endpointRefForSession,
  type AttachmentController,
  type BindExecutionEndpointFn,
} from './domain/resolver.js'
import {
  AGENT_TOOL_DESCRIPTORS,
  executeAgentTool,
  type AgentToolDescriptor,
  type AgentToolExecutionTarget,
  type AgentToolName,
} from './domain/tool-schemas.js'
import { startLoopbackBroker, type LoopbackBroker } from './infra/loopback-broker.js'
import {
  createInMemoryWakeCorrelationStore,
  createSqliteWakeCorrelationStore,
  resolveWakeCorrelationDbPath,
  type WakeCorrelationRecord,
  type WakeCorrelationStatus,
  type WakeCorrelationStore,
} from './infra/wake-correlation-store.js'
import {
  AGENT_TOOLS_DSH_INGRESS_ID,
  AGENT_TOOLS_MCP_INGRESS_ID,
  createAgentToolsRuntime,
  type AgentToolsRuntime,
  type AgentToolsRuntimeOptions,
  type DshHostToolsRegistry,
  type DshToolExecutionContext,
  type DshToolRegistrationSpec,
} from './public/runtime.js'

/** Cordis plugin name. */
export const name = 'conductable-agent-tools'

/**
 * No mandatory top-level Cordis injections: `@deepseek-ai/cordis` 4.3.1-alpha.1 treats
 * every top-level `inject` key as required, so optional services (`conductableAccessV1`,
 * `conductableSessionV1`, `conductableMessagingV1`, and DSH `tools`) are attached via
 * `ctx.inject([key], ...)` inside `apply()` so activation never blocks when `tools` or
 * messaging is absent (L8 Cordis activation fix).
 */
export const inject = [] as const

/** Default agent transport provider ids registered when messaging + session client are configured. */
export const DEFAULT_AGENT_TRANSPORT_IDS: readonly EndpointProviderId[] = ['dsh', 'codex', 'claude']

/** Live dependency availability snapshot reported by `@conductable/agent-tools`. */
export interface AgentToolsDependencyStatus {
  readonly status: 'ready' | 'unavailable'
  readonly access: boolean
  readonly session: boolean
  readonly authority: boolean
  readonly messaging: boolean
  readonly missing: readonly string[]
}

/** Optional plugin configuration for `@conductable/agent-tools`. Production uses serializable keys only. */
export interface AgentToolsPluginConfig {
  readonly getAuthority?: () => AuthorityAdapterV1 | undefined
  readonly bindExecutionEndpoint?: BindExecutionEndpointFn
  readonly getSessionClient?: SessionClientProvider
  readonly agentTransportIds?: readonly EndpointProviderId[]
  readonly correlationStore?: WakeCorrelationStore
  readonly correlationDbPath?: string
  readonly onStatusChange?: (status: AgentToolsDependencyStatus) => void
}

type AccessWithOwnerSecret = AccessServiceV1 & {
  getOwnerSecret?: () => string
}

export {
  AGENT_TOOLS_DSH_INGRESS_ID,
  AGENT_TOOLS_MCP_INGRESS_ID,
  AGENT_TOOL_DESCRIPTORS,
  DEFAULT_CAPABILITY_PROFILE_REF,
  DEFAULT_TOOLSET_REF,
  EphemeralCredentialStore,
  createAgentEndpointTransport,
  createAgentToolsRuntime,
  createAttachmentController,
  createInMemoryWakeCorrelationStore,
  createSqliteWakeCorrelationStore,
  endpointRefForSession,
  executeAgentTool,
  resolveWakeCorrelationDbPath,
  startLoopbackBroker,
  type AgentEndpointTransportOptions,
  type AgentToolDescriptor,
  type AgentToolExecutionTarget,
  type AgentToolName,
  type AgentToolsRuntime,
  type AgentToolsRuntimeOptions,
  type AttachmentController,
  type BindExecutionEndpointFn,
  type DshHostToolsRegistry,
  type DshToolExecutionContext,
  type DshToolRegistrationSpec,
  type LoopbackBroker,
  type SessionClientProvider,
  type WakeCorrelationRecord,
  type WakeCorrelationStatus,
  type WakeCorrelationStore,
}

function whenService<T>(
  ctx: Context,
  key: string,
  onReady: (service: T, childCtx: Context) => () => void,
  disposers: Array<() => void>,
): void {
  const injectable = ctx as unknown as {
    inject?: (deps: readonly string[], callback: (child: Context) => void) => { dispose?: () => void } | undefined
  }
  if (typeof injectable.inject === 'function') {
    const fork = injectable.inject([key], childCtx => {
      const svc = childCtx.get(key) as T | undefined
      if (!svc) return
      const dispose = onReady(svc, childCtx)
      childCtx.effect(() => dispose)
    })
    if (fork?.dispose) disposers.push(() => fork.dispose?.())
    return
  }
  const svc = ctx.get(key) as T | undefined
  if (svc) disposers.push(onReady(svc, ctx))
}

function logUnavailable(reason: string): void {
  console.warn(`[conductable-agent-tools] UNAVAILABLE: ${reason}`)
}

async function verifyAgentParticipant(
  owner: BoundClientV1,
  participantId: string,
): Promise<ResultV1<void>> {
  let cursor: Cursor | undefined
  for (let pageCount = 0; pageCount < 100; pageCount += 1) {
    const res = await owner.organization.query('participants', {
      kind: 'agent',
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })
    if (!res.ok) return res
    if (res.value.items.some(p => p.id === participantId)) {
      return { ok: true, value: undefined }
    }
    if (!res.value.nextCursor || res.value.nextCursor === cursor) break
    cursor = res.value.nextCursor
  }
  return fail(
    conductableError('FORBIDDEN', `Execution endpoints can only be bound to agent participants (refused '${participantId}')`),
  )
}

/**
 * Creates a default `BindExecutionEndpointFn` that authenticates as the host local owner via
 * `getOwnerClient`, verifies the target participant has `kind === 'agent'` (refusing human
 * participants with `FORBIDDEN`), and invokes `organization.command('bindEndpoint', ...)`.
 * Retries once with a fresh owner client only on `UNAVAILABLE` or when the cached owner client
 * was invalidated (`!owner.check().ok`).
 */
export function createOwnerExecutionEndpointBinder(options: {
  readonly getOwnerClient: () => Promise<ResultV1<BoundClientV1>>
  readonly clearOwnerClient: () => void
  readonly logUnavailable?: (reason: string) => void
}): BindExecutionEndpointFn {
  const warn = options.logUnavailable ?? logUnavailable
  return async ({ participantId, endpointRef }) => {
    const attemptBind = async () => {
      const ownerRes = await options.getOwnerClient()
      if (!ownerRes.ok) return { res: ownerRes, invalidated: false }
      const owner = ownerRes.value
      const kindCheck = await verifyAgentParticipant(owner, participantId)
      if (!kindCheck.ok) {
        return { res: kindCheck, invalidated: !owner.check().ok }
      }
      const res = await owner.organization.command('bindEndpoint', {
        requestId: asRequestId(`agent-tools-bind:${participantId}:${endpointRef}:${randomUUID()}`),
        participantId,
        endpointRef,
        replaceActiveExecution: true,
      })
      return { res, invalidated: !owner.check().ok }
    }
    let attempt = await attemptBind()
    if (!attempt.res.ok && (attempt.res.error.code === 'UNAVAILABLE' || attempt.invalidated)) {
      options.clearOwnerClient()
      attempt = await attemptBind()
    }
    if (!attempt.res.ok && attempt.res.error.code === 'UNAVAILABLE') {
      options.clearOwnerClient()
      warn(`organization bindEndpoint failed (UNAVAILABLE): ${attempt.res.error.message}`)
    }
    return attempt.res
  }
}

/** Activate `@conductable/agent-tools`, register ingresses, resolver, host tools, and agent transports. */
export function apply(ctx: Context, config?: AgentToolsPluginConfig): void {
  const disposers: Array<() => void> = []
  let closed = false
  let runtimeRef: AgentToolsRuntime | undefined

  let currentAccess: AccessWithOwnerSecret | undefined
  let currentSession: SessionRegistryV1 | undefined
  let currentMessaging: MessagingRegistryV1 | undefined
  let currentAuthority: AuthorityAdapterV1 | undefined

  let subscribedAuthority: AuthorityAdapterV1 | undefined
  let disposeInvalidation: (() => void) | undefined

  let cachedOwnerClient: BoundClientV1 | undefined
  let cachedOwnerClientPromise: Promise<ResultV1<BoundClientV1>> | undefined
  let disposeOwnerClientInvalidation: (() => void) | undefined
  let lastLoggedMissing = ''

  const clearOwnerClient = (): void => {
    disposeOwnerClientInvalidation?.()
    disposeOwnerClientInvalidation = undefined
    cachedOwnerClient = undefined
    cachedOwnerClientPromise = undefined
  }

  const computeStatus = (): AgentToolsDependencyStatus => {
    const hasAccess = currentAccess !== undefined
    const hasSession = currentSession !== undefined || config?.getSessionClient !== undefined
    const hasAuthority = (config?.getAuthority?.() ?? currentAuthority) !== undefined
    const hasMessaging = currentMessaging !== undefined
    const missing: string[] = []
    if (!hasAccess) missing.push(ACCESS_SERVICE_KEY)
    if (!hasSession) missing.push(SESSION_SERVICE_KEY)
    if (!hasAuthority) missing.push('authority')
    if (!hasMessaging) missing.push(MESSAGING_SERVICE_KEY)
    return {
      status: missing.length === 0 ? 'ready' : 'unavailable',
      access: hasAccess,
      session: hasSession,
      authority: hasAuthority,
      messaging: hasMessaging,
      missing,
    }
  }

  const reportStatus = (): void => {
    const snapshot = computeStatus()
    config?.onStatusChange?.(snapshot)
    const missingKey = snapshot.missing.join(', ')
    if (snapshot.status === 'unavailable' && missingKey !== lastLoggedMissing) {
      lastLoggedMissing = missingKey
      logUnavailable(`missing dependencies: ${missingKey}`)
    } else if (snapshot.status === 'ready') {
      lastLoggedMissing = ''
    }
  }

  const syncAuthoritySubscription = (adapter: AuthorityAdapterV1 | undefined): void => {
    currentAuthority = adapter
    if (adapter === subscribedAuthority) {
      reportStatus()
      return
    }
    disposeInvalidation?.()
    disposeInvalidation = undefined
    subscribedAuthority = undefined
    clearOwnerClient()
    if (adapter && runtimeRef && !closed) {
      subscribedAuthority = adapter
      const rt = runtimeRef
      disposeInvalidation = adapter.onBindingInvalidated(bindingId => rt.store.invalidateBinding(bindingId))
    }
    reportStatus()
  }

  const getAuthorityWithSubscription = (): AuthorityAdapterV1 | undefined => {
    const resolved = config?.getAuthority ? config.getAuthority() : (currentAuthority ?? currentAccess?.getAuthority?.())
    if (resolved !== subscribedAuthority) {
      syncAuthoritySubscription(resolved)
    }
    return resolved
  }

  const getOwnerClient = async (): Promise<ResultV1<BoundClientV1>> => {
    const access = currentAccess
    if (!access) {
      const msg = `${ACCESS_SERVICE_KEY} is not available`
      logUnavailable(msg)
      return fail(conductableError('UNAVAILABLE', msg))
    }
    if (typeof access.getOwnerSecret !== 'function') {
      const msg = `${ACCESS_SERVICE_KEY} does not expose host owner secret`
      logUnavailable(msg)
      return fail(conductableError('UNAVAILABLE', msg))
    }
    if (cachedOwnerClient && cachedOwnerClient.check().ok) {
      return { ok: true, value: cachedOwnerClient }
    }
    if (cachedOwnerClientPromise) {
      return cachedOwnerClientPromise
    }
    clearOwnerClient()
    const authPromise = (async (): Promise<ResultV1<BoundClientV1>> => {
      const auth = await access.authenticate({
        kind: 'localOwner',
        secret: access.getOwnerSecret!(),
      })
      if (!auth.ok) {
        logUnavailable(`localOwner authentication failed (${auth.error.code}): ${auth.error.message}`)
        return auth
      }
      if (closed || currentAccess !== access) {
        return fail(conductableError('UNAVAILABLE', 'agent-tools access context changed during authentication'))
      }
      cachedOwnerClient = auth.value
      disposeOwnerClientInvalidation = auth.value.onInvalidated(() => {
        if (cachedOwnerClient === auth.value) clearOwnerClient()
      })
      return auth
    })()
    cachedOwnerClientPromise = authPromise
    const result = await authPromise
    if (cachedOwnerClientPromise === authPromise && !result.ok) {
      cachedOwnerClientPromise = undefined
    }
    return result
  }

  const defaultBindExecutionEndpoint = createOwnerExecutionEndpointBinder({
    getOwnerClient,
    clearOwnerClient,
    logUnavailable,
  })

  const defaultGetSessionClient: SessionClientProvider = async (): Promise<SessionClientV1 | undefined> => {
    if (!currentSession) {
      logUnavailable(`${SESSION_SERVICE_KEY} is not available for agent message wake`)
      return undefined
    }
    const ownerRes = await getOwnerClient()
    if (!ownerRes.ok) return undefined
    return ownerRes.value.session
  }

  const getSessionClient: SessionClientProvider = config?.getSessionClient ?? defaultGetSessionClient

  const startPromise = createAgentToolsRuntime({
    getAccess: () => currentAccess ?? (ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined),
    getAuthority: getAuthorityWithSubscription,
    bindExecutionEndpoint: config?.bindExecutionEndpoint ?? defaultBindExecutionEndpoint,
  }).then(rt => {
    if (closed) {
      void rt.close()
      return
    }
    runtimeRef = rt
    whenService<AccessWithOwnerSecret>(
      ctx,
      ACCESS_SERVICE_KEY,
      access => {
        currentAccess = access
        clearOwnerClient()
        const d1 = access.register('ingress', rt.mcpIngress)
        const d2 = access.register('ingress', rt.dshIngress)
        const dAuth = access.onAuthorityChanged
          ? access.onAuthorityChanged(adapter => {
              if (currentAccess === access) syncAuthoritySubscription(adapter)
            })
          : (() => {
              syncAuthoritySubscription(access.getAuthority?.())
              return () => {}
            })()
        reportStatus()
        return () => {
          dAuth()
          d1()
          d2()
          if (currentAccess === access) {
            currentAccess = undefined
            syncAuthoritySubscription(undefined)
          }
          clearOwnerClient()
          reportStatus()
        }
      },
      disposers,
    )
    whenService<SessionRegistryV1>(
      ctx,
      SESSION_SERVICE_KEY,
      session => {
        currentSession = session
        clearOwnerClient()
        const dResolver = session.register('toolAttachmentResolver', rt.attachments.resolver)
        reportStatus()
        return () => {
          dResolver()
          if (currentSession === session) currentSession = undefined
          clearOwnerClient()
          reportStatus()
        }
      },
      disposers,
    )
    if (config?.getAuthority) {
      syncAuthoritySubscription(config.getAuthority())
    }
    disposers.push(() => {
      disposeInvalidation?.()
      disposeInvalidation = undefined
      subscribedAuthority = undefined
      clearOwnerClient()
    })
    whenService<DshHostToolsRegistry>(
      ctx,
      'tools',
      hostTools => {
        const toolDisposers = rt.toolDescriptors.map(descriptor =>
          hostTools.register({
            name: descriptor.name,
            description: descriptor.description,
            parameters: descriptor.inputSchema,
            output: {
              schema: { type: 'object' },
              render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
            },
            execute: (args, exec) => rt.invokeDshNativeTool(exec, descriptor.name, args),
          }),
        )
        return () => {
          for (const d of toolDisposers) d()
        }
      },
      disposers,
    )
    const dbPath = config?.correlationStore
      ? undefined
      : resolveWakeCorrelationDbPath(ctx, config?.correlationDbPath)
    const ownedStore = config?.correlationStore
      ? undefined
      : dbPath
        ? createSqliteWakeCorrelationStore(dbPath)
        : createInMemoryWakeCorrelationStore()
    const correlationStore = config?.correlationStore ?? ownedStore
    if (ownedStore) disposers.push(() => ownedStore.close())
    whenService<MessagingRegistryV1>(
      ctx,
      MESSAGING_SERVICE_KEY,
      messaging => {
        currentMessaging = messaging
        const transportIds = config?.agentTransportIds ?? DEFAULT_AGENT_TRANSPORT_IDS
        const transportDisposers: Array<() => void> = []
        for (const id of transportIds) {
          try {
            transportDisposers.push(
              messaging.register(
                'endpoint',
                createAgentEndpointTransport({
                  id,
                  getSessionClient,
                  lookupSessionRef: rt.attachments.lookupSessionRef,
                  ...(correlationStore ? { correlationStore } : {}),
                }),
              ),
            )
          } catch (err) {
            if (isConductableErrorV1(err) && err.code === 'CONFLICT') {
              console.warn(
                `[conductable-agent-tools] CONFLICT: endpoint transport '${id}' is already registered; skipping default registration`,
              )
              continue
            }
            throw err
          }
        }
        reportStatus()
        return () => {
          for (const d of transportDisposers) d()
          if (currentMessaging === messaging) currentMessaging = undefined
          reportStatus()
        }
      },
      disposers,
    )
    reportStatus()
  })

  ctx.effect(() => async () => {
    closed = true
    await startPromise
    for (const dispose of disposers) dispose()
    clearOwnerClient()
    if (runtimeRef) await runtimeRef.close()
  })
}
