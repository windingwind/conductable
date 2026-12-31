/**
 * @conductable/messaging — DSH (Cordis) plugin entry.
 *
 * Provides `conductableMessagingV1` backed by a profile-scoped SQLite database
 * (ADR-0005). Operates independently of coordination/conductor and optionally
 * integrates with `conductableOrganizationV1` via Cordis injection.
 */
import type { Context } from '@deepseek-ai/cordis'
import { MESSAGING_SERVICE_KEY, type MessagingServiceV1 } from '@conductable/api-v1/messaging'
import { ORGANIZATION_SERVICE_KEY, type OrganizationServiceV1 } from '@conductable/api-v1/organization'
import { MessagingError } from './domain/errors.js'
import { MessagingRepository } from './domain/repository.js'
import { DEFAULT_WAKEUP_POLICY, decideWakeup } from './domain/wakeup.js'
import { DeliveryWorker } from './domain/worker.js'
import { openMessagingDb, resolveMessagingDbPath, type JournalMode } from './infra/sqlite.js'
import { createMessagingService, type MessagingServiceHandle } from './public/service.js'

/** Cordis plugin name. */
export const name = 'conductable-messaging'

/** Optional organization authority service injection; fails closed to owner-only when absent. */
export const inject = {
  [ORGANIZATION_SERVICE_KEY]: { required: false },
} as const

/** Optional plugin configuration (explicit `dbPath` overrides the profile-scoped default). */
export interface MessagingPluginConfig {
  readonly dbPath?: string
  readonly journalMode?: JournalMode
  readonly standaloneOwnerId?: string
}

export {
  DEFAULT_WAKEUP_POLICY,
  DeliveryWorker,
  MessagingError,
  MessagingRepository,
  createMessagingService,
  decideWakeup,
  openMessagingDb,
  resolveMessagingDbPath,
  type MessagingServiceHandle,
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    conductableMessagingV1: MessagingServiceV1
  }
}

/** Activate `@conductable/messaging` and register `conductableMessagingV1` on `ctx`. */
export function apply(ctx: Context, config?: MessagingPluginConfig): void {
  const dbPath = resolveMessagingDbPath(ctx, config?.dbPath)
  const db = openMessagingDb(dbPath, config?.journalMode ?? 'WAL')
  try {
    const repository = new MessagingRepository(db)
    const service = createMessagingService({
      repository,
      getOrganization: () => ctx.get(ORGANIZATION_SERVICE_KEY) as OrganizationServiceV1 | undefined,
      ...(config?.standaloneOwnerId !== undefined ? { standaloneOwnerId: config.standaloneOwnerId } : {}),
    })
    ctx.provide(MESSAGING_SERVICE_KEY, service)
    ctx.effect(() => () => {
      db.close()
    })
  } catch (err) {
    db.close()
    throw err
  }
}
