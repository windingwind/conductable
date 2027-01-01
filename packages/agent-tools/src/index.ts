/**
 * @conductable/agent-tools — DSH (Cordis) plugin entry (ADR-0006, ADR-0007, D300c–d).
 *
 * Registers `IngressVerifierV1`s (`endpointBinding` and `hostCall`) on `conductableAccessV1`,
 * registers `ToolAttachmentResolverV1` on `conductableSessionV1`, registers the 4 D300c tools
 * with DSH's documented `tools` service, and registers agent `EndpointTransportV1`s on
 * `conductableMessagingV1`, disposing all registrations cleanly on unload.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type AuthorityAdapterV1,
} from '@conductable/api-v1/access'
import { conductableError, fail } from '@conductable/api-v1/common'
import {
  MESSAGING_SERVICE_KEY,
  type EndpointProviderId,
  type MessagingRegistryV1,
} from '@conductable/api-v1/messaging'
import { SESSION_SERVICE_KEY, type SessionRegistryV1 } from '@conductable/api-v1/session'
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

/** Optional plugin configuration for `@conductable/agent-tools`. */
export interface AgentToolsPluginConfig {
  readonly getAuthority?: () => AuthorityAdapterV1 | undefined
  readonly bindExecutionEndpoint?: BindExecutionEndpointFn
  readonly getSessionClient?: SessionClientProvider
  readonly agentTransportIds?: readonly EndpointProviderId[]
  readonly correlationStore?: WakeCorrelationStore
  readonly correlationDbPath?: string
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

/** Activate `@conductable/agent-tools`, register ingresses, resolver, host tools, and agent transports. */
export function apply(ctx: Context, config?: AgentToolsPluginConfig): void {
  const disposers: Array<() => void> = []
  let closed = false
  let runtimeRef: AgentToolsRuntime | undefined

  let subscribedAuthority: AuthorityAdapterV1 | undefined
  let disposeInvalidation: (() => void) | undefined
  const getAuthorityWithSubscription = (): AuthorityAdapterV1 | undefined => {
    const current = config?.getAuthority?.()
    if (current && current !== subscribedAuthority && runtimeRef && !closed) {
      disposeInvalidation?.()
      subscribedAuthority = current
      const rt = runtimeRef
      disposeInvalidation = current.onBindingInvalidated(bindingId => rt.store.invalidateBinding(bindingId))
    }
    return current
  }

  const startPromise = createAgentToolsRuntime({
    getAccess: () => ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined,
    getAuthority: getAuthorityWithSubscription,
    bindExecutionEndpoint:
      config?.bindExecutionEndpoint
      ?? (async () => fail(conductableError('UNAVAILABLE', 'organization endpoint binder not configured'))),
  }).then(rt => {
    if (closed) {
      void rt.close()
      return
    }
    runtimeRef = rt
    whenService<AccessServiceV1>(
      ctx,
      ACCESS_SERVICE_KEY,
      access => {
        const d1 = access.register('ingress', rt.mcpIngress)
        const d2 = access.register('ingress', rt.dshIngress)
        return () => {
          d1()
          d2()
        }
      },
      disposers,
    )
    whenService<SessionRegistryV1>(
      ctx,
      SESSION_SERVICE_KEY,
      session => session.register('toolAttachmentResolver', rt.attachments.resolver),
      disposers,
    )
    getAuthorityWithSubscription()
    disposers.push(() => {
      disposeInvalidation?.()
      disposeInvalidation = undefined
      subscribedAuthority = undefined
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
    if (config?.getSessionClient) {
      const getSessionClient = config.getSessionClient
      const dbPath = config.correlationStore
        ? undefined
        : resolveWakeCorrelationDbPath(ctx, config.correlationDbPath)
      const ownedStore = config.correlationStore
        ? undefined
        : dbPath
          ? createSqliteWakeCorrelationStore(dbPath)
          : createInMemoryWakeCorrelationStore()
      const correlationStore = config.correlationStore ?? ownedStore
      if (ownedStore) disposers.push(() => ownedStore.close())
      whenService<MessagingRegistryV1>(
        ctx,
        MESSAGING_SERVICE_KEY,
        messaging => {
          const transportIds = config.agentTransportIds ?? DEFAULT_AGENT_TRANSPORT_IDS
          const transportDisposers = transportIds.map(id =>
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
          return () => {
            for (const d of transportDisposers) d()
          }
        },
        disposers,
      )
    }
  })

  ctx.effect(() => async () => {
    closed = true
    await startPromise
    for (const dispose of disposers) dispose()
    if (runtimeRef) await runtimeRef.close()
  })
}
