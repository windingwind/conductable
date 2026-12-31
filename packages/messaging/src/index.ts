/**
 * @conductable/messaging — DSH (Cordis) plugin entry.
 *
 * Provides `conductableMessagingV1` backed by a profile-scoped SQLite database
 * (ADR-0005), wires the outbox `DeliveryWorker` to the plugin lifecycle with clean
 * shutdown, and resolves recipient bindings to registered endpoints.
 */
import type { Context } from '@deepseek-ai/cordis'
import { MESSAGING_SERVICE_KEY, type MessagingServiceV1 } from '@conductable/api-v1/messaging'
import { ORGANIZATION_SERVICE_KEY, type OrganizationServiceV1 } from '@conductable/api-v1/organization'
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
  readonly pollIntervalMs?: number
}

export {
  DEFAULT_WAKEUP_POLICY,
  DeliveryWorker,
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

/** Activate `@conductable/messaging`, start the delivery worker loop, and register cleanup. */
export function apply(ctx: Context, config?: MessagingPluginConfig): void {
  const dbPath = resolveMessagingDbPath(ctx, config?.dbPath)
  const db = openMessagingDb(dbPath, config?.journalMode ?? 'WAL')
  try {
    let stopped = false
    let draining: Promise<void> | undefined
    const repository = new MessagingRepository(db)

    const kickDrain = () => {
      if (stopped || draining) return
      draining = (async () => {
        try {
          while (!stopped) {
            const outcome = await service.worker.processOnce()
            if (outcome.kind === 'idle' || outcome.kind === 'deferred') break
          }
          if (!stopped) await service.worker.reconcileInDoubt()
        } catch (err) {
          ctx.logger?.warn?.(`conductable-messaging worker error: ${err instanceof Error ? err.name : 'unknown'}`)
        } finally {
          draining = undefined
        }
      })()
    }

    const service = createMessagingService({
      repository,
      getOrganization: () => ctx.get(ORGANIZATION_SERVICE_KEY) as OrganizationServiceV1 | undefined,
      onWorkQueued: kickDrain,
      ...(config?.standaloneOwnerId !== undefined ? { standaloneOwnerId: config.standaloneOwnerId } : {}),
    })

    const timer = setInterval(kickDrain, config?.pollIntervalMs ?? 25)
    timer.unref()
    ctx.provide(MESSAGING_SERVICE_KEY, service)
    ctx.effect(() => async () => {
      stopped = true
      clearInterval(timer)
      if (draining) await draining
      db.close()
    })
  } catch (err) {
    db.close()
    throw err
  }
}
