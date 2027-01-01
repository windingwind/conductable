/**
 * `@conductable/session` — DSH (Cordis) plugin entry providing `conductableAccessV1` and
 * `conductableSessionV1` (ADR-0007 §2, §9; spec pp.16-17, 24).
 * Uses only `@conductable/api-v1` across conductable package boundaries and never imports providers.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY } from '@conductable/api-v1/access'
import { SESSION_SERVICE_KEY } from '@conductable/api-v1/session'
import { createAccessService } from './access/access-service.js'
import { FileOwnerSecretStore, InMemoryOwnerSecretStore, type OwnerSecretStore } from './access/owner-secret.js'
import { createSessionRegistry, type SessionLogger } from './public/service.js'

/** Cordis plugin name for `@conductable/session`. */
export const name = 'conductable-session'

const SAFE_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function resolveOwnerSecretStore(ctx: Context): OwnerSecretStore {
  const profile = ctx.get('profileContext') as { readonly name?: string } | undefined
  const dshPath = ctx.get('dshPath') as ((category: string, ...segments: string[]) => string) | undefined
  if (profile?.name && SAFE_PROFILE_NAME.test(profile.name) && typeof dshPath === 'function') {
    return new FileOwnerSecretStore(dshPath('data', 'profiles', profile.name, 'conductable-session', 'owner.secret'))
  }
  return new InMemoryOwnerSecretStore()
}

/** Activates `@conductable/session` in a Cordis host context, providing `conductableAccessV1` and `conductableSessionV1`. */
export function apply(ctx: Context): void {
  const logger: SessionLogger | undefined =
    typeof (ctx as { logger?: { warn?: (m: string) => void } }).logger?.warn === 'function'
      ? { warn: msg => (ctx as { logger: { warn(m: string): void } }).logger.warn(msg) }
      : undefined
  const access = createAccessService({ ownerSecretStore: resolveOwnerSecretStore(ctx) })
  const session = createSessionRegistry(logger ? { logger } : undefined)
  const disposeView = access.register('view', { kind: 'session', open: principal => session.openView(principal) })

  ctx.provide(ACCESS_SERVICE_KEY, access)
  ctx.provide(SESSION_SERVICE_KEY, session)
  ctx.effect(() => () => {
    disposeView()
    session.dispose()
    access.dispose()
  })
}

export {
  createAccessService,
  type AccessServiceHandle,
  type AccessServiceOptions,
} from './access/access-service.js'
export {
  FileOwnerSecretStore,
  InMemoryOwnerSecretStore,
  type OwnerSecretStore,
} from './access/owner-secret.js'
export {
  SESSION_STARTUP_PHASES,
  SessionStartupGate,
  checkRecoverySideEffect,
  runSessionStartup,
  type RecoveryGuardContext,
  type RecoverySideEffectCheckInput,
  type SessionStartupHooks,
  type SessionStartupPhase,
  type SessionStartupReport,
} from './domain/startup.js'
export {
  createSessionRegistry,
  type SessionLogger,
  type SessionRegistryHandle,
  type SessionRegistryOptions,
} from './public/service.js'
