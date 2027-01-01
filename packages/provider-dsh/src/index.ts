/**
 * `@conductable/provider-dsh` — Cordis plugin entry and public package exports (R01, R03, R05).
 *
 * Registers the native DSH `RuntimeProviderV1` with `conductableSessionV1` when mounted in a
 * DSH host, and unwinds registrations + owned handles cleanly on plugin dispose/reload.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  asProviderInstanceId,
  SESSION_SERVICE_KEY,
  type SessionRegistryV1,
} from '@conductable/api-v1/session'
import { createCordisDshHostPort } from './infra/dsh-host-port.js'
import { SUPPORTED_DSH_CAPABILITIES } from './public/dsh-capabilities.js'
import { createDshRuntimeProvider, type DshRuntimeProviderOptions } from './public/dsh-runtime-provider.js'

export { canonicalJsonRfc8785, computeActionDigest, mapDshHistoryEntry } from './domain/action-digest.js'
export { PendingRequestTracker, type ResolveRequestResult } from './domain/pending-requests.js'
export {
  adaptSessionClientToDecisionSessionPort,
  createDshDecisionBridge,
  deriveStableExpiresAt,
  deterministicDshApplyRequestId,
  deterministicDshRequestDecisionId,
  mapDshPendingRequestToDecisionInput,
  type DshApplyDispatchResult,
  type DshApproverApplyPort,
  type DshDecisionApplyOutcome,
  type DshDecisionBridge,
  type DshDecisionBridgeOptions,
  type DshDecisionCoordinationPort,
  type DshDecisionSessionPort,
  type MapDshRequestOptions,
} from './public/dsh-decision-bridge.js'
export {
  createCordisDshHostPort,
  type DshAgent,
  type DshAgentHandle,
  type DshApprovalOutcome,
  type DshApprovalRequest,
  type DshCreateAgentOptions,
  type DshHostPort,
  type DshPersistedSnapshot,
  type DshQuestionItem,
  type DshSession,
  type DshSessionEvent,
  type DshUserMessage,
  type DshUserQuestionAnswer,
  type DshUserQuestionRequest,
} from './infra/dsh-host-port.js'
export { buildDshCapabilities, SUPPORTED_DSH_CAPABILITIES } from './public/dsh-capabilities.js'
export {
  createDshRuntimeProvider,
  DshRuntimeProvider,
  type DshRuntimeProviderOptions,
} from './public/dsh-runtime-provider.js'

/** Cordis plugin name for `@conductable/provider-dsh`. */
export const name = 'conductable-provider-dsh'

/** Required DSH host services; `conductableSessionV1` is attached dynamically via `ctx.inject`. */
export const inject = ['agents', 'sessions', 'sessionPersistence'] as const

/** Plugin configuration schema defaults (package-private per CODE_STYLE §15). */
export interface ProviderDshConfig {
  /** Stable provider instance identifier; defaults to `'dsh:local'`. */
  readonly providerInstanceId?: string
  /** Optional default LLM provider route for newly created sessions. */
  readonly defaultLlmProvider?: string
  /** Optional default LLM model id for newly created sessions. */
  readonly defaultLlmModel?: string
}

/** Activates `@conductable/provider-dsh` inside a Cordis host context. */
export function apply(ctx: Context, config: ProviderDshConfig = {}): void {
  const providerId = asProviderInstanceId(config.providerInstanceId ?? 'dsh:local')
  const options: DshRuntimeProviderOptions = {
    providerInstanceId: providerId,
    ...(config.defaultLlmProvider ? { defaultLlmProvider: config.defaultLlmProvider } : {}),
    ...(config.defaultLlmModel ? { defaultLlmModel: config.defaultLlmModel } : {}),
  }
  const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), options)

  ctx.effect(() => () => provider.dispose())

  ctx.inject([SESSION_SERVICE_KEY], (subCtx) => {
    const sessionRegistry = (subCtx as unknown as Record<string, SessionRegistryV1 | undefined>)[
      SESSION_SERVICE_KEY
    ]
    if (!sessionRegistry) return
    subCtx.effect(() =>
      sessionRegistry.register('provider', {
        id: providerId,
        apiRange: '^1.0.0',
        capabilities: SUPPORTED_DSH_CAPABILITIES,
        namespace: name,
        implementation: provider,
      }),
    )
  })
}
