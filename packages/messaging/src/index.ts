/**
 * @conductable/messaging — DSH (Cordis) plugin entry.
 *
 * Provides `MessagingRegistryV1` under `conductableMessagingV1`, registers the
 * bound messaging view provider on `conductableAccessV1` when present, wires the
 * outbox `DeliveryWorker` + `reconcileInDoubt` loop to the plugin lifecycle with
 * clean shutdown, and delivers durable inbox events to live subscribers.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY, type AccessServiceV1 } from '@conductable/api-v1/access'
import { MESSAGING_SERVICE_KEY, type MessagingRegistryV1 } from '@conductable/api-v1/messaging'
import { MessagingRepository, type RecordedInboxEvent } from './domain/repository.js'
import { DEFAULT_WAKEUP_POLICY, decideWakeup } from './domain/wakeup.js'
import { DeliveryWorker, type SenderRevalidator, type TargetRunningProbe } from './domain/worker.js'
import { openMessagingDb, resolveMessagingDbPath, type JournalMode } from './infra/sqlite.js'
import {
  createMessagingRuntime,
  parseBindingEndpointRef,
  type ActiveBindingsLookup,
  type MessagingRuntime,
  type MessagingRuntimeOptions,
  type TurnTriggerLookup,
} from './public/service.js'

/** Cordis plugin name. */
export const name = 'conductable-messaging'

/** Optional access service injection for registering the bound messaging view provider. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
} as const

/** Optional plugin configuration (explicit `dbPath` overrides the profile-scoped default). */
export interface MessagingPluginConfig {
  readonly dbPath?: string
  readonly journalMode?: JournalMode
  readonly standaloneOwnerId?: string
  readonly pollIntervalMs?: number
  readonly retryDelayMs?: number
  readonly lookupActiveBindings?: ActiveBindingsLookup
  readonly getTurnTrigger?: TurnTriggerLookup
  readonly isTargetRunning?: TargetRunningProbe
  readonly revalidateSender?: SenderRevalidator
  readonly onBeforeOutboxInsert?: () => void
}

export {
  DEFAULT_WAKEUP_POLICY,
  DeliveryWorker,
  MessagingRepository,
  createMessagingRuntime,
  decideWakeup,
  openMessagingDb,
  parseBindingEndpointRef,
  resolveMessagingDbPath,
  type ActiveBindingsLookup,
  type MessagingRuntime,
  type MessagingRuntimeOptions,
  type RecordedInboxEvent,
  type SenderRevalidator,
  type TargetRunningProbe,
  type TurnTriggerLookup,
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    conductableMessagingV1: MessagingRegistryV1
  }
}

/** Activate `@conductable/messaging`, start the delivery worker loop, and register cleanup. */
export function apply(ctx: Context, config?: MessagingPluginConfig): void {
  const dbPath = resolveMessagingDbPath(ctx, config?.dbPath)
  const db = openMessagingDb(dbPath, config?.journalMode ?? 'WAL')
  try {
    let stopped = false
    let draining: Promise<void> | undefined
    let notifyEvents: ((events: readonly RecordedInboxEvent[]) => void) | undefined
    const repository = new MessagingRepository(
      db,
      undefined,
      events => notifyEvents?.(events),
      config?.onBeforeOutboxInsert,
    )

    const kickDrain = () => {
      if (stopped || draining) return
      draining = (async () => {
        try {
          for (;;) {
            if (stopped) break
            const outcome = await runtime.worker.processOnce()
            if (outcome.kind === 'idle' || outcome.kind === 'deferred') break
          }
          if (!stopped) await runtime.worker.reconcileInDoubt()
        } catch (err) {
          ctx.logger?.warn?.(`conductable-messaging worker error: ${err instanceof Error ? err.name : 'unknown'}`)
        } finally {
          draining = undefined
        }
      })()
    }

    const runtime = createMessagingRuntime({
      repository,
      onWorkQueued: kickDrain,
      ...(config?.standaloneOwnerId !== undefined ? { standaloneOwnerId: config.standaloneOwnerId } : {}),
      ...(config?.lookupActiveBindings !== undefined ? { lookupActiveBindings: config.lookupActiveBindings } : {}),
      ...(config?.getTurnTrigger !== undefined ? { getTurnTrigger: config.getTurnTrigger } : {}),
      ...(config?.isTargetRunning !== undefined ? { isTargetRunning: config.isTargetRunning } : {}),
      ...(config?.revalidateSender !== undefined ? { revalidateSender: config.revalidateSender } : {}),
      ...(config?.retryDelayMs !== undefined ? { retryDelayMs: config.retryDelayMs } : {}),
    })
    notifyEvents = runtime.notifyInboxEvents

    const timer = setInterval(kickDrain, config?.pollIntervalMs ?? 25)
    timer.unref()
    ctx.provide(MESSAGING_SERVICE_KEY, runtime.registry)

    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
    const disposers: Array<() => void> = []
    if (access) {
      disposers.push(access.register('view', runtime.viewProvider))
    }

    ctx.effect(() => async () => {
      stopped = true
      clearInterval(timer)
      for (const dispose of disposers) dispose()
      if (draining) await draining
      db.close()
    })
  } catch (err) {
    db.close()
    throw err
  }
}
