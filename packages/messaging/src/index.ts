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
  parseBindingEndpointRef,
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
  /**
   * Explicit opt-in for isolated standalone tests running without `conductableRecoveryGateV1`
   * (ADR-0012 §2). Defaults to `false` (fail closed when gate is absent).
   */
  readonly allowStandaloneWithoutGate?: boolean
  /** Optional Stage 5 reporter handle invoked around the initial reconciliation + drain pass. */
  readonly recoveryReporter?: MessagingRecoveryReporter
}

const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry' as const

interface InternalRecoveryReporterRegistry {
  readonly registerOwner: (
    ownerId: string,
    stages: readonly ['outbox'],
  ) => {
    start(stage: 'outbox', detail?: Readonly<Record<string, unknown>>): void
    complete(
      stage: 'outbox',
      outcome: 'ready' | 'failed',
      detail?: Readonly<Record<string, unknown>>,
    ): void
  }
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
    let workerArmed = false
    let draining: Promise<void> | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let notifyEvents: ((events: readonly RecordedInboxEvent[]) => void) | undefined
    const abortController = new AbortController()
    const repository = new MessagingRepository(db, undefined, events => notifyEvents?.(events))

    const MAX_DRAIN_PASS_STEPS = 256
    const MAX_STARTUP_ITEM_REVISITS = 8
    const drainDueWork = async (): Promise<boolean> => {
      for (let step = 0; step < MAX_DRAIN_PASS_STEPS; step += 1) {
        if (stopped) return true
        const outcome = await runtime.worker.processOnce()
        if (outcome.kind === 'idle') return true
        // `deferred` moves the parked delivery's `nextAttemptAt` into the future, so continue
        // visiting remaining eligible due items within this bounded pass.
      }
      return false
    }

    const drainStartupBacklog = async (): Promise<void> => {
      const revisits = new Map<string, number>()
      while (!stopped) {
        let idle = false
        for (let step = 0; step < MAX_DRAIN_PASS_STEPS; step += 1) {
          if (stopped) return
          const outcome = await runtime.worker.processOnce()
          if (outcome.kind === 'idle') {
            idle = true
            break
          }
          if (outcome.kind === 'deferred' || outcome.kind === 'retried') {
            const count = (revisits.get(outcome.deliveryId) ?? 0) + 1
            if (count > MAX_STARTUP_ITEM_REVISITS) {
              throw new Error('Stage 5 startup drain did not converge')
            }
            revisits.set(outcome.deliveryId, count)
          }
        }
        if (idle || stopped) return
        // Yield between bounded chunks while continuing through the full restored backlog.
        await new Promise<void>(resolve => setImmediate(resolve))
      }
    }

    const kickDrain = () => {
      if (stopped || !workerArmed || draining) return
      let run: Promise<void> | undefined
      run = (async () => {
        try {
          await drainDueWork()
          if (!stopped) await runtime.worker.reconcileInDoubt()
        } catch (err) {
          ctx.logger?.warn?.(`conductable-messaging worker error: ${err instanceof Error ? err.name : 'unknown'}`)
        } finally {
          if (draining === run) {
            draining = undefined
          }
        }
      })()
      draining = run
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
    if (config?.allowStandaloneWithoutGate) {
      armWorkerLoop()
    } else if (gate) {
      // ADR-0012 §2: messaging MUST register as a counted Stage 5 owner before Stage 5 can complete.
      let reporter = config?.recoveryReporter
      if (!reporter) {
        const internalRegistry = (
          ctx as unknown as { get(key: string): InternalRecoveryReporterRegistry | undefined }
        ).get(RECOVERY_GATE_REPORTER_REGISTRY_KEY)
        if (internalRegistry) {
          const handle = internalRegistry.registerOwner('conductable-messaging', ['outbox'])
          reporter = {
            startOutbox: () => handle.start('outbox'),
            completeOutbox: (outcome, detail) => handle.complete('outbox', outcome, detail),
          }
        }
      }
      if (!reporter) {
        ctx.logger?.warn?.(
          'conductable-messaging failed closed: conductableRecoveryGateV1 is present without a Stage 5 reporter handle',
        )
      } else {
        const boundReporter = reporter
        // ADR-0012 Stage 5: wait for Stage 4 (`native-snapshot-reconcile`), run reconcileInDoubt +
        // full initial drain pass over eligible due restored work, report Stage 5 ready, then arm timer.
        let startupPromise: Promise<void> | undefined
        startupPromise = (async () => {
          let shouldArm = false
          try {
            const stage4 = await gate.waitFor('native-snapshot-reconcile', { signal: abortController.signal })
            if (stopped || (stage4.status !== 'ready' && stage4.status !== 'degraded')) return
            boundReporter.startOutbox()
            await runtime.worker.reconcileInDoubt()
            await drainStartupBacklog()
            if (stopped) return
            boundReporter.completeOutbox('ready')
            // ADR-0012 §1 row 5: wait for aggregate Stage 5 (`outbox`) readiness across all enabled
            // Stage 5 owners (e.g., messaging + coordination) before arming the recurring timer.
            const stage5 = await gate.waitFor('outbox', { signal: abortController.signal })
            if (stopped || stage5.status !== 'ready') return
            shouldArm = true
          } catch (err) {
            if (!stopped) {
              boundReporter.completeOutbox('failed', {
                error: err instanceof Error ? err.name : 'unknown',
              })
              ctx.logger?.warn?.(
                `conductable-messaging Stage 5 startup gate aborted: ${err instanceof Error ? err.name : 'unknown'}`,
              )
            }
          } finally {
            if (draining === startupPromise) {
              draining = undefined
            }
          }
          if (shouldArm && !stopped) {
            armWorkerLoop()
            kickDrain()
          }
        })()
        draining = startupPromise
      }
    } else {
      // ADR-0012 §2: fail closed by default when conductableRecoveryGateV1 is absent.
      ctx.logger?.warn?.('conductable-messaging failed closed: conductableRecoveryGateV1 is absent')
    }

    ctx.provide(MESSAGING_SERVICE_KEY, runtime.registry)

    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
    const disposers: Array<() => void> = []
    if (access) {
      disposers.push(access.register('view', runtime.viewProvider))
    }

    const waitForDraining = async (): Promise<void> => {
      const current = draining
      if (!current) return
      await current
      if (draining && draining !== current) {
        await waitForDraining()
      }
    }

    ctx.effect(() => async () => {
      stopped = true
      abortController.abort()
      if (timer) clearInterval(timer)
      for (const dispose of disposers) dispose()
      await waitForDraining()
      db.close()
    })
  } catch (err) {
    db.close()
    throw err
  }
}
