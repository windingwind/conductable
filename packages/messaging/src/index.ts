/**
 * @conductable/messaging — DSH (Cordis) plugin entry.
 *
 * Provides `MessagingRegistryV1` under `conductableMessagingV1`, registers the
 * bound messaging view provider on `conductableAccessV1` when present, wires the
 * outbox `DeliveryWorker` + `reconcileInDoubt` loop to the plugin lifecycle with
 * clean shutdown, and delivers durable inbox events to live subscribers.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type AccessSubjectV1,
  type AuthorityRequestV1,
  type IngressId,
} from '@conductable/api-v1/access'
import type { ConductableErrorV1, ResultV1 } from '@conductable/api-v1/common'
import {
  MESSAGING_SERVICE_KEY,
  type DeliveryId,
  type MessageRecordV1,
  type MessagingRegistryV1,
} from '@conductable/api-v1/messaging'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'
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
  readonly onWakeupError?: (deliveryId: DeliveryId, error: ConductableErrorV1) => void
  readonly revalidateSender?: SenderRevalidator
  readonly onBeforeOutboxInsert?: () => void
  /**
   * Explicit opt-in for isolated standalone tests running without `conductableRecoveryGateV1`
   * (ADR-0012 §2). Defaults to `false` (fail closed when gate is absent).
   */
  readonly allowStandaloneWithoutGate?: boolean
  /** Optional Stage 5 reporter handle invoked around the initial reconciliation + drain pass. */
  readonly recoveryReporter?: MessagingRecoveryReporter
}

const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry' as const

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

interface AccessWithSubjectAuthorizer extends AccessServiceV1 {
  getOwnerSecret?(): string
  authorizeSubject?(subject: AccessSubjectV1, request: AuthorityRequestV1): Promise<ResultV1<void>>
}

function isGateCancellationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; name?: unknown }
  return e.code === 'UNAVAILABLE' || e.name === 'AbortError'
}

function safeCompleteOutbox(
  reporter: MessagingRecoveryReporter,
  outcome: 'ready' | 'failed',
  detail?: Readonly<Record<string, unknown>>,
): void {
  try {
    reporter.completeOutbox(outcome, detail)
  } catch {
    // Isolate reporter errors (e.g. gate disposed concurrently) from detached startup promises.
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
  const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
  const internalRegistry = (
    ctx as unknown as { get(key: string): InternalRecoveryReporterRegistry | undefined }
  ).get(RECOVERY_GATE_REPORTER_REGISTRY_KEY)

  // ADR-0012 §1 row 1: register and start Stage 1 (`migration-backup`) owner BEFORE opening
  // SQLite so a migration/schema error fails Stage 1 closed and keeps Stages 2–6 pending.
  let earlyGateHandle: InternalRecoveryStageHandle | undefined
  let registeredEarlyStage1 = false
  let registeredEarlyStage5 = false
  if (gate && internalRegistry && !config?.recoveryReporter) {
    const preSnap = gate.snapshot()
    const preStage1 = preSnap.stages.find(s => s.stage === 'migration-backup')?.status
    const preStage5 = preSnap.stages.find(s => s.stage === 'outbox')?.status
    if (preStage1 === 'pending' || preStage1 === 'running') {
      const stagesToOwn: RestartRecoveryStageV1[] =
        preStage5 === 'pending' || preStage5 === 'running'
          ? ['migration-backup', 'outbox']
          : ['migration-backup']
      try {
        earlyGateHandle = internalRegistry.registerOwner('conductable-messaging', stagesToOwn)
        registeredEarlyStage1 = true
        registeredEarlyStage5 = stagesToOwn.includes('outbox')
        earlyGateHandle.start('migration-backup')
      } catch {
        // If Stage 1 closed concurrently, normal Stage 5 registration below handles it.
      }
    }
  }

  let db: ReturnType<typeof openMessagingDb>
  try {
    const dbPath = resolveMessagingDbPath(ctx, config?.dbPath)
    db = openMessagingDb(dbPath, config?.journalMode ?? 'WAL')
  } catch (err) {
    if (earlyGateHandle && registeredEarlyStage1) {
      try {
        earlyGateHandle.complete('migration-backup', 'failed', {
          error: err instanceof Error ? err.name : 'unknown',
        })
      } catch {
        // Ignore gate errors while propagating the storage failure.
      }
    }
    throw err
  }

  if (earlyGateHandle && registeredEarlyStage1) {
    try {
      earlyGateHandle.complete('migration-backup', 'ready')
    } catch {
      // Ignore if gate was disposed concurrently.
    }
  }

  try {
    let stopped = false
    let workerArmed = false
    let draining: Promise<void> | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let notifyEvents: ((events: readonly RecordedInboxEvent[]) => void) | undefined
    const abortController = new AbortController()
    const repository = new MessagingRepository(
      db,
      undefined,
      events => notifyEvents?.(events),
      config?.onBeforeOutboxInsert,
    )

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

    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessWithSubjectAuthorizer | undefined

    let ownerOrgClientPromise:
      | Promise<
          | {
              query(
                name: 'bindings',
                input: { participantId: string; status: 'active' },
              ): Promise<
                ResultV1<{
                  readonly items: readonly {
                    readonly id: string
                    readonly endpointRef: string
                    readonly epoch: number
                  }[]
                }>
              >
            }
          | undefined
        >
      | undefined

    const resolveActiveBindingsForSender = async (
      participantId: string,
    ): Promise<
      | { readonly ok: true; readonly bindings: readonly { readonly id: string; readonly endpointRef: string; readonly epoch: number }[] }
      | { readonly ok: false }
    > => {
      if (config?.lookupActiveBindings) {
        return { ok: true, bindings: await config.lookupActiveBindings(participantId) }
      }
      if (typeof access?.getOwnerSecret === 'function') {
        if (!ownerOrgClientPromise) {
          ownerOrgClientPromise = (async () => {
            const auth = await access.authenticate({
              kind: 'localOwner',
              secret: access.getOwnerSecret!(),
            })
            if (!auth.ok) return undefined
            return auth.value.organization as unknown as {
              query(
                name: 'bindings',
                input: { participantId: string; status: 'active' },
              ): Promise<
                ResultV1<{
                  readonly items: readonly {
                    readonly id: string
                    readonly endpointRef: string
                    readonly epoch: number
                  }[]
                }>
              >
            }
          })()
        }
        const orgClient = await ownerOrgClientPromise
        if (!orgClient) {
          ownerOrgClientPromise = undefined
          return { ok: false }
        }
        const page = await orgClient.query('bindings', { participantId, status: 'active' })
        if (!page.ok) {
          // Clear cached owner client on failure (e.g. rotated owner secret / invalidated principal)
          // so the next attempt re-authenticates rather than stalling permanently.
          ownerOrgClientPromise = undefined
          return { ok: false }
        }
        return { ok: true, bindings: page.value.items }
      }
      return { ok: false }
    }

    const authorizeRestoredSender =
      typeof access?.authorizeSubject === 'function'
        ? async (message: MessageRecordV1): Promise<'allow' | 'revoke' | 'defer'> => {
            const authFn = access.authorizeSubject!
            const resolved = await resolveActiveBindingsForSender(message.from)
            if (!resolved.ok) return 'defer'
            const matching = resolved.bindings.find(b => b.epoch === message.fromBindingEpoch)
            if (!matching) return 'revoke'
            const res = await authFn(
              {
                kind: 'participant',
                participantId: message.from,
                endpointRef: matching.endpointRef,
                bindingId: matching.id,
                epoch: matching.epoch,
                ingressId: 'recovery-revalidation' as IngressId,
              },
              { action: 'messaging.send', scopeId: message.scopeId },
            )
            return res.ok ? 'allow' : res.error.code === 'UNAVAILABLE' ? 'defer' : 'revoke'
          }
        : undefined

    const runtime = createMessagingRuntime({
      repository,
      onWorkQueued: kickDrain,
      requireSenderRevalidation: Boolean(gate),
      ...(authorizeRestoredSender !== undefined ? { authorizeRestoredSender } : {}),
      ...(config?.standaloneOwnerId !== undefined ? { standaloneOwnerId: config.standaloneOwnerId } : {}),
      ...(config?.lookupActiveBindings !== undefined ? { lookupActiveBindings: config.lookupActiveBindings } : {}),
      ...(config?.getTurnTrigger !== undefined ? { getTurnTrigger: config.getTurnTrigger } : {}),
      ...(config?.isTargetRunning !== undefined ? { isTargetRunning: config.isTargetRunning } : {}),
      ...(config?.onWakeupError !== undefined ? { onWakeupError: config.onWakeupError } : {}),
      ...(config?.revalidateSender !== undefined ? { revalidateSender: config.revalidateSender } : {}),
      ...(config?.retryDelayMs !== undefined ? { retryDelayMs: config.retryDelayMs } : {}),
    })
    notifyEvents = runtime.notifyInboxEvents

    // ADR-0012 §2: a present recovery gate ALWAYS controls startup (allowStandaloneWithoutGate
    // applies only when conductableRecoveryGateV1 is absent).
    if (gate) {
      const snap = gate.snapshot()
      const outboxStatus = snap.stages.find(s => s.stage === 'outbox')?.status

      const runHotReloadStartup = () => {
        let reloadPromise: Promise<void> | undefined
        reloadPromise = (async () => {
          let shouldArm = false
          try {
            if (stopped) return
            await runtime.worker.reconcileInDoubt()
            await drainStartupBacklog()
            if (stopped) return
            shouldArm = true
          } catch (err) {
            if (!stopped) {
              ctx.logger?.warn?.(
                `conductable-messaging hot-reload reconcile aborted: ${err instanceof Error ? err.name : 'unknown'}`,
              )
            }
          } finally {
            if (draining === reloadPromise) {
              draining = undefined
            }
          }
          if (shouldArm && !stopped) {
            armWorkerLoop()
            kickDrain()
          }
        })()
        draining = reloadPromise
      }

      if (outboxStatus === 'ready') {
        // Hot-reload path against an already-recovered live session gate: reconcile and drain
        // the replacement worker before arming, without attempting to reopen terminal Stage 5.
        runHotReloadStartup()
      } else if (outboxStatus === 'failed') {
        ctx.logger?.warn?.('conductable-messaging failed closed: Stage 5 (outbox) is already failed')
      } else {
        // Normal boot path: register as a counted Stage 5 owner (reusing early handle if registered).
        let reporter = config?.recoveryReporter
        let fellBackToReload = false
        if (!reporter && earlyGateHandle && registeredEarlyStage5) {
          const boundEarly = earlyGateHandle
          reporter = {
            startOutbox: () => boundEarly.start('outbox'),
            completeOutbox: (outcome, detail) => boundEarly.complete('outbox', outcome, detail),
          }
        } else if (!reporter && internalRegistry) {
          try {
            const handle = internalRegistry.registerOwner('conductable-messaging', ['outbox'])
            reporter = {
              startOutbox: () => handle.start('outbox'),
              completeOutbox: (outcome, detail) => handle.complete('outbox', outcome, detail),
            }
          } catch (err) {
            const currentOutbox = gate.snapshot().stages.find(s => s.stage === 'outbox')?.status
            if (currentOutbox === 'ready') {
              fellBackToReload = true
              runHotReloadStartup()
            } else {
              ctx.logger?.warn?.(
                `conductable-messaging failed closed: could not register Stage 5 owner (${err instanceof Error ? err.name : 'unknown'})`,
              )
            }
          }
        }
        if (!fellBackToReload && !reporter) {
          ctx.logger?.warn?.(
            'conductable-messaging failed closed: conductableRecoveryGateV1 is present without a Stage 5 reporter handle',
          )
        } else if (!fellBackToReload && reporter) {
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
              safeCompleteOutbox(boundReporter, 'ready')
              // ADR-0012 §1 row 5: wait for aggregate Stage 5 (`outbox`) readiness across all enabled
              // Stage 5 owners (e.g., messaging + coordination) before arming the recurring timer.
              const stage5 = await gate.waitFor('outbox', { signal: abortController.signal })
              if (stopped || stage5.status !== 'ready') return
              shouldArm = true
            } catch (err) {
              if (!stopped && !abortController.signal.aborted && !isGateCancellationError(err)) {
                safeCompleteOutbox(boundReporter, 'failed', {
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
      }
    } else if (config?.allowStandaloneWithoutGate) {
      armWorkerLoop()
    } else {
      // ADR-0012 §2: fail closed by default when conductableRecoveryGateV1 is absent.
      ctx.logger?.warn?.('conductable-messaging failed closed: conductableRecoveryGateV1 is absent')
    }

    ctx.provide(MESSAGING_SERVICE_KEY, runtime.registry)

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
