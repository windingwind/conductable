/**
 * `@conductable/session` — DSH (Cordis) plugin entry providing `conductableSessionV1` (spec pp.16-17, 24).
 * Uses only `@conductable/api-v1` across conductable package boundaries and never imports providers.
 */
import type { Context } from '@deepseek-ai/cordis'
import { SESSION_SERVICE_KEY } from '@conductable/api-v1/session'
import { createSessionService, type SessionLogger } from './public/service.js'

/** Cordis plugin name for `@conductable/session`. */
export const name = 'conductable-session'

/** Activates `@conductable/session` in a Cordis host context and provides `conductableSessionV1`. */
export function apply(ctx: Context): void {
  const logger: SessionLogger | undefined =
    typeof (ctx as { logger?: { warn?: (m: string) => void } }).logger?.warn === 'function'
      ? { warn: msg => (ctx as { logger: { warn(m: string): void } }).logger.warn(msg) }
      : undefined
  const service = createSessionService(logger ? { logger } : undefined)
  ctx.provide(SESSION_SERVICE_KEY, service)
  ctx.effect(() => () => service.dispose())
}

export {
  createSessionService,
  type SessionLogger,
  type SessionServiceHandle,
  type SessionServiceOptions,
} from './public/service.js'
export {
  OWNER_CALLER,
  type AuthorityAdapter,
  type AuthorityDecision,
  type CallerIdentity,
  type SessionOperation,
} from './domain/policy.js'
