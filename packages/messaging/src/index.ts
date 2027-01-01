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
import { RECOVERY_GATE_SERVICE_KEY, type RecoveryGateObserverV1 } from '@conductable/api-v1/session'
import { MessagingRepository, type RecordedInboxEvent } from './domain/repository.js'
import { DEFAULT_WAKEUP_POLICY, decideWakeup } from './domain/wakeup.js'
import { DeliveryWorker, type SenderRevalidator, type TargetRunningProbe } from './domain/worker.js'
import { openMessagingDb, resolveMessagingDbPath, type JournalMode } from './infra/sqlite.js'
import {
  createMessagingRuntime,
  type ActiveBindingsLookup,
  type MessagingRuntime,
  type MessagingRuntimeOptions,
  type TurnTriggerLookup,
} from './public/service.js'

/** Cordis plugin name. */
export const name = 'conductable-messaging'

/** Optional access and recovery-gate service injections. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [RECOVERY_GATE_SERVICE_KEY]: { required: false },
} as const

/** Optional internal Stage 5 (`outbox`) reporter hooks wired by the host recovery coordinator (ADR-0012). */
export interface MessagingRecoveryReporter {
  readonly startOutbox: () => void
  readonly completeOutbox: (outcome: 'ready' | 'failed', detail?: Readonly<Record<string, unknown>>) => void
}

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
  /** Explicit opt-in for isolated tests running without `conductableRecoveryGateV1` (ADR-0012 §2). */
  readonly allowStandaloneWithoutGate?: boolean
  /** When true, fail closed (do not arm the delivery worker) if `conductableRecoveryGateV1` is absent. */
  readonly requireRecoveryGate?: boolean
  /** Optional Stage 5 reporter handle invoked around the initial reconciliation + drain pass. */
  readonly recoveryReporter?: MessagingRecoveryReporter
}

export {
  DEFAULT_WAKEUP_POLICY,
  DeliveryWorker,
  MessagingRepository,
  createMessagingRuntime,
  decideWakeup,
  openMessagingDb,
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
    let workerArmed = false
    let draining: Promise<void> | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let notifyEvents: ((events: readonly RecordedInboxEvent[]) => void) | undefined
    const abortController = new AbortController()
    const repository = new MessagingRepository(db, undefined, events => notifyEvents?.(events))

    const drainDueWork = async (): Promise<void> => {
      for (;;) {
        if (stopped) break
        const outcome = await runtime.worker.processOnce()
        if (outcome.kind === 'idle' || outcome.kind === 'deferred') break
      }
    }

    const kickDrain = () => {
      if (stopped || !workerArmed || draining) return
      draining = (async () => {
        try {
          await drainDueWork()
          if (!stopped) await runtime.worker.reconcileInDoubt()
        } catch (err) {
          ctx.logger?.warn?.(`conductable-messaging worker error: ${err instanceof Error ? err.name : 'unknown'}`)
        } finally {
          draining = undefined
        }
      })()
    }

    const armWorkerLoop = () => {
      if (stopped || workerArmed) return
      workerArmed = true
      timer = setInterval(kickDrain, config?.pollIntervalMs ?? 25)
      timer.unref()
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

    const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
    if (gate && !config?.allowStandaloneWithoutGate) {
      // ADR-0012 Stage 5: wait for Stage 4 (`native-snapshot-reconcile`), run reconcileInDoubt +
      // initial drain pass over eligible due restored work, report Stage 5 ready, then arm timer.
      draining = (async () => {
        try {
          const stage4 = await gate.waitFor('native-snapshot-reconcile', { signal: abortController.signal })
          if (stopped || (stage4.status !== 'ready' && stage4.status !== 'degraded')) return
          config?.recoveryReporter?.startOutbox()
          await runtime.worker.reconcileInDoubt()
          await drainDueWork()
          if (stopped) return
          config?.recoveryReporter?.completeOutbox('ready')
          armWorkerLoop()
        } catch (err) {
          if (!stopped) {
            config?.recoveryReporter?.completeOutbox('failed', {
              error: err instanceof Error ? err.name : 'unknown',
            })
            ctx.logger?.warn?.(
              `conductable-messaging Stage 5 startup gate aborted: ${err instanceof Error ? err.name : 'unknown'}`,
            )
          }
        } finally {
          draining = undefined
        }
      })()
    } else if (config?.requireRecoveryGate && !config?.allowStandaloneWithoutGate) {
      ctx.logger?.warn?.('conductable-messaging failed closed: conductableRecoveryGateV1 is absent')
    } else {
      armWorkerLoop()
    }

    ctx.provide(MESSAGING_SERVICE_KEY, runtime.registry)

    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
    const disposers: Array<() => void> = []
    if (access) {
      disposers.push(access.register('view', runtime.viewProvider))
    }

    ctx.effect(() => async () => {
      stopped = true
      abortController.abort()
      if (timer) clearInterval(timer)
      for (const dispose of disposers) dispose()
      if (draining) await draining
      db.close()
    })
  } catch (err) {
    db.close()
    throw err
  }
}
