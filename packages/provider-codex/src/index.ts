/**
 * `@conductable/provider-codex` — DSH (Cordis) plugin entry and public exports.
 *
 * Registers `CodexRuntimeProvider` with `conductableSessionV1` inside `ctx.effect` so plugin
 * reload or disposal fences the provider generation and terminates only the owned App Server child.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  asProviderInstanceId,
  SESSION_SERVICE_KEY,
  type SessionRegistryV1,
} from '@conductable/api-v1/session'
import { CODEX_SUPPORTED_CAPABILITIES } from './domain/session-mapper.js'
import { CodexRuntimeProvider } from './public/codex-provider.js'

export { CodexRuntimeProvider, type CodexProviderOptions } from './public/codex-provider.js'
export {
  adaptSessionClientToDecisionSessionPort,
  createCodexDecisionBridge,
  deriveStableExpiresAt,
  deterministicCodexApplyRequestId,
  deterministicCodexRequestDecisionId,
  mapCodexPendingRequestToDecisionInput,
  type CodexApplyDispatchResult,
  type CodexApproverApplyPort,
  type CodexDecisionApplyOutcome,
  type CodexDecisionBridge,
  type CodexDecisionBridgeOptions,
  type CodexDecisionCoordinationPort,
  type CodexDecisionSessionPort,
  type MapCodexRequestOptions,
} from './public/codex-decision-bridge.js'
export {
  CodexAppServerClient,
  CodexClientError,
  CodexRpcError,
  spawnCodexAppServer,
  type CloseInfo,
  type CodexAppServerClientOptions,
  type CodexClientErrorCode,
  type CodexTransport,
  type NotificationEnvelope,
  type ServerRequestEnvelope,
  type SpawnCodexOptions,
  type TraceFrame,
} from './infra/app-server-client.js'

/** Cordis plugin identifier matching `cordis.patch.yml`. */
export const name = 'conductable-provider-codex'

/** Required host services injected by Cordis before `apply()` runs. */
export const inject = [SESSION_SERVICE_KEY] as const

/** Package-private plugin configuration schema for `@conductable/provider-codex`. */
export interface CodexPluginConfig {
  /** Stable persisted provider instance ID; defaults to `"codex:local"`. */
  readonly providerInstanceId?: string
  /** Optional path to the `codex` binary; defaults to `"codex"`. */
  readonly codexBin?: string
  /** Optional default working directory for newly created Codex threads. */
  readonly defaultCwd?: string
}

/** Activates the Codex App Server provider plugin and registers it with `conductableSessionV1`. */
export function apply(ctx: Context, config: CodexPluginConfig = {}): void {
  const sessionRegistry = (ctx as unknown as Record<string, SessionRegistryV1 | undefined>)[
    SESSION_SERVICE_KEY
  ]
  if (!sessionRegistry) return

  const providerId = asProviderInstanceId(config.providerInstanceId ?? 'codex:local')
  const provider = new CodexRuntimeProvider({
    providerInstanceId: providerId,
    ...(config.defaultCwd !== undefined ? { defaultCwd: config.defaultCwd } : {}),
    ...(config.codexBin !== undefined ? { spawnOptions: { codexBin: config.codexBin } } : {}),
  })

  ctx.effect(() => {
    const unregister = sessionRegistry.register('provider', {
      id: providerId,
      apiRange: '^1.0.0',
      capabilities: CODEX_SUPPORTED_CAPABILITIES,
      namespace: name,
      implementation: provider,
    })
    return () => {
      unregister()
      void provider.dispose()
    }
  })
}
