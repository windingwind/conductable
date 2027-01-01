/**
 * `@conductable/conductor` — optional, disable-able DSH (Cordis) plugin for event-driven
 * nested conductor automation using ordinary native DSH sessions (R05, ADR-0011).
 * Depends only on `@conductable/api-v1` (ADR-0003) and holds zero durable business truth.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  createConductorRuntime,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
} from './domain/conductor-runtime.js'

/** Cordis plugin name for `@conductable/conductor`. */
export const name = 'conductable-conductor'

/** Optional plugin configuration for `@conductable/conductor`. */
export interface ConductorPluginConfig {
  /** Configured conductor level bindings. */
  readonly bindings?: readonly ConductorBindingConfig[]
  /** When `false`, conductor stays inactive and manual approvals continue unaffected (spec p.28). */
  readonly enabled?: boolean
  /**
   * R08 Stage 5 readiness gate (spec p.32, ADR-0011 §4): when provided and `enabled !== false`,
   * `apply()` awaits this promise before calling `runtime.start()`, cancelling if disposed first.
   */
  readonly awaitOutboxReady?: () => Promise<void>
}

/** Activates `@conductable/conductor` inside a Cordis host, starting only after Stage 5 readiness. */
export function apply(ctx: Context, config?: ConductorPluginConfig): void {
  const logger = (ctx as { logger?: { warn?: (msg: string) => void } }).logger
  const warn = typeof logger?.warn === 'function' ? (msg: string) => logger.warn?.(msg) : undefined
  const runtime: ConductorRuntimeHandle = createConductorRuntime({
    bindings: config?.bindings ?? [],
    ...(config?.enabled !== undefined ? { enabled: config.enabled } : {}),
    ...(warn ? { warn } : {}),
  })
  let disposed = false

  if (config?.enabled !== false && config?.awaitOutboxReady) {
    void config
      .awaitOutboxReady()
      .then(() => {
        if (!disposed) runtime.start()
      })
      .catch(() => {
        warn?.('conductable-conductor: Stage 5 outbox readiness wait failed; automation stays inactive')
      })
  }

  ctx.effect(() => () => {
    disposed = true
    runtime.dispose()
  })
}

export {
  createConductorRuntime,
  formatConductorWakePrompt,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
  type ConductorRuntimeOptions,
} from './domain/conductor-runtime.js'
