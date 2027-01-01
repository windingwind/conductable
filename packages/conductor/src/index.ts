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
  /** When `true`, starts subscriptions immediately on activation; defaults to `false` (R08 startup order). */
  readonly autoStart?: boolean
}

/** Activates `@conductable/conductor` inside a Cordis host and registers cleanup on dispose. */
export function apply(ctx: Context, config?: ConductorPluginConfig): void {
  const logger = (ctx as { logger?: { warn?: (msg: string) => void } }).logger
  const runtime: ConductorRuntimeHandle = createConductorRuntime({
    bindings: config?.bindings ?? [],
    ...(config?.enabled !== undefined ? { enabled: config.enabled } : {}),
    ...(typeof logger?.warn === 'function' ? { warn: msg => logger.warn?.(msg) } : {}),
  })
  if (config?.autoStart === true) runtime.start()
  ctx.effect(() => () => {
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
