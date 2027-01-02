/**
 * `@conductable/conductor` — optional, disable-able DSH (Cordis) plugin for event-driven
 * nested conductor automation using ordinary native DSH sessions (R05, ADR-0011, ADR-0012).
 * Depends only on `@conductable/api-v1` (ADR-0003) and holds zero durable business truth.
 */
import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type BoundClientV1,
  type IngressId,
  type IngressVerifierV1,
  type VerifiedEndpointV1,
} from '@conductable/api-v1/access'
import type { Disposer, ResultV1 } from '@conductable/api-v1/common'
import type { EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type ProviderInstanceId,
  type RecoveryGateObserverV1,
  type RecoveryStageRecordV1,
  type RestartRecoveryStageV1,
  type SessionId,
  type ToolAttachmentRef,
  type WorkspaceRef,
} from '@conductable/api-v1/session'
import {
  createConductorRuntime,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
} from './domain/conductor-runtime.js'

const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry' as const
const CONDUCTOR_INGRESS_ID = 'conductable-conductor' as IngressId

/** Read-only Cordis service key exposing `@conductable/conductor` activation status. */
export const CONDUCTOR_STATUS_SERVICE_KEY = 'conductableConductorStatusV1' as const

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

interface AccessWithOwnerSecret extends AccessServiceV1 {
  getOwnerSecret?(): string
}

interface ActiveBindingRow {
  readonly id: string
  readonly participantId: ParticipantId
  readonly endpointRef: EndpointRef
  readonly primary: boolean
  readonly epoch: number
}

interface CordisLikeContext {
  get?: (key: string) => unknown
  provide?: (key: string, value?: unknown, immediate?: boolean) => void
  set?: (key: string, value: unknown) => void
  inject?: (deps: readonly string[], callback: (inner: Context) => void) => unknown
  effect: (fn: () => () => void) => void
  logger?: { warn?: (msg: string) => void }
}

function isGateCancellationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  try {
    const e = err as { code?: unknown; name?: unknown }
    return e.code === 'UNAVAILABLE' || e.name === 'AbortError'
  } catch {
    return false
  }
}

/** Cordis plugin name for `@conductable/conductor`. */
export const name = 'conductable-conductor'

/**
 * Services resolved reactively via `ctx.inject(...)` inside `apply()` (ADR-0007, ADR-0012).
 * Resolved via `ctx.inject` rather than top-level static `inject` so `apply()` runs immediately to
 * report loud `UNAVAILABLE` status when dependencies are absent and automatically cleans up &
 * re-wires when any dependency reloads.
 */
export const REQUIRED_PRODUCTION_SERVICES = Object.freeze([
  ACCESS_SERVICE_KEY,
  RECOVERY_GATE_SERVICE_KEY,
] as const)

/**
 * Strictly JSON-serializable conductor level binding configuration (production YAML/Cordis config).
 * The plugin mints each participant's `BoundClientV1` through `conductableAccessV1`
 * (`AccessServiceV1.authenticate`) using the participant's active primary endpoint binding.
 */
export interface ConductorSerializableBindingConfig {
  /** Stable organization participant representing this conductor level. */
  readonly participantId: ParticipantId
  /** Target provider instance (typically `'provider-dsh:local'`). */
  readonly providerInstanceId: ProviderInstanceId
  /** Optional expected active endpoint ref for this conductor participant. */
  readonly endpointRef?: EndpointRef
  /** Optional existing session ID to resume/adopt instead of creating a new DSH session. */
  readonly sessionId?: SessionId
  /** When `true` with `sessionId`, passes `adopt: true` on `session.command('resume', ...)`. */
  readonly adopt?: boolean
  /** Optional ADR-0006 tool attachment ref granting scoped decision/session tools. */
  readonly toolAttachmentRef?: ToolAttachmentRef
  /** Optional workspace reference for newly created conductor sessions. */
  readonly workspace?: WorkspaceRef
  /** Optional human-readable session title. */
  readonly title?: string
  /** Optional scope filter restricting which Decision events this conductor subscribes to. */
  readonly scopeId?: ScopeId
}

/** Observable lifecycle state of `@conductable/conductor`. */
export type ConductorPluginState =
  | 'disabled'
  | 'waiting-recovery-gate'
  | 'starting'
  | 'active'
  | 'unavailable'
  | 'failed'

/** Secret-free status snapshot exposed under `CONDUCTOR_STATUS_SERVICE_KEY`. */
export interface ConductorPluginStatus {
  /** Current plugin lifecycle state (`'unavailable'` when required dependencies or bindings are missing). */
  readonly state: ConductorPluginState
  /** Short machine-readable reason when inactive, unavailable, or failed. */
  readonly reason?: string
  /** Missing Cordis service keys when `state === 'unavailable'`. */
  readonly missingDependencies?: readonly string[]
  /** Total configured bindings (`bindings.length + testBindings.length`). */
  readonly bindingCount: number
  /** Number of bindings successfully authenticated and subscribed. */
  readonly activeBindingCount: number
}

/** Read-only status handle provided under `CONDUCTOR_STATUS_SERVICE_KEY`. */
export interface ConductorStatusHandle {
  /** Returns a fresh point-in-time snapshot of the conductor plugin status. */
  getStatus(): ConductorPluginStatus
}

/** Optional plugin configuration for `@conductable/conductor`. */
export interface ConductorPluginConfig {
  /**
   * Strictly serializable conductor level bindings (production config). Each binding's
   * `BoundClientV1` is minted by the plugin via `conductableAccessV1`.
   */
  readonly bindings?: readonly ConductorSerializableBindingConfig[]
  /**
   * Test-only seam supplying pre-bound `ConductorBindingConfig` entries directly in isolated unit
   * tests without `conductableAccessV1`. Production configs MUST use serializable `bindings`.
   */
  readonly testBindings?: readonly ConductorBindingConfig[]
  /** When `false`, conductor stays inactive and manual approvals continue unaffected (spec p.28). */
  readonly enabled?: boolean
  /**
   * Standalone test seam (ADR-0012 §2): used ONLY when `conductableRecoveryGateV1` is absent in
   * isolated unit tests without `@conductable/session`. When `conductableRecoveryGateV1` is
   * present, the host recovery gate always controls startup and this hook is ignored.
   */
  readonly awaitOutboxReady?: () => Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    conductableConductorStatusV1: ConductorStatusHandle
  }
}

/**
 * Activates `@conductable/conductor` inside a Cordis host as a Stage 6 (`automation`) recovery
 * owner (spec p.32, ADR-0012): resolves `conductableAccessV1` and `conductableRecoveryGateV1` via
 * reactive `ctx.inject`, mints participant-bound `BoundClientV1` handles for serializable
 * `bindings`, reports `UNAVAILABLE` loudly when required dependencies or bindings are absent, and
 * cleans up & re-wires cleanly on dispose or service reload.
 */
export function apply(ctx: Context, config?: ConductorPluginConfig): void {
  const rootCtx = ctx as unknown as CordisLikeContext
  const warn =
    typeof rootCtx.logger?.warn === 'function'
      ? (msg: string) => {
          try {
            rootCtx.logger?.warn?.(msg)
          } catch {
            // Isolate logger failures from recovery-gate control flow.
          }
        }
      : undefined

  const serializableBindings = config?.bindings ?? []
  const testBindings = config?.testBindings ?? []
  const totalBindingCount = serializableBindings.length + testBindings.length

  let status: ConductorPluginStatus = {
    state: config?.enabled === false ? 'disabled' : 'waiting-recovery-gate',
    bindingCount: totalBindingCount,
    activeBindingCount: 0,
  }
  const setStatus = (next: ConductorPluginStatus): void => {
    status = next
  }

  const statusHandle: ConductorStatusHandle = {
    getStatus: () => ({
      ...status,
      ...(status.missingDependencies ? { missingDependencies: [...status.missingDependencies] } : {}),
    }),
  }
  if (typeof rootCtx.set === 'function') {
    rootCtx.provide?.(CONDUCTOR_STATUS_SERVICE_KEY)
    rootCtx.set(CONDUCTOR_STATUS_SERVICE_KEY, statusHandle)
  } else {
    rootCtx.provide?.(CONDUCTOR_STATUS_SERVICE_KEY, statusHandle)
  }

  if (config?.enabled === false) {
    ctx.effect(() => () => {})
    return
  }

  const wireLifecycle = (activeCtx: Context): void => {
    const c = activeCtx as unknown as CordisLikeContext
    const access = c.get?.(ACCESS_SERVICE_KEY) as AccessWithOwnerSecret | undefined
    const gate = c.get?.(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
    const internalRegistry = c.get?.(RECOVERY_GATE_REPORTER_REGISTRY_KEY) as
      | InternalRecoveryReporterRegistry
      | undefined

    const abortController = new AbortController()
    const pendingTokens = new Map<string, VerifiedEndpointV1>()
    let disposeVerifier: Disposer | undefined
    let runtime: ConductorRuntimeHandle | undefined
    let disposed = false

    activeCtx.effect(() => () => {
      disposed = true
      abortController.abort()
      pendingTokens.clear()
      try {
        disposeVerifier?.()
      } catch {
        // Isolate verifier cleanup errors on plugin disposal or service reload.
      }
      disposeVerifier = undefined
      try {
        runtime?.dispose()
      } catch {
        // Isolate runtime cleanup errors on plugin disposal or service reload.
      }
      runtime = undefined
      setStatus({
        state: 'unavailable',
        reason: 'dependency_reloading',
        bindingCount: totalBindingCount,
        activeBindingCount: 0,
      })
    })

    const ensureIngressVerifier = (svc: AccessServiceV1): boolean => {
      if (disposeVerifier) return true
      const verifier: IngressVerifierV1 = {
        id: CONDUCTOR_INGRESS_ID,
        accepts: ['endpointBinding'],
        async verify(credential) {
          if (credential.kind !== 'endpointBinding') return undefined
          const entry = pendingTokens.get(credential.token)
          if (!entry) return undefined
          pendingTokens.delete(credential.token)
          return entry
        },
      }
      try {
        disposeVerifier = svc.register('ingress', verifier)
        return true
      } catch {
        warn?.('conductable-conductor failed closed (UNAVAILABLE): failed to register endpointBinding ingress verifier')
        return false
      }
    }

    const resolveActiveBindingForParticipant = async (
      svc: AccessWithOwnerSecret,
      binding: ConductorSerializableBindingConfig,
    ): Promise<VerifiedEndpointV1 | undefined> => {
      if (typeof svc.getOwnerSecret !== 'function') {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 cannot resolve active binding epoch for participant '${binding.participantId}'`,
        )
        return undefined
      }
      const ownerAuth = await svc.authenticate({ kind: 'localOwner', secret: svc.getOwnerSecret() })
      if (!ownerAuth.ok) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): localOwner lookup failed while resolving binding for '${binding.participantId}' (${ownerAuth.error.code})`,
        )
        return undefined
      }
      const page = (await ownerAuth.value.organization.query('bindings', {
        participantId: binding.participantId,
        status: 'active',
      })) as ResultV1<{ readonly items: readonly ActiveBindingRow[] }>
      if (!page.ok) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): organization binding lookup failed for '${binding.participantId}' (${page.error.code})`,
        )
        return undefined
      }
      const matching = binding.endpointRef
        ? page.value.items.filter(b => b.endpointRef === binding.endpointRef)
        : page.value.items.filter(b => b.primary)
      if (matching.length !== 1) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): expected 1 active binding for '${binding.participantId}', found ${matching.length}`,
        )
        return undefined
      }
      const chosen = matching[0]!
      return { endpointRef: chosen.endpointRef, epoch: chosen.epoch }
    }

    const mintSerializableBindings = async (): Promise<readonly ConductorBindingConfig[]> => {
      if (serializableBindings.length === 0) return []
      if (!access) {
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 is absent; cannot authenticate serializable bindings',
        )
        return []
      }
      if (!ensureIngressVerifier(access)) {
        return []
      }
      const minted: ConductorBindingConfig[] = []
      for (const cfg of serializableBindings) {
        if (disposed || abortController.signal.aborted) return []
        const verified = await resolveActiveBindingForParticipant(access, cfg)
        if (!verified) continue
        const token = randomBytes(32).toString('hex')
        pendingTokens.set(token, verified)
        let authRes: ResultV1<BoundClientV1>
        try {
          authRes = await access.authenticate({
            kind: 'endpointBinding',
            ingressId: CONDUCTOR_INGRESS_ID,
            token,
          })
        } finally {
          pendingTokens.delete(token)
        }
        if (!authRes.ok) {
          warn?.(
            `conductable-conductor failed closed (UNAVAILABLE): failed to authenticate binding for '${cfg.participantId}' (${authRes.error.code})`,
          )
          continue
        }
        minted.push({
          participantId: cfg.participantId,
          client: authRes.value,
          providerInstanceId: cfg.providerInstanceId,
          ...(cfg.sessionId !== undefined ? { sessionId: cfg.sessionId } : {}),
          ...(cfg.adopt !== undefined ? { adopt: cfg.adopt } : {}),
          ...(cfg.toolAttachmentRef !== undefined ? { toolAttachmentRef: cfg.toolAttachmentRef } : {}),
          ...(cfg.workspace !== undefined ? { workspace: cfg.workspace } : {}),
          ...(cfg.title !== undefined ? { title: cfg.title } : {}),
          ...(cfg.scopeId !== undefined ? { scopeId: cfg.scopeId } : {}),
        })
      }
      return minted
    }

    const startResolvedRuntime = async (): Promise<'active' | 'empty' | 'unavailable'> => {
      if (disposed || abortController.signal.aborted) return 'unavailable'
      if (totalBindingCount === 0) {
        warn?.('conductable-conductor: configured with zero bindings; automation is inactive')
        setStatus({
          state: 'unavailable',
          reason: 'no_bindings_configured',
          bindingCount: 0,
          activeBindingCount: 0,
        })
        return 'empty'
      }
      if (serializableBindings.length > 0 && !access) {
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 is absent; cannot authenticate serializable bindings',
        )
        setStatus({
          state: 'unavailable',
          reason: 'missing_access_service',
          missingDependencies: [ACCESS_SERVICE_KEY],
          bindingCount: totalBindingCount,
          activeBindingCount: 0,
        })
        return 'unavailable'
      }

      setStatus({
        state: 'starting',
        bindingCount: totalBindingCount,
        activeBindingCount: 0,
      })

      const minted = await mintSerializableBindings()
      if (disposed || abortController.signal.aborted) return 'unavailable'
      const allBindings: readonly ConductorBindingConfig[] = [...minted, ...testBindings]
      if (allBindings.length === 0) {
        setStatus({
          state: 'unavailable',
          reason: 'binding_authentication_failed',
          bindingCount: totalBindingCount,
          activeBindingCount: 0,
        })
        return 'unavailable'
      }

      const nextRuntime = createConductorRuntime({
        bindings: allBindings,
        enabled: true,
        ...(warn ? { warn } : {}),
      })
      runtime = nextRuntime
      nextRuntime.start()
      if (disposed || abortController.signal.aborted) {
        nextRuntime.dispose()
        return 'unavailable'
      }
      setStatus({
        state: 'active',
        bindingCount: totalBindingCount,
        activeBindingCount: allBindings.length,
      })
      return 'active'
    }

    const startHotReload = (): void => {
      void startResolvedRuntime().catch(() => {
        try {
          runtime?.dispose()
        } catch {
          // Isolate rollback cleanup errors.
        }
        runtime = undefined
        if (!disposed && !abortController.signal.aborted) {
          setStatus({
            state: 'failed',
            reason: 'startup_failed',
            bindingCount: totalBindingCount,
            activeBindingCount: 0,
          })
          warn?.('conductable-conductor Stage 6 hot-reload startup aborted')
        }
      })
    }

    if (serializableBindings.length > 0 && !access) {
      warn?.(
        'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 is absent; cannot authenticate serializable bindings',
      )
      setStatus({
        state: 'unavailable',
        reason: 'missing_access_service',
        missingDependencies: [ACCESS_SERVICE_KEY],
        bindingCount: totalBindingCount,
        activeBindingCount: 0,
      })
      return
    }

    if (gate) {
      const snap = gate.snapshot()
      const outboxStatus = snap.stages.find(s => s.stage === 'outbox')?.status
      const automationStatus = snap.stages.find(s => s.stage === 'automation')?.status

      if (automationStatus === 'ready') {
        if (outboxStatus === 'ready') {
          startHotReload()
        } else {
          setStatus({
            state: 'unavailable',
            reason: 'outbox_not_ready',
            bindingCount: totalBindingCount,
            activeBindingCount: 0,
          })
          warn?.(
            'conductable-conductor failed closed: Stage 6 (automation) is ready while Stage 5 (outbox) is not ready',
          )
        }
      } else if (automationStatus === 'failed' || outboxStatus === 'failed') {
        setStatus({
          state: 'failed',
          reason: 'recovery_stage_failed',
          bindingCount: totalBindingCount,
          activeBindingCount: 0,
        })
        warn?.(
          `conductable-conductor failed closed: recovery stage already failed (outbox=${outboxStatus ?? 'unknown'}, automation=${automationStatus ?? 'unknown'})`,
        )
      } else if (!internalRegistry) {
        setStatus({
          state: 'unavailable',
          reason: 'missing_recovery_gate_reporter',
          missingDependencies: [RECOVERY_GATE_REPORTER_REGISTRY_KEY],
          bindingCount: totalBindingCount,
          activeBindingCount: 0,
        })
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableRecoveryGateV1 is present without __conductableRecoveryGateReporterRegistry',
        )
      } else {
        setStatus({
          state: 'waiting-recovery-gate',
          bindingCount: totalBindingCount,
          activeBindingCount: 0,
        })
        let handle: InternalRecoveryStageHandle | undefined
        try {
          handle = internalRegistry.registerOwner(name, ['automation'])
        } catch {
          const currentSnap = gate.snapshot()
          const currentOutbox = currentSnap.stages.find(s => s.stage === 'outbox')?.status
          const currentAutomation = currentSnap.stages.find(s => s.stage === 'automation')?.status
          if (currentAutomation === 'ready' && currentOutbox === 'ready') {
            startHotReload()
          } else {
            setStatus({
              state: 'unavailable',
              reason: 'stage_registration_failed',
              bindingCount: totalBindingCount,
              activeBindingCount: 0,
            })
            warn?.('conductable-conductor failed closed: could not register Stage 6 owner')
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
              setStatus({
                state: 'failed',
                reason: 'outbox_wait_failed',
                bindingCount: totalBindingCount,
                activeBindingCount: 0,
              })
              warn?.('conductable-conductor Stage 6 startup gate aborted')
              return
            }

            if (disposed || abortController.signal.aborted) return
            if (stage5.status !== 'ready') {
              setStatus({
                state: 'failed',
                reason: 'outbox_not_ready',
                bindingCount: totalBindingCount,
                activeBindingCount: 0,
              })
              warn?.(
                `conductable-conductor failed closed: Stage 5 (outbox) completed with status '${stage5.status}'`,
              )
              return
            }

            let stageStarted = false
            try {
              boundHandle.start('automation')
              stageStarted = true
              const outcome = await startResolvedRuntime()
              if (disposed || abortController.signal.aborted) return
              if (outcome === 'unavailable') {
                boundHandle.complete('automation', 'failed', { error: 'binding_authentication_failed' })
                return
              }
              boundHandle.complete('automation', 'ready')
            } catch (err) {
              if (stageStarted) {
                try {
                  runtime?.dispose()
                } catch {
                  // Isolate rollback cleanup errors so Stage 6 failure is always reported.
                }
                runtime = undefined
                try {
                  boundHandle.complete('automation', 'failed', {
                    error: 'startup_failed',
                  })
                } catch {
                  // Isolate gate errors (e.g. gate disposed concurrently) from detached startup promise.
                }
              }
              if (!disposed && !abortController.signal.aborted && (stageStarted || !isGateCancellationError(err))) {
                setStatus({
                  state: 'failed',
                  reason: 'startup_failed',
                  bindingCount: totalBindingCount,
                  activeBindingCount: 0,
                })
                warn?.('conductable-conductor Stage 6 startup gate aborted')
              }
            }
          })()
        }
      }
    } else if (config?.awaitOutboxReady) {
      void config
        .awaitOutboxReady()
        .then(async () => {
          if (!disposed) await startResolvedRuntime()
        })
        .catch(() => {
          if (!disposed) {
            setStatus({
              state: 'failed',
              reason: 'outbox_wait_failed',
              bindingCount: totalBindingCount,
              activeBindingCount: 0,
            })
            warn?.('conductable-conductor: Stage 5 outbox readiness wait failed; automation stays inactive')
          }
        })
    } else {
      setStatus({
        state: 'unavailable',
        reason: 'missing_recovery_gate',
        missingDependencies: [RECOVERY_GATE_SERVICE_KEY],
        bindingCount: totalBindingCount,
        activeBindingCount: 0,
      })
      warn?.('conductable-conductor failed closed (UNAVAILABLE): conductableRecoveryGateV1 is absent')
    }
  }

  // Real Cordis host: use reactive `ctx.inject` so providing or reloading `conductableAccessV1`
  // or `conductableRecoveryGateV1` automatically disposes the prior wiring and re-wires cleanly.
  if (typeof rootCtx.inject === 'function' && !config?.awaitOutboxReady) {
    const requiredDeps: string[] =
      serializableBindings.length > 0
        ? [ACCESS_SERVICE_KEY, RECOVERY_GATE_SERVICE_KEY]
        : [RECOVERY_GATE_SERVICE_KEY]
    const missing = requiredDeps.filter(key => rootCtx.get?.(key) === undefined)
    if (missing.length > 0) {
      const reason = missing.includes(ACCESS_SERVICE_KEY)
        ? 'missing_access_service'
        : 'missing_recovery_gate'
      setStatus({
        state: 'unavailable',
        reason,
        missingDependencies: missing,
        bindingCount: totalBindingCount,
        activeBindingCount: 0,
      })
      warn?.(
        `conductable-conductor failed closed (UNAVAILABLE): missing required services (${missing.join(', ')})`,
      )
    }
    rootCtx.inject(requiredDeps, innerCtx => {
      wireLifecycle(innerCtx)
    })
    return
  }

  wireLifecycle(ctx)
}

export {
  createConductorRuntime,
  formatConductorWakePrompt,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
  type ConductorRuntimeOptions,
} from './domain/conductor-runtime.js'
