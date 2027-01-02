/**
 * `@conductable/conductor` — optional, disable-able DSH (Cordis) plugin for event-driven
 * nested conductor automation using ordinary native DSH sessions (R05, ADR-0011, ADR-0012).
 * Depends only on `@conductable/api-v1` (ADR-0003) and holds zero durable business truth.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type RecoveryStageRecordV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'
import {
  createConductorRuntime,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
} from './domain/conductor-runtime.js'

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

function isGateCancellationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; name?: unknown }
  return e.code === 'UNAVAILABLE' || e.name === 'AbortError'
}

/** Cordis plugin name for `@conductable/conductor`. */
export const name = 'conductable-conductor'

/** Optional recovery-gate service and internal stage-owner reporter registry injections (ADR-0012). */
export const inject = {
  [RECOVERY_GATE_SERVICE_KEY]: { required: false },
  [RECOVERY_GATE_REPORTER_REGISTRY_KEY]: { required: false },
} as const

/** Optional plugin configuration for `@conductable/conductor`. */
export interface ConductorPluginConfig {
  /** Configured conductor level bindings. */
  readonly bindings?: readonly ConductorBindingConfig[]
  /** When `false`, conductor stays inactive and manual approvals continue unaffected (spec p.28). */
  readonly enabled?: boolean
  /**
   * Standalone test seam (ADR-0012 §2): used ONLY when `conductableRecoveryGateV1` is absent in
   * isolated unit tests without `@conductable/session`. When `conductableRecoveryGateV1` is
   * present, the host recovery gate always controls startup and this hook is ignored.
   */
  readonly awaitOutboxReady?: () => Promise<void>
}

/**
 * Activates `@conductable/conductor` inside a Cordis host as a Stage 6 (`automation`) recovery
 * owner (spec p.32, ADR-0012): awaits Stage 5 (`outbox`) readiness, starts automation only when
 * `outbox` is `'ready'`, fails closed when the gate/reporter is absent or `outbox` fails, and
 * cancels pending waits cleanly on dispose.
 */
export function apply(ctx: Context, config?: ConductorPluginConfig): void {
  const logger = (ctx as { logger?: { warn?: (msg: string) => void } }).logger
  const warn = typeof logger?.warn === 'function' ? (msg: string) => logger.warn?.(msg) : undefined
  const ctxWithGet = ctx as unknown as { get?: (key: string) => unknown }
  const gate = ctxWithGet.get?.(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
  const internalRegistry = ctxWithGet.get?.(RECOVERY_GATE_REPORTER_REGISTRY_KEY) as
    | InternalRecoveryReporterRegistry
    | undefined

  const runtime: ConductorRuntimeHandle = createConductorRuntime({
    bindings: config?.bindings ?? [],
    ...(config?.enabled !== undefined ? { enabled: config.enabled } : {}),
    ...(warn ? { warn } : {}),
  })
  const abortController = new AbortController()
  let disposed = false

  ctx.effect(() => () => {
    disposed = true
    abortController.abort()
    runtime.dispose()
  })

  if (config?.enabled !== false) {
    if (gate) {
      const snap = gate.snapshot()
      const outboxStatus = snap.stages.find(s => s.stage === 'outbox')?.status
      const automationStatus = snap.stages.find(s => s.stage === 'automation')?.status

      if (automationStatus === 'ready') {
        if (outboxStatus === 'ready') {
          // Hot-reload against an already-recovered host: start directly without reopening Stage 6.
          runtime.start()
        } else {
          warn?.(
            'conductable-conductor failed closed: Stage 6 (automation) is ready while Stage 5 (outbox) is not ready',
          )
        }
      } else if (automationStatus === 'failed' || outboxStatus === 'failed') {
        warn?.(
          `conductable-conductor failed closed: recovery stage already failed (outbox=${outboxStatus ?? 'unknown'}, automation=${automationStatus ?? 'unknown'})`,
        )
      } else if (!internalRegistry) {
        warn?.(
          'conductable-conductor failed closed: conductableRecoveryGateV1 is present without __conductableRecoveryGateReporterRegistry',
        )
      } else {
        let handle: InternalRecoveryStageHandle | undefined
        try {
          handle = internalRegistry.registerOwner(name, ['automation'])
        } catch (err) {
          const currentSnap = gate.snapshot()
          const currentOutbox = currentSnap.stages.find(s => s.stage === 'outbox')?.status
          const currentAutomation = currentSnap.stages.find(s => s.stage === 'automation')?.status
          if (currentAutomation === 'ready' && currentOutbox === 'ready') {
            runtime.start()
          } else {
            warn?.(
              `conductable-conductor failed closed: could not register Stage 6 owner (${err instanceof Error ? err.name : 'unknown'})`,
            )
          }
        }

        if (handle) {
          const boundHandle = handle
          void (async () => {
            let stage5: RecoveryStageRecordV1
            try {
              stage5 = await gate.waitFor('outbox', { signal: abortController.signal })
            } catch (err) {
              if (disposed || abortController.signal.aborted || isGateCancellationError(err)) {
                return
              }
              warn?.(
                `conductable-conductor Stage 6 startup gate aborted: ${err instanceof Error ? err.name : 'unknown'}`,
              )
              return
            }

            if (disposed || abortController.signal.aborted) return
            if (stage5.status !== 'ready') {
              warn?.(
                `conductable-conductor failed closed: Stage 5 (outbox) completed with status '${stage5.status}'`,
              )
              return
            }

            let stageStarted = false
            try {
              boundHandle.start('automation')
              stageStarted = true
              runtime.start()
              if (disposed || abortController.signal.aborted) return
              boundHandle.complete('automation', 'ready')
            } catch (err) {
              if (stageStarted) {
                try {
                  runtime.dispose()
                } catch {
                  // Isolate rollback cleanup errors so Stage 6 failure is always reported.
                }
                try {
                  boundHandle.complete('automation', 'failed', {
                    error: err instanceof Error ? err.name : 'unknown',
                  })
                } catch {
                  // Isolate gate errors (e.g. gate disposed concurrently) from detached startup promise.
                }
              }
              if (!disposed && !abortController.signal.aborted && (stageStarted || !isGateCancellationError(err))) {
                warn?.(
                  `conductable-conductor Stage 6 startup gate aborted: ${err instanceof Error ? err.name : 'unknown'}`,
                )
              }
            }
          })()
        }
      }
    } else if (config?.awaitOutboxReady) {
      void config
        .awaitOutboxReady()
        .then(() => {
          if (!disposed) runtime.start()
        })
        .catch(() => {
          if (!disposed) {
            warn?.('conductable-conductor: Stage 5 outbox readiness wait failed; automation stays inactive')
          }
        })
    } else {
      // ADR-0012 §2: fail closed by default when conductableRecoveryGateV1 is absent.
      warn?.('conductable-conductor failed closed: conductableRecoveryGateV1 is absent')
    }
  }
}

export {
  createConductorRuntime,
  formatConductorWakePrompt,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
  type ConductorRuntimeOptions,
} from './domain/conductor-runtime.js'
