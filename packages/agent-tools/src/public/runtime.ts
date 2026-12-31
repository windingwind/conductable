/**
 * Runtime assembly for `@conductable/agent-tools` (ADR-0006, ADR-0007, D300c–d).
 *
 * Combines:
 * - `IngressVerifierV1` for `endpointBinding` (Codex/Claude stdio MCP bridge, epoch required)
 * - `IngressVerifierV1` for `hostCall` (DSH native host tools, `ToolExecution.agent`)
 * - `ToolAttachmentResolverV1` + requester-bound `issueAttachmentRef`
 * - Loopback-only HTTP broker (`127.0.0.1`, ephemeral port)
 * - DSH native tool dispatcher returning `UNAVAILABLE` when organization is absent (D300d).
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import type {
  AccessServiceV1,
  AuthorityAdapterV1,
  IngressId,
  IngressVerifierV1,
} from '@conductable/api-v1/access'
import { conductableError, fail, isNonEmptyString, type ResultV1 } from '@conductable/api-v1/common'
import { EphemeralCredentialStore } from '../domain/credential-store.js'
import {
  createAttachmentController,
  type AttachmentController,
  type BindExecutionEndpointFn,
} from '../domain/resolver.js'
import { AGENT_TOOL_DESCRIPTORS, executeAgentTool, type AgentToolDescriptor } from '../domain/tool-schemas.js'
import { startLoopbackBroker, type LoopbackBroker } from '../infra/loopback-broker.js'

/** Ingress id registered for `endpointBinding` credentials (Codex/Claude MCP bridge). */
export const AGENT_TOOLS_MCP_INGRESS_ID = 'conductable-agent-tools:mcp' as IngressId

/** Ingress id registered for `hostCall` credentials (DSH native host tools). */
export const AGENT_TOOLS_DSH_INGRESS_ID = 'conductable-agent-tools:dsh' as IngressId

/** Minimal DSH native tool execution context shape (P0-C: `ToolExecution.agent`). */
export interface DshToolExecutionContext {
  readonly agent?: string | { readonly id?: string }
}

/** Documented DSH host tool registration specification (P0-C `ctx.tools.register`). */
export interface DshToolRegistrationSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly output: {
    readonly schema: Readonly<Record<string, unknown>>
    render(args: unknown, value: unknown): readonly { readonly type: 'text'; readonly text: string }[]
  }
  execute(args: unknown, exec: DshToolExecutionContext): Promise<ResultV1<unknown>>
}

/** Documented DSH host `tools` service surface (`ctx.get('tools')`). */
export interface DshHostToolsRegistry {
  register(spec: DshToolRegistrationSpec): () => void
}

/** Options for creating the `@conductable/agent-tools` runtime. */
export interface AgentToolsRuntimeOptions {
  readonly getAccess: () => AccessServiceV1 | undefined
  readonly getAuthority: () => AuthorityAdapterV1 | undefined
  readonly bindExecutionEndpoint: BindExecutionEndpointFn
  readonly bridgeCommand?: string
  readonly bridgeArgs?: readonly string[]
}

/** Assembled `@conductable/agent-tools` runtime handle. */
export interface AgentToolsRuntime {
  readonly store: EphemeralCredentialStore
  readonly mcpIngress: IngressVerifierV1
  readonly dshIngress: IngressVerifierV1
  readonly attachments: AttachmentController
  readonly broker: LoopbackBroker
  readonly toolDescriptors: readonly AgentToolDescriptor[]
  /** Execute a DSH native host tool using `hostContext` (`ToolExecution.agent`); returns `UNAVAILABLE` without org. */
  invokeDshNativeTool(hostContext: unknown, toolName: string, rawArgs: unknown): Promise<ResultV1<unknown>>
  /** Stop the loopback broker cleanly. */
  close(): Promise<void>
}

function defaultBridgePath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const sibling = join(here, '..', 'infra', 'mcp-stdio-bridge.js')
  if (existsSync(sibling)) return sibling
  return join(here, '..', '..', 'lib', 'infra', 'mcp-stdio-bridge.js')
}

/** Create and start the `@conductable/agent-tools` runtime (loopback broker + ingresses + resolver). */
export async function createAgentToolsRuntime(options: AgentToolsRuntimeOptions): Promise<AgentToolsRuntime> {
  const store = new EphemeralCredentialStore()
  const broker = await startLoopbackBroker(options.getAccess, AGENT_TOOLS_MCP_INGRESS_ID)

  const mcpIngress: IngressVerifierV1 = {
    id: AGENT_TOOLS_MCP_INGRESS_ID,
    accepts: ['endpointBinding'],
    async verify(credential) {
      if (credential.kind !== 'endpointBinding') return undefined
      return store.verifyActiveToken(credential.token)
    },
  }

  const dshIngress: IngressVerifierV1 = {
    id: AGENT_TOOLS_DSH_INGRESS_ID,
    accepts: ['hostCall'],
    async verify(credential) {
      if (credential.kind !== 'hostCall') return undefined
      const ctx = credential.context as DshToolExecutionContext | null | undefined
      if (!ctx || typeof ctx !== 'object') return undefined
      const agentId = typeof ctx.agent === 'string' ? ctx.agent : ctx.agent?.id
      if (!isNonEmptyString(agentId)) return undefined
      return { endpointRef: `dsh:${agentId}` }
    },
  }

  const attachments = createAttachmentController({
    store,
    getAuthority: options.getAuthority,
    getBrokerUrl: () => broker.url,
    bridgeCommand: options.bridgeCommand ?? process.execPath,
    bridgeArgs: options.bridgeArgs ?? [defaultBridgePath()],
    bindExecutionEndpoint: options.bindExecutionEndpoint,
  })

  return {
    store,
    mcpIngress,
    dshIngress,
    attachments,
    broker,
    toolDescriptors: AGENT_TOOL_DESCRIPTORS,
    async invokeDshNativeTool(hostContext: unknown, toolName: string, rawArgs: unknown): Promise<ResultV1<unknown>> {
      const access = options.getAccess()
      if (!access) return fail(conductableError('UNAVAILABLE', 'access service unavailable'))
      if (hostContext === undefined || hostContext === null) {
        return fail(conductableError('FORBIDDEN', 'missing DSH host tool execution context'))
      }
      const auth = await access.authenticate({
        kind: 'hostCall',
        ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
        context: hostContext,
      })
      if (!auth.ok) return auth
      return executeAgentTool(auth.value.messaging, toolName, rawArgs)
    },
    close: () => broker.close(),
  }
}
