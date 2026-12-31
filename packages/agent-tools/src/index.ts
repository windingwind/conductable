/**
 * @conductable/agent-tools — DSH (Cordis) plugin entry (ADR-0006, ADR-0007, D300c–d).
 *
 * Registers `IngressVerifierV1`s (`endpointBinding` and `hostCall`) on `conductableAccessV1`,
 * registers `ToolAttachmentResolverV1` on `conductableSessionV1`, and serves the minimal
 * collaboration tools (`conductable_send`, `conductable_reply`, `conductable_ack`,
 * `conductable_inbox`) over loopback `mcp-stdio` (Codex/Claude) and native DSH host tools.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type AuthorityAdapterV1,
} from '@conductable/api-v1/access'
import { conductableError, fail } from '@conductable/api-v1/common'
import { SESSION_SERVICE_KEY, type SessionRegistryV1 } from '@conductable/api-v1/session'
import { EphemeralCredentialStore } from './domain/credential-store.js'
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
  type DshToolExecutionContext,
} from './public/runtime.js'

/** Cordis plugin name. */
export const name = 'conductable-agent-tools'

/** Optional access and session injections for ingress & tool-attachment registration. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [SESSION_SERVICE_KEY]: { required: false },
} as const

/** Optional plugin configuration for `@conductable/agent-tools`. */
export interface AgentToolsPluginConfig {
  readonly getAuthority?: () => AuthorityAdapterV1 | undefined
  readonly bindExecutionEndpoint?: BindExecutionEndpointFn
}

export {
  AGENT_TOOLS_DSH_INGRESS_ID,
  AGENT_TOOLS_MCP_INGRESS_ID,
  AGENT_TOOL_DESCRIPTORS,
  DEFAULT_CAPABILITY_PROFILE_REF,
  DEFAULT_TOOLSET_REF,
  EphemeralCredentialStore,
  createAgentToolsRuntime,
  createAttachmentController,
  endpointRefForSession,
  executeAgentTool,
  startLoopbackBroker,
  type AgentToolDescriptor,
  type AgentToolName,
  type AgentToolsRuntime,
  type AgentToolsRuntimeOptions,
  type AttachmentController,
  type BindExecutionEndpointFn,
  type DshToolExecutionContext,
  type LoopbackBroker,
}

/** Activate `@conductable/agent-tools`, register ingresses and resolver, and clean up on disposal. */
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
  })

  ctx.effect(() => async () => {
    closed = true
    await startPromise
    for (const dispose of disposers) dispose()
    if (runtimeRef) await runtimeRef.close()
  })
}
