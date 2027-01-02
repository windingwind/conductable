/**
 * ADR-0012 Boot 2 recovery-gate wiring for `@conductable/coordination` (`REC-01`, spec p.32).
 *
 * Joins `conductableRecoveryGateV1` / `__conductableRecoveryGateReporterRegistry` using the same
 * owner-registration contract as `@conductable/messaging`:
 * - Stage 1 (`migration-backup`): registered BEFORE opening `coordination.sqlite` and
 *   `coordination-decisions.sqlite`; DB/migration errors fail Stage 1 closed.
 * - Stage 5 (`outbox`): awaits `gate.waitFor('native-snapshot-reconcile')`, runs
 *   `runtime.reconcileAfterRestart()` and an initial bounded `runtime.processOutboxOnce()` drain
 *   (task outbox + pending decision apply-dispatch), reports Stage 5 `ready`, awaits aggregate
 *   Stage 5 readiness across all Stage 5 owners, then arms the recurring outbox poll timer.
 * - Fails closed when `conductableRecoveryGateV1` is absent (unless `allowStandaloneWithoutGate`)
 *   or when the prior stage is not `ready`/`degraded`, and cancels cleanly on dispose.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'
import type { RestartReconcileOptions } from '../domain/repository.js'
import type { CoordinationRuntime } from './service.js'
import { classifySafeErrorLabel } from './safe-error-label.js'

const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry' as const
const COORDINATION_OWNER_ID = 'conductable-coordination' as const
const MAX_DRAIN_PASS_STEPS = 256
const MAX_STARTUP_DRAIN_STEPS = 1024

/** Optional Stage 5 (`outbox`) reporter hooks wired by the host recovery coordinator (ADR-0012). */
export interface CoordinationRecoveryReporter {
  readonly startOutbox: () => void
  readonly completeOutbox: (outcome: 'ready' | 'failed', detail?: Readonly<Record<string, unknown>>) => void
}

interface InternalRecoveryStageHandle {
  start(stage: RestartRecoveryStageV1, detail?: Readonly<Record<string, unknown>>): void
  complete(
    stage: RestartRecoveryStageV1,
    outcome: 'ready' | 'degraded' | 'failed',
    detail?: Readonly<Record<string, unknown>>,
  ): void
}

interface InternalRecoveryReporterRegistry {
  readonly registerOwner: (
    ownerId: string,
    stages: readonly RestartRecoveryStageV1[],
  ) => InternalRecoveryStageHandle
}

interface ContextLoggerLike {
  logger?: {
    warn?: (msg: string) => void
  }
}

/** Handle returned by `registerCoordinationStage1Owner` around DB open/migration. */
export interface CoordinationStage1Registration {
  readonly gate: RecoveryGateObserverV1 | undefined
  readonly internalRegistry: InternalRecoveryReporterRegistry | undefined
  readonly earlyStage5Reporter: CoordinationRecoveryReporter | undefined
  completeStage1Ready(): void
  completeStage1Failed(err: unknown): void
}

function isGateCancellationError(err: unknown): boolean {
  try {
    if (!err || typeof err !== 'object') return false
    const e = err as { code?: unknown; name?: unknown }
    return e.code === 'UNAVAILABLE' || e.name === 'AbortError'
  } catch {
    return false
  }
}

function safeCompleteOutbox(
  reporter: CoordinationRecoveryReporter,
  outcome: 'ready' | 'failed',
  detail?: Readonly<Record<string, unknown>>,
): void {
  try {
    reporter.completeOutbox(outcome, detail)
  } catch {
    // Isolate reporter errors (e.g. gate disposed concurrently) from detached startup promises.
  }
}

function warnLog(ctx: Context, message: string): void {
  try {
    ;(ctx as unknown as ContextLoggerLike).logger?.warn?.(message)
  } catch {
    // Isolate throwing logger implementations.
  }
}

/**
 * Registers `@conductable/coordination` as a Stage 1 (`migration-backup`) owner (and Stage 5
 * `outbox` owner when still open) BEFORE opening `coordination.sqlite` and
 * `coordination-decisions.sqlite` so any schema/migration failure fails Stage 1 closed.
 */
export function registerCoordinationStage1Owner(
  ctx: Context,
  hasExplicitReporter: boolean,
): CoordinationStage1Registration {
  const ctxGetter = ctx as unknown as { get?: (key: string) => unknown }
  const gate = typeof ctxGetter.get === 'function'
    ? (ctxGetter.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined)
    : undefined
  const internalRegistry = typeof ctxGetter.get === 'function'
    ? (ctxGetter.get(RECOVERY_GATE_REPORTER_REGISTRY_KEY) as InternalRecoveryReporterRegistry | undefined)
    : undefined

  let earlyHandle: InternalRecoveryStageHandle | undefined
  let registeredStage1 = false
  let registeredStage5 = false

  if (gate && internalRegistry) {
    const preSnap = gate.snapshot()
    const preStage1 = preSnap.stages.find((s) => s.stage === 'migration-backup')?.status
    const preStage5 = preSnap.stages.find((s) => s.stage === 'outbox')?.status
    if (preStage1 === 'pending' || preStage1 === 'running') {
      const stagesToOwn: RestartRecoveryStageV1[] =
        !hasExplicitReporter && (preStage5 === 'pending' || preStage5 === 'running')
          ? ['migration-backup', 'outbox']
          : ['migration-backup']
      try {
        earlyHandle = internalRegistry.registerOwner(COORDINATION_OWNER_ID, stagesToOwn)
        registeredStage1 = true
        registeredStage5 = stagesToOwn.includes('outbox')
        earlyHandle.start('migration-backup')
      } catch {
        // If Stage 1 closed concurrently, normal Stage 5 registration below handles it.
      }
    }
  }

  const earlyStage5Reporter: CoordinationRecoveryReporter | undefined =
    earlyHandle && registeredStage5
      ? {
          startOutbox: () => earlyHandle.start('outbox'),
          completeOutbox: (outcome, detail) => earlyHandle.complete('outbox', outcome, detail),
        }
      : undefined

  return {
    gate,
    internalRegistry,
    earlyStage5Reporter,
    completeStage1Ready() {
      if (!earlyHandle || !registeredStage1) return
      try {
        earlyHandle.complete('migration-backup', 'ready')
      } catch {
        // Ignore if gate was disposed concurrently.
      }
    },
    completeStage1Failed(err: unknown) {
      if (!earlyHandle || !registeredStage1) return
      try {
        earlyHandle.complete('migration-backup', 'failed', {
          error: classifySafeErrorLabel(err),
        })
      } catch {
        // Ignore gate errors while propagating the storage failure.
      }
    },
  }
}

/** Options for `startCoordinationStage5Gate`. */
export interface StartCoordinationStage5Options {
  readonly ctx: Context
  readonly runtime: CoordinationRuntime
  readonly stage1: CoordinationStage1Registration
  readonly recoveryReporter?: CoordinationRecoveryReporter
  readonly allowStandaloneWithoutGate?: boolean
  readonly pollIntervalMs?: number
  readonly restartReconcileOptions?: RestartReconcileOptions
  /** Snapshot of lease IDs already persisted when this boot opened SQLite (pre-restart leases). */
  readonly restoredLeaseIds?: ReadonlySet<string>
  /** Invoked when Stage 5 reaches aggregate readiness (or standalone/hot-reload arms). */
  readonly onOutboxReady?: () => void
}

/** Lifecycle handle returned by `startCoordinationStage5Gate`. */
export interface CoordinationStage5Controller {
  /** Cancels any pending gate wait, stops the recurring outbox timer, and awaits in-flight work if any. */
  dispose(): Promise<void> | void
}

/**
 * Starts the ADR-0012 Stage 5 (`outbox`) gated recovery & outbox loop for `@conductable/coordination`.
 * Fails closed when `conductableRecoveryGateV1` is absent (unless `allowStandaloneWithoutGate`) or
 * when Stage 4 (`native-snapshot-reconcile`) does not reach `ready`/`degraded`.
 */
export function startCoordinationStage5Gate(
  options: StartCoordinationStage5Options,
): CoordinationStage5Controller {
  const { ctx, runtime, stage1 } = options
  const { gate, internalRegistry } = stage1
  let stopped = false
  let workerArmed = false
  let draining: Promise<void> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const abortController = new AbortController()

  const drainDueWork = async (): Promise<void> => {
    for (let step = 0; step < MAX_DRAIN_PASS_STEPS; step += 1) {
      if (stopped) return
      try {
        const outcome = await runtime.processOutboxOnce()
        if (outcome === 'idle') return
      } catch (err) {
        warnLog(ctx, `conductable-coordination outbox error: ${classifySafeErrorLabel(err)}`)
      }
    }
  }

  const drainStartupBacklog = async (): Promise<void> => {
    let totalSteps = 0
    while (!stopped) {
      let idle = false
      for (let step = 0; step < MAX_DRAIN_PASS_STEPS; step += 1) {
        if (stopped) return
        const outcome = await runtime.processOutboxOnce({ ignoreBackoff: true })
        if (outcome === 'idle') {
          idle = true
          break
        }
        totalSteps += 1
        if (totalSteps > MAX_STARTUP_DRAIN_STEPS) {
          throw new Error('Stage 5 coordination startup drain did not converge')
        }
      }
      if (idle || stopped) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  const kickDrain = () => {
    if (stopped || !workerArmed || draining) return
    let run: Promise<void> | undefined
    run = (async () => {
      try {
        await drainDueWork()
      } catch (err) {
        warnLog(ctx, `conductable-coordination outbox error: ${classifySafeErrorLabel(err)}`)
      } finally {
        if (draining === run) draining = undefined
      }
    })()
    draining = run
  }

  const armOutboxLoop = () => {
    if (stopped || workerArmed) return
    workerArmed = true
    options.onOutboxReady?.()
    timer = setInterval(kickDrain, options.pollIntervalMs ?? 25)
    timer.unref()
  }

  const runHotReloadStartup = () => {
    let reloadPromise: Promise<void> | undefined
    reloadPromise = (async () => {
      let shouldArm = false
      try {
        if (stopped) return
        // Same-host plugin reload: reclaim only expired leases or leases from dead generations,
        // never live unexpired leases held by currently running work.
        runtime.reconcileAfterRestart({
          ...options.restartReconcileOptions,
          fenceUnknownProviderGenerations: false,
        })
        await drainStartupBacklog()
        if (stopped) return
        shouldArm = true
      } catch (err) {
        if (!stopped) {
          warnLog(
            ctx,
            `conductable-coordination hot-reload reconcile aborted: ${classifySafeErrorLabel(err)}`,
          )
        }
      } finally {
        if (draining === reloadPromise) draining = undefined
      }
      if (shouldArm && !stopped) {
        armOutboxLoop()
        kickDrain()
      }
    })()
    draining = reloadPromise
  }

  if (gate) {
    const outboxStatus = gate.snapshot().stages.find((s) => s.stage === 'outbox')?.status
    if (outboxStatus === 'ready') {
      runHotReloadStartup()
    } else if (outboxStatus === 'failed') {
      warnLog(ctx, 'conductable-coordination failed closed: Stage 5 (outbox) is already failed')
    } else {
      let reporter = options.recoveryReporter ?? stage1.earlyStage5Reporter
      let fellBackToReload = false
      if (!reporter && internalRegistry) {
        try {
          const handle = internalRegistry.registerOwner(COORDINATION_OWNER_ID, ['outbox'])
          reporter = {
            startOutbox: () => handle.start('outbox'),
            completeOutbox: (outcome, detail) => handle.complete('outbox', outcome, detail),
          }
        } catch (err) {
          const currentOutbox = gate.snapshot().stages.find((s) => s.stage === 'outbox')?.status
          if (currentOutbox === 'ready') {
            fellBackToReload = true
            runHotReloadStartup()
          } else {
            warnLog(
              ctx,
              `conductable-coordination failed closed: could not register Stage 5 owner (${classifySafeErrorLabel(err)})`,
            )
          }
        }
      }
      if (!fellBackToReload && !reporter) {
        warnLog(
          ctx,
          'conductable-coordination failed closed: conductableRecoveryGateV1 is present without a Stage 5 reporter handle',
        )
      } else if (!fellBackToReload && reporter) {
        const boundReporter = reporter
        let startupPromise: Promise<void> | undefined
        startupPromise = (async () => {
          let shouldArm = false
          try {
            let stage4: Awaited<ReturnType<RecoveryGateObserverV1['waitFor']>>
            try {
              stage4 = await gate.waitFor('native-snapshot-reconcile', {
                signal: abortController.signal,
              })
            } catch (err) {
              if (!stopped && !abortController.signal.aborted && !isGateCancellationError(err)) {
                warnLog(
                  ctx,
                  `conductable-coordination Stage 4 wait aborted: ${classifySafeErrorLabel(err)}`,
                )
              }
              return
            }
            if (stopped || (stage4.status !== 'ready' && stage4.status !== 'degraded')) return

            try {
              boundReporter.startOutbox()
            } catch (err) {
              if (!stopped && !abortController.signal.aborted && !isGateCancellationError(err)) {
                warnLog(
                  ctx,
                  `conductable-coordination Stage 5 start aborted: ${classifySafeErrorLabel(err)}`,
                )
              }
              return
            }

            try {
              runtime.reconcileAfterRestart({
                ...options.restartReconcileOptions,
                ...(options.restoredLeaseIds ? { restoredLeaseIds: options.restoredLeaseIds } : {}),
              })
              await drainStartupBacklog()
            } catch (err) {
              if (!stopped && !abortController.signal.aborted) {
                safeCompleteOutbox(boundReporter, 'failed', {
                  error: classifySafeErrorLabel(err),
                })
                warnLog(
                  ctx,
                  `conductable-coordination Stage 5 initial pass failed: ${classifySafeErrorLabel(err)}`,
                )
              }
              return
            }
            if (stopped) return
            safeCompleteOutbox(boundReporter, 'ready')

            try {
              const stage5 = await gate.waitFor('outbox', { signal: abortController.signal })
              if (stopped || stage5.status !== 'ready') return
              shouldArm = true
            } catch (err) {
              if (!stopped && !abortController.signal.aborted && !isGateCancellationError(err)) {
                warnLog(
                  ctx,
                  `conductable-coordination Stage 5 readiness wait aborted: ${classifySafeErrorLabel(err)}`,
                )
              }
            }
          } finally {
            if (draining === startupPromise) draining = undefined
          }
          if (shouldArm && !stopped) {
            armOutboxLoop()
            kickDrain()
          }
        })()
        draining = startupPromise
      }
    }
  } else if (options.allowStandaloneWithoutGate) {
    armOutboxLoop()
  } else {
    warnLog(ctx, 'conductable-coordination failed closed: conductableRecoveryGateV1 is absent')
  }

  const waitForDraining = async (): Promise<void> => {
    const current = draining
    if (!current) return
    await current
    if (draining && draining !== current) {
      await waitForDraining()
    }
  }

  return {
    dispose(): Promise<void> | void {
      stopped = true
      abortController.abort()
      if (timer) clearInterval(timer)
      if (!draining) return
      return waitForDraining()
    },
  }
}
