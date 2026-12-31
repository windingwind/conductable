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
  type AgentToolName,
} from './domain/tool-schemas.js'
import { startLoopbackBroker, type LoopbackBroker } from './infra/loopback-broker.js'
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

/** Optional access, session, messaging, and DSH host tools injections. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [SESSION_SERVICE_KEY]: { required: false },
  [MESSAGING_SERVICE_KEY]: { required: false },
  tools: { required: false },
} as const

/** Default agent transport provider ids registered when messaging + session client are configured. */
export const DEFAULT_AGENT_TRANSPORT_IDS: readonly EndpointProviderId[] = ['dsh', 'codex', 'claude']

/** Optional plugin configuration for `@conductable/agent-tools`. */
export interface AgentToolsPluginConfig {
  readonly getAuthority?: () => AuthorityAdapterV1 | undefined
  readonly bindExecutionEndpoint?: BindExecutionEndpointFn
  readonly getSessionClient?: SessionClientProvider
  readonly agentTransportIds?: readonly EndpointProviderId[]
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
  endpointRefForSession,
  executeAgentTool,
  startLoopbackBroker,
  type AgentEndpointTransportOptions,
  type AgentToolDescriptor,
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
}

/** Activate `@conductable/agent-tools`, register ingresses, resolver, host tools, and agent transports. */
export function apply(ctx: Context, config?: AgentToolsPluginConfig): void {
  const disposers: Array<() => void> = []
  let closed = false
  let runtimeRef: AgentToolsRuntime | undefined

  const startPromise = createAgentToolsRuntime({
    getAccess: () => ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined,
    getAuthority: config?.getAuthority ?? (() => undefined),
    bindExecutionEndpoint:
      config?.bindExecutionEndpoint
      ?? (async () => fail(conductableError('UNAVAILABLE', 'organization endpoint binder not configured'))),
  }).then(rt => {
    if (closed) {
      void rt.close()
      return
    }
    runtimeRef = rt
    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
    if (access) {
      disposers.push(access.register('ingress', rt.mcpIngress))
      disposers.push(access.register('ingress', rt.dshIngress))
    }
    const session = ctx.get(SESSION_SERVICE_KEY) as SessionRegistryV1 | undefined
    if (session) {
      disposers.push(session.register('toolAttachmentResolver', rt.attachments.resolver))
    }
    const authority = config?.getAuthority?.()
    if (authority) {
      disposers.push(authority.onBindingInvalidated(bindingId => rt.store.invalidateBinding(bindingId)))
    }
    const hostTools = ctx.get('tools') as DshHostToolsRegistry | undefined
    if (hostTools) {
      for (const descriptor of rt.toolDescriptors) {
        disposers.push(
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
      }
    }
    const messaging = ctx.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1 | undefined
    if (messaging && config?.getSessionClient) {
      const transportIds = config.agentTransportIds ?? DEFAULT_AGENT_TRANSPORT_IDS
      for (const id of transportIds) {
        disposers.push(
          messaging.register(
            'endpoint',
            createAgentEndpointTransport({ id, getSessionClient: config.getSessionClient }),
          ),
        )
      }
    }
  })

  ctx.effect(() => async () => {
    closed = true
    await startPromise
    for (const dispose of disposers) dispose()
    if (runtimeRef) await runtimeRef.close()
  })
}
