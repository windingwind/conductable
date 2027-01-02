/**
 * `@conductable/provider-claude` — DSH (Cordis) plugin entry and single public package entry point.
 *
 * Registers `ClaudeRuntimeProvider` against `conductableSessionV1` via Cordis `inject` and
 * re-exports only the public factory and configuration/transport types (`docs/CODE_STYLE.md` §1).
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  SESSION_SERVICE_KEY,
  type SessionRegistryV1,
} from '@conductable/api-v1/session'
import {
  CLAUDE_SUPPORTED_CAPABILITIES,
  resolveClaudeConfig,
  type ClaudeLogger,
  type ClaudeProviderConfig,
  type ClaudeRuntimeTransport,
} from './domain/types.js'
import { ClaudeSdkTransport } from './infra/sdk-transport.js'
import { ClaudeRuntimeProvider } from './public/claude-provider.js'

/** Cordis plugin name for `@conductable/provider-claude`. */
export const name = 'conductable-provider-claude'

/** Cordis services required by this plugin at activation time. */
export const inject = [SESSION_SERVICE_KEY] as const

/** Creates a `ClaudeRuntimeProvider` using either the real Claude Agent SDK or an injected transport. */
export function createClaudeProvider(
  config?: ClaudeProviderConfig,
  transport?: ClaudeRuntimeTransport,
  logger?: ClaudeLogger,
): ClaudeRuntimeProvider {
  const resolved = resolveClaudeConfig(config)
  const runtimeTransport = transport ?? new ClaudeSdkTransport(resolved, logger)
  return new ClaudeRuntimeProvider(runtimeTransport, config, logger)
}

/** Activates `@conductable/provider-claude` inside a Cordis host and registers with `conductableSessionV1`. */
export function apply(ctx: Context, config?: ClaudeProviderConfig): void {
  const logger = createCordisLogger(ctx)
  const services = ctx as unknown as Partial<Record<typeof SESSION_SERVICE_KEY, SessionRegistryV1>>
  const sessionRegistry = services[SESSION_SERVICE_KEY]
  if (!sessionRegistry) {
    logger.warn('conductable-provider-claude activation skipped: session registry unavailable')
    return
  }

  const provider = createClaudeProvider(config, undefined, logger)
  const desc = provider.describe()
  const unregister = sessionRegistry.register('provider', {
    id: desc.id,
    apiRange: '^1.0.0',
    capabilities: CLAUDE_SUPPORTED_CAPABILITIES,
    namespace: name,
    implementation: provider,
  })

  ctx.effect(() => () => {
    unregister()
    provider.dispose()
  })
}

function createCordisLogger(ctx: Context): ClaudeLogger {
  const host = ctx as unknown as {
    logger?: (scope: string) => {
      info?: (msg: string, ...args: unknown[]) => void
      warn?: (msg: string, ...args: unknown[]) => void
      error?: (msg: string, ...args: unknown[]) => void
    }
  }
  const scoped = typeof host.logger === 'function' ? host.logger(name) : undefined
  return {
    info: (msg, detail) => scoped?.info?.(msg, detail),
    warn: (msg, detail) => scoped?.warn?.(msg, detail),
    error: (msg, detail) => scoped?.error?.(msg, detail),
  }
}

export { ClaudeRuntimeProvider } from './public/claude-provider.js'
export {
  adaptSessionClientToClaudeDecisionPort,
  createClaudeDecisionBridge,
  deriveClaudeDecisionExpiresAt,
  deterministicClaudeApplyRequestId,
  deterministicClaudeRequestDecisionId,
  mapClaudePendingRequestToDecisionInput,
  type ClaudeApplyDispatchResult,
  type ClaudeApproverApplyPort,
  type ClaudeDecisionApplyOutcome,
  type ClaudeDecisionBridge,
  type ClaudeDecisionBridgeOptions,
  type ClaudeDecisionCoordinationPort,
  type ClaudeDecisionSessionPort,
  type MapClaudeRequestOptions,
} from './public/claude-decision-bridge.js'
export { ClaudeSdkTransport } from './infra/sdk-transport.js'
export {
  CLAUDE_RECONCILE_PHASES,
  reconcilePendingRequest,
  type ClaudePendingRequestResolution,
  type ClaudeReconcilePhase,
  type ClaudeReconciledPendingRequest,
  type ClaudeRestartReconcileInput,
  type ClaudeRestartReconcileReport,
  type ClaudeTranscriptSnapshot,
} from './domain/restart-reconcile.js'
export {
  CLAUDE_PROVIDER_VERSION,
  CLAUDE_RUNTIME_VERSION,
  CLAUDE_SUPPORTED_CAPABILITIES,
  DEFAULT_CLAUDE_PROVIDER_CONFIG,
  computeActionDigest,
  resolveClaudeConfig,
  type ClaudeLogger,
  type ClaudePermissionMode,
  type ClaudePermissionOutcome,
  type ClaudePermissionPrompt,
  type ClaudeProviderConfig,
  type ClaudeRuntimeTransport,
  type ClaudeSettingSource,
  type ClaudeStreamEvent,
  type ClaudeTurnHandle,
  type ClaudeTurnParams,
  type PersistedClaudeSession,
  type ResolvedClaudeProviderConfig,
} from './domain/types.js'
