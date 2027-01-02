/**
 * `@conductable/conductor` — optional, disable-able DSH (Cordis) plugin for event-driven
 * nested conductor automation using ordinary native DSH sessions (R05, ADR-0011, ADR-0012).
 * Depends only on `@conductable/api-v1` (ADR-0003) and persists only conductor config under
 * the profile-scoped SQLite store (ADR-0005).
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
import type { Cursor, Disposer, ResultV1 } from '@conductable/api-v1/common'
import { COORDINATION_SERVICE_KEY } from '@conductable/api-v1/coordination'
import type { ParticipantId } from '@conductable/api-v1/organization'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type RecoveryStageRecordV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'
import {
  hasActiveConductorGrant,
  isForbiddenChannelEndpoint,
  validateSerializableBindingEntry,
  type ConductorActiveBindingRow,
  type ConductorGrantRow,
  type ConductorParticipantRow,
  type ConductorSerializableBindingConfig,
} from './domain/binding-policy.js'
import {
  createConductorRuntime,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
} from './domain/conductor-runtime.js'
import {
  mergeConductorBindings,
  resolveOrgConductorBindings,
} from './domain/org-binding-resolver.js'
import {
  openConductorConfigStore,
  resolveConductorDbPath,
  type ConductorConfigStore,
} from './infra/config-store.js'

const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry' as const
const CONDUCTOR_INGRESS_ID = 'conductable-conductor' as IngressId

/** Read-only Cordis service key exposing `@conductable/conductor` activation status. */
export const CONDUCTOR_STATUS_SERVICE_KEY = 'conductableConductorStatusV1' as const

/** Cordis service key exposing `@conductable/conductor` dynamic lifecycle & config controls (PI-06). */
export const CONDUCTOR_CONTROL_SERVICE_KEY = 'conductableConductorControlV1' as const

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
  COORDINATION_SERVICE_KEY,
  RECOVERY_GATE_SERVICE_KEY,
] as const)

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
  /** Total configured or resolved bindings. */
  readonly bindingCount: number
  /** Number of bindings currently holding live Decision subscriptions. */
  readonly activeBindingCount: number
}

/** Read-only status handle provided under `CONDUCTOR_STATUS_SERVICE_KEY`. */
export interface ConductorStatusHandle {
  /** Returns a fresh point-in-time snapshot of the conductor plugin status. */
  getStatus(): ConductorPluginStatus
}

/** Secret-free persisted + effective conductor configuration snapshot (aligned with `ConductorClientV1`). */
export interface ConductorConfigSnapshotV1 {
  /** Whether conductor automation is enabled. */
  readonly enabled: boolean
  /** Current persisted serializable bindings (manual overrides and adjustments). */
  readonly bindings: readonly ConductorSerializableBindingConfig[]
  /** Organization participants explicitly removed/excluded from automatic derivation. */
  readonly excludedParticipantIds: readonly ParticipantId[]
  /** Most recently resolved effective bindings (org-derived merged with static/persisted overrides). */
  readonly effectiveBindings: readonly ConductorSerializableBindingConfig[]
}

/**
 * Dynamic lifecycle & config control handle provided under `CONDUCTOR_CONTROL_SERVICE_KEY` (PI-06).
 * Matches the `ConductorClientV1` surface (`getConfig`, `setEnabled`, `upsertBinding`,
 * `removeBinding`, `subscribe`) so `@conductable/access` / UI plugins can expose it directly.
 */
export interface ConductorControlHandle {
  /** Returns the current configuration snapshot. */
  getConfig(): ConductorConfigSnapshotV1
  /** Enables or disables conductor automation persistently and reconciles live subscriptions. */
  setEnabled(enabled: boolean): Promise<ResultV1<ConductorConfigSnapshotV1>>
  /** Creates or updates a strictly serializable conductor binding, persists it, and reconciles. */
  upsertBinding(binding: ConductorSerializableBindingConfig): Promise<ResultV1<ConductorConfigSnapshotV1>>
  /** Removes a conductor binding (and excludes org-derived auto-recreation), persists, and reconciles. */
  removeBinding(participantId: ParticipantId): Promise<ResultV1<ConductorConfigSnapshotV1>>
  /** Subscribes to configuration changes; returns a disposer. */
  subscribe(listener: (config: ConductorConfigSnapshotV1) => void): Disposer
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
   * tests without `conductableAccessV1`. Production configs MUST use serializable `bindings` or
   * automatic organization resolution.
   */
  readonly testBindings?: readonly ConductorBindingConfig[]
  /** When `false`, conductor stays inactive and manual approvals continue unaffected (spec p.28). */
  readonly enabled?: boolean
  /**
   * Optional explicit SQLite database path (or `':memory:'`) for persisted conductor config.
   * When omitted, resolves `<profileRoot>/conductable-conductor/conductor.sqlite` from host
   * `profileContext` + `dshPath`, falling back to `':memory:'` in isolated unit tests.
   */
  readonly dbPath?: string
  /**
   * Whether to derive conductor bindings automatically from `@conductable/organization`
   * (e.g. `team-two-level-conductor` template). Defaults to `true` when neither `bindings` nor
   * `testBindings` is explicitly provided; `false` when caller supplies explicit `bindings`/`testBindings`.
   */
  readonly autoResolveFromOrg?: boolean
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
    conductableConductorControlV1: ConductorControlHandle
  }
}

function provideService(ctx: CordisLikeContext, key: string, value: unknown): void {
  if (typeof ctx.set === 'function') {
    ctx.provide?.(key)
    ctx.set(key, value)
  } else {
    ctx.provide?.(key, value)
  }
}

/**
 * Activates `@conductable/conductor` inside a Cordis host as a Stage 6 (`automation`) recovery
 * owner (spec p.32, ADR-0012): resolves `conductableAccessV1`, `conductableCoordinationV1`, and
 * `conductableRecoveryGateV1` via reactive `ctx.inject`, derives or loads serializable conductor
 * bindings (persisted in profile-scoped SQLite), mints agent-only participant-bound
 * `BoundClientV1` handles, scans pending decisions on startup with revision/stage fencing,
 * reports `UNAVAILABLE`/`FORBIDDEN` loudly, and cleans up & re-wires cleanly on dispose or reload.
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

  const staticBindings = config?.bindings ?? []
  const testBindings = config?.testBindings ?? []
  const explicitAutoResolve = config?.autoResolveFromOrg === true
  const autoResolveFromOrg =
    config?.autoResolveFromOrg ?? (config?.bindings === undefined && config?.testBindings === undefined)

  const dbPathResolution = resolveConductorDbPath(rootCtx, config?.dbPath)
  let store: ConductorConfigStore | undefined
  let rootDisposed = false
  let lastEffectiveBindings: readonly ConductorSerializableBindingConfig[] = [...staticBindings]
  const configListeners = new Set<(cfg: ConductorConfigSnapshotV1) => void>()
  let activeReconciler: (() => Promise<void>) | undefined

  const getInitialEnabled = (): boolean => {
    if (config?.enabled === false) return false
    return store ? store.getConfig().enabled : true
  }

  let status: ConductorPluginStatus = {
    state: config?.enabled === false ? 'disabled' : 'waiting-recovery-gate',
    bindingCount: staticBindings.length + testBindings.length,
    activeBindingCount: 0,
  }
  const setStatus = (next: ConductorPluginStatus): void => {
    status = next
  }

  const readConfigSnapshot = (): ConductorConfigSnapshotV1 => {
    const persisted = store?.getConfig() ?? {
      enabled: config?.enabled !== false,
      bindings: [],
      excludedParticipantIds: [],
    }
    return {
      enabled: config?.enabled === false ? false : persisted.enabled,
      bindings: [...persisted.bindings],
      excludedParticipantIds: [...persisted.excludedParticipantIds],
      effectiveBindings: [...lastEffectiveBindings],
    }
  }

  const notifyConfigListeners = (): void => {
    const snap = readConfigSnapshot()
    for (const listener of Array.from(configListeners)) {
      try {
        listener(snap)
      } catch {
        // Isolate subscriber errors from control mutations.
      }
    }
  }

  const statusHandle: ConductorStatusHandle = {
    getStatus: () => ({
      ...status,
      ...(status.missingDependencies ? { missingDependencies: [...status.missingDependencies] } : {}),
    }),
  }

  const controlHandle: ConductorControlHandle = {
    getConfig: readConfigSnapshot,
    async setEnabled(enabled: boolean): Promise<ResultV1<ConductorConfigSnapshotV1>> {
      if (rootDisposed || !store) {
        return { ok: false, error: { code: 'UNAVAILABLE', message: 'conductor config store is unavailable' } }
      }
      store.setEnabled(enabled)
      if (activeReconciler) {
        await activeReconciler()
      } else if (!enabled) {
        setStatus({
          state: 'disabled',
          bindingCount: lastEffectiveBindings.length + testBindings.length,
          activeBindingCount: 0,
        })
      }
      notifyConfigListeners()
      return { ok: true, value: readConfigSnapshot() }
    },
    async upsertBinding(
      binding: ConductorSerializableBindingConfig,
    ): Promise<ResultV1<ConductorConfigSnapshotV1>> {
      if (rootDisposed || !store) {
        return { ok: false, error: { code: 'UNAVAILABLE', message: 'conductor config store is unavailable' } }
      }
      const valid = validateSerializableBindingEntry(binding)
      if (!valid) {
        return {
          ok: false,
          error: { code: 'INVALID', message: 'conductor binding must be strictly serializable with allowlisted keys' },
        }
      }
      if (!valid.scopeId) {
        return {
          ok: false,
          error: { code: 'INVALID', message: 'conductor binding must declare an explicit scopeId' },
        }
      }
      store.upsertBinding(valid)
      if (activeReconciler) {
        await activeReconciler()
      }
      notifyConfigListeners()
      return { ok: true, value: readConfigSnapshot() }
    },
    async removeBinding(participantId: ParticipantId): Promise<ResultV1<ConductorConfigSnapshotV1>> {
      if (rootDisposed || !store) {
        return { ok: false, error: { code: 'UNAVAILABLE', message: 'conductor config store is unavailable' } }
      }
      if (typeof participantId !== 'string' || participantId.trim().length === 0) {
        return { ok: false, error: { code: 'INVALID', message: 'participantId must be a non-empty string' } }
      }
      store.removeBinding(participantId)
      if (activeReconciler) {
        await activeReconciler()
      }
      notifyConfigListeners()
      return { ok: true, value: readConfigSnapshot() }
    },
    subscribe(listener: (cfg: ConductorConfigSnapshotV1) => void): Disposer {
      configListeners.add(listener)
      return () => {
        configListeners.delete(listener)
      }
    },
  }

  provideService(rootCtx, CONDUCTOR_STATUS_SERVICE_KEY, statusHandle)
  provideService(rootCtx, CONDUCTOR_CONTROL_SERVICE_KEY, controlHandle)

  if (!dbPathResolution.ok) {
    warn?.(`conductable-conductor failed closed (UNAVAILABLE): ${dbPathResolution.reason}`)
    setStatus({
      state: 'unavailable',
      reason: 'invalid_db_path',
      bindingCount: staticBindings.length + testBindings.length,
      activeBindingCount: 0,
    })
    ctx.effect(() => () => {
      rootDisposed = true
      configListeners.clear()
    })
    return
  }

  try {
    store = openConductorConfigStore(dbPathResolution.dbPath ?? ':memory:', {
      defaultEnabled: config?.enabled ?? true,
    })
  } catch {
    warn?.('conductable-conductor failed closed (UNAVAILABLE): failed to open persisted config store')
    setStatus({
      state: 'unavailable',
      reason: 'config_store_open_failed',
      bindingCount: staticBindings.length + testBindings.length,
      activeBindingCount: 0,
    })
    ctx.effect(() => () => {
      rootDisposed = true
      configListeners.clear()
    })
    return
  }

  ctx.effect(() => () => {
    rootDisposed = true
    activeReconciler = undefined
    configListeners.clear()
    try {
      store?.close()
    } catch {
      // Isolate SQLite close errors on plugin disposal.
    }
    store = undefined
  })

  if (!getInitialEnabled() && config?.enabled === false) {
    setStatus({
      state: 'disabled',
      bindingCount: staticBindings.length + testBindings.length,
      activeBindingCount: 0,
    })
    return
  }

  const persistedCount = store.getConfig().bindings.length
  const needsProductionServices = staticBindings.length > 0 || persistedCount > 0 || explicitAutoResolve

  const wireLifecycle = (activeCtx: Context): void => {
    const c = activeCtx as unknown as CordisLikeContext
    const access = c.get?.(ACCESS_SERVICE_KEY) as AccessWithOwnerSecret | undefined
    const coordination = c.get?.(COORDINATION_SERVICE_KEY)
    const gate = c.get?.(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
    const internalRegistry = c.get?.(RECOVERY_GATE_REPORTER_REGISTRY_KEY) as
      | InternalRecoveryReporterRegistry
      | undefined

    const abortController = new AbortController()
    const pendingTokens = new Map<string, VerifiedEndpointV1>()
    let disposeVerifier: Disposer | undefined
    let runtime: ConductorRuntimeHandle | undefined
    let disposed = false
    let reconcileChain: Promise<void> = Promise.resolve()

    const releaseVerifier = (): void => {
      pendingTokens.clear()
      try {
        disposeVerifier?.()
      } catch {
        // Isolate verifier cleanup errors on disposal or minting completion.
      }
      disposeVerifier = undefined
    }

    const disposeCurrentRuntime = (): void => {
      try {
        runtime?.dispose()
      } catch {
        // Isolate runtime cleanup errors on plugin disposal, reload, or reconcile.
      }
      runtime = undefined
    }

    activeCtx.effect(() => () => {
      disposed = true
      if (activeReconciler === scheduleReconcile) {
        activeReconciler = undefined
      }
      abortController.abort()
      releaseVerifier()
      disposeCurrentRuntime()
      setStatus({
        state: 'unavailable',
        reason: 'dependency_reloading',
        bindingCount: lastEffectiveBindings.length + testBindings.length,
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

    const resolveActiveAgentPrimary = async (
      ownerClient: BoundClientV1,
      participantsById: ReadonlyMap<ParticipantId, ConductorParticipantRow>,
      binding: ConductorSerializableBindingConfig,
    ): Promise<{ readonly ok: true; readonly verified: VerifiedEndpointV1 } | { readonly ok: false; readonly forbidden: boolean }> => {
      const participant = participantsById.get(binding.participantId)
      if (!participant || participant.kind !== 'agent') {
        warn?.(
          `conductable-conductor FORBIDDEN: participant '${binding.participantId}' is not an active agent participant`,
        )
        return { ok: false, forbidden: true }
      }
      if (!binding.scopeId) {
        warn?.(
          `conductable-conductor FORBIDDEN: serializable binding for '${binding.participantId}' must declare an explicit scopeId`,
        )
        return { ok: false, forbidden: true }
      }
      const grantsPage = (await ownerClient.organization.query('grants', {
        principalId: binding.participantId,
        scopeId: binding.scopeId,
        includeExpired: false,
      })) as ResultV1<{ readonly items: readonly ConductorGrantRow[] }>
      if (!grantsPage.ok) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): organization grant lookup failed for '${binding.participantId}' (${grantsPage.error.code})`,
        )
        return { ok: false, forbidden: false }
      }
      if (!hasActiveConductorGrant(grantsPage.value.items, binding.scopeId)) {
        warn?.(
          `conductable-conductor FORBIDDEN: participant '${binding.participantId}' lacks an active conductor grant in scope '${binding.scopeId}'`,
        )
        return { ok: false, forbidden: true }
      }
      const page = (await ownerClient.organization.query('bindings', {
        participantId: binding.participantId,
        status: 'active',
      })) as ResultV1<{ readonly items: readonly ConductorActiveBindingRow[] }>
      if (!page.ok) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): organization binding lookup failed for '${binding.participantId}' (${page.error.code})`,
        )
        return { ok: false, forbidden: false }
      }
      const primaries = page.value.items.filter(b => b.primary)
      if (primaries.length !== 1) {
        warn?.(
          `conductable-conductor FORBIDDEN: expected 1 active primary binding for '${binding.participantId}', found ${primaries.length}`,
        )
        return { ok: false, forbidden: true }
      }
      const chosen = primaries[0]!
      if (binding.endpointRef !== undefined && chosen.endpointRef !== binding.endpointRef) {
        warn?.(
          `conductable-conductor FORBIDDEN: configured endpointRef for '${binding.participantId}' does not match its sole active primary binding`,
        )
        return { ok: false, forbidden: true }
      }
      if (isForbiddenChannelEndpoint(chosen.endpointRef)) {
        warn?.(
          `conductable-conductor FORBIDDEN: refusing channel endpointRef for conductor participant '${binding.participantId}'`,
        )
        return { ok: false, forbidden: true }
      }
      if (!chosen.endpointRef.startsWith(`${binding.providerInstanceId}:`)) {
        warn?.(
          `conductable-conductor FORBIDDEN: active primary endpointRef for '${binding.participantId}' is foreign to providerInstanceId '${binding.providerInstanceId}'`,
        )
        return { ok: false, forbidden: true }
      }
      return { ok: true, verified: { endpointRef: chosen.endpointRef, epoch: chosen.epoch } }
    }

    const resolveAndMintBindings = async (): Promise<{
      readonly effectiveSerializable: readonly ConductorSerializableBindingConfig[]
      readonly minted: readonly ConductorBindingConfig[]
      readonly anyForbidden: boolean
      readonly unavailableReason?: string
    }> => {
      const persisted = store?.getConfig() ?? {
        enabled: true,
        bindings: [],
        excludedParticipantIds: [],
      }
      const hasManualBindings = staticBindings.length > 0 || persisted.bindings.length > 0
      const shouldResolveOrg = autoResolveFromOrg && testBindings.length === 0 && (explicitAutoResolve || (Boolean(access) && Boolean(coordination)))
      const mayNeedAccess = hasManualBindings || shouldResolveOrg
      if (!mayNeedAccess) {
        return { effectiveSerializable: [], minted: [], anyForbidden: false }
      }
      if (!access) {
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 is absent; cannot authenticate serializable bindings',
        )
        return {
          effectiveSerializable: [],
          minted: [],
          anyForbidden: false,
          unavailableReason: 'missing_access_service',
        }
      }
      if (typeof access.getOwnerSecret !== 'function') {
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 cannot resolve active participant bindings',
        )
        return {
          effectiveSerializable: [],
          minted: [],
          anyForbidden: false,
          unavailableReason: 'binding_authentication_failed',
        }
      }
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      if (!ownerAuth.ok) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): localOwner lookup failed while resolving conductor bindings (${ownerAuth.error.code})`,
        )
        return {
          effectiveSerializable: [],
          minted: [],
          anyForbidden: false,
          unavailableReason: 'binding_authentication_failed',
        }
      }

      let orgDerived: readonly ConductorSerializableBindingConfig[] = []
      if (shouldResolveOrg) {
        const resolvedOrg = await resolveOrgConductorBindings(ownerAuth.value, warn ? { warn } : undefined)
        if (!resolvedOrg.ok) {
          return {
            effectiveSerializable: [],
            minted: [],
            anyForbidden: false,
            unavailableReason: 'org_resolution_failed',
          }
        }
        orgDerived = resolvedOrg.bindings
      }

      const effectiveSerializable = mergeConductorBindings({
        orgDerived,
        staticBindings,
        persistedBindings: persisted.bindings,
        excludedParticipantIds: persisted.excludedParticipantIds,
      })
      lastEffectiveBindings = effectiveSerializable
      if (effectiveSerializable.length === 0) {
        return { effectiveSerializable: [], minted: [], anyForbidden: false }
      }

      const participantsById = new Map<ParticipantId, ConductorParticipantRow>()
      let participantCursor: Cursor | undefined
      for (;;) {
        const participantsPage = (await ownerAuth.value.organization.query('participants', {
          ...(participantCursor !== undefined ? { cursor: participantCursor } : {}),
        })) as ResultV1<{ readonly items: readonly ConductorParticipantRow[]; readonly nextCursor?: Cursor }>
        if (!participantsPage.ok) {
          warn?.(
            `conductable-conductor failed closed (UNAVAILABLE): organization participant lookup failed (${participantsPage.error.code})`,
          )
          return {
            effectiveSerializable,
            minted: [],
            anyForbidden: false,
            unavailableReason: 'binding_authentication_failed',
          }
        }
        for (const p of participantsPage.value.items) participantsById.set(p.id, p)
        if (!participantsPage.value.nextCursor) break
        participantCursor = participantsPage.value.nextCursor
      }

      if (!ensureIngressVerifier(access)) {
        return {
          effectiveSerializable,
          minted: [],
          anyForbidden: false,
          unavailableReason: 'binding_authentication_failed',
        }
      }

      const minted: ConductorBindingConfig[] = []
      let anyForbidden = false
      try {
        for (const rawCfg of effectiveSerializable) {
          if (disposed || abortController.signal.aborted) {
            return { effectiveSerializable, minted: [], anyForbidden }
          }
          const cfg = validateSerializableBindingEntry(rawCfg)
          if (!cfg) {
            anyForbidden = true
            warn?.(
              'conductable-conductor FORBIDDEN: invalid non-serializable or unknown-key entry in bindings[]',
            )
            continue
          }
          const resolved = await resolveActiveAgentPrimary(ownerAuth.value, participantsById, cfg)
          if (!resolved.ok) {
            if (resolved.forbidden) anyForbidden = true
            continue
          }
          const token = randomBytes(32).toString('hex')
          pendingTokens.set(token, resolved.verified)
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
            if (authRes.error.code === 'FORBIDDEN') anyForbidden = true
            warn?.(
              `conductable-conductor failed closed (${authRes.error.code}): failed to authenticate binding for '${cfg.participantId}'`,
            )
            continue
          }
          const readAuth = await authRes.value.organization.query('explainAuthority', {
            action: 'coordination.decision.read',
            scopeId: cfg.scopeId,
          })
          const respondAuth = await authRes.value.organization.query('explainAuthority', {
            action: 'coordination.decision.respond',
            scopeId: cfg.scopeId,
          })
          const escalateAuth = await authRes.value.organization.query('explainAuthority', {
            action: 'coordination.decision.escalate',
            scopeId: cfg.scopeId,
          })
          const hasEffectiveRead = readAuth.ok && readAuth.value.allowed
          const hasEffectiveAction =
            (respondAuth.ok && respondAuth.value.allowed) || (escalateAuth.ok && escalateAuth.value.allowed)
          if (!hasEffectiveRead || !hasEffectiveAction) {
            anyForbidden = true
            warn?.(
              `conductable-conductor FORBIDDEN: minted principal '${cfg.participantId}' lacks effective decision read+action authority in scope '${cfg.scopeId}'`,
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
      } finally {
        releaseVerifier()
      }
      return { effectiveSerializable, minted, anyForbidden }
    }

    const startResolvedRuntime = async (): Promise<'active' | 'empty' | 'disabled' | 'unavailable'> => {
      if (disposed || abortController.signal.aborted) return 'unavailable'

      const persisted = store?.getConfig()
      if (persisted && !persisted.enabled) {
        disposeCurrentRuntime()
        setStatus({
          state: 'disabled',
          bindingCount: lastEffectiveBindings.length + testBindings.length,
          activeBindingCount: 0,
        })
        return 'disabled'
      }

      const persistedBindingsCount = persisted?.bindings.length ?? 0
      const requiresProdServicesNow =
        staticBindings.length > 0 || persistedBindingsCount > 0 || explicitAutoResolve

      if (requiresProdServicesNow && !access) {
        disposeCurrentRuntime()
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 is absent; cannot authenticate serializable bindings',
        )
        setStatus({
          state: 'unavailable',
          reason: 'missing_access_service',
          missingDependencies: [ACCESS_SERVICE_KEY],
          bindingCount: staticBindings.length + persistedBindingsCount + testBindings.length,
          activeBindingCount: 0,
        })
        return 'unavailable'
      }
      if (requiresProdServicesNow && !coordination) {
        disposeCurrentRuntime()
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableCoordinationV1 is absent; cannot subscribe to decisions',
        )
        setStatus({
          state: 'unavailable',
          reason: 'missing_coordination_service',
          missingDependencies: [COORDINATION_SERVICE_KEY],
          bindingCount: staticBindings.length + persistedBindingsCount + testBindings.length,
          activeBindingCount: 0,
        })
        return 'unavailable'
      }

      setStatus({
        state: 'starting',
        bindingCount: lastEffectiveBindings.length + testBindings.length,
        activeBindingCount: 0,
      })

      const resolved = await resolveAndMintBindings()
      if (disposed || abortController.signal.aborted) return 'unavailable'

      const totalCount = resolved.effectiveSerializable.length + testBindings.length
      if (resolved.unavailableReason) {
        disposeCurrentRuntime()
        setStatus({
          state: 'unavailable',
          reason: resolved.unavailableReason,
          bindingCount: totalCount,
          activeBindingCount: 0,
        })
        return 'unavailable'
      }
      if (totalCount === 0) {
        disposeCurrentRuntime()
        warn?.('conductable-conductor: configured with zero bindings; automation is inactive')
        setStatus({
          state: 'unavailable',
          reason: 'no_bindings_configured',
          bindingCount: 0,
          activeBindingCount: 0,
        })
        return 'empty'
      }

      const allBindings: readonly ConductorBindingConfig[] = [...resolved.minted, ...testBindings]
      if (allBindings.length === 0) {
        disposeCurrentRuntime()
        setStatus({
          state: resolved.anyForbidden ? 'failed' : 'unavailable',
          reason: resolved.anyForbidden ? 'FORBIDDEN' : 'binding_authentication_failed',
          bindingCount: totalCount,
          activeBindingCount: 0,
        })
        return 'unavailable'
      }

      disposeCurrentRuntime()
      const nextRuntime = createConductorRuntime({
        bindings: allBindings,
        enabled: true,
        ...(warn ? { warn } : {}),
        onActiveBindingsChanged: activeCount => {
          if (disposed || abortController.signal.aborted) return
          if (activeCount === 0) {
            setStatus({
              state: 'unavailable',
              reason: 'bindings_invalidated',
              bindingCount: totalCount,
              activeBindingCount: 0,
            })
            warn?.('conductable-conductor UNAVAILABLE: all active conductor bindings were invalidated')
          } else {
            setStatus({
              state: 'active',
              bindingCount: totalCount,
              activeBindingCount: activeCount,
            })
          }
        },
      })
      runtime = nextRuntime
      nextRuntime.start()
      if (disposed || abortController.signal.aborted) {
        nextRuntime.dispose()
        return 'unavailable'
      }
      const activeCount = nextRuntime.getActiveBindingCount()
      if (activeCount === 0) {
        nextRuntime.dispose()
        runtime = undefined
        setStatus({
          state: 'unavailable',
          reason: 'no_active_subscriptions',
          bindingCount: totalCount,
          activeBindingCount: 0,
        })
        warn?.('conductable-conductor failed closed (UNAVAILABLE): zero live decision subscriptions established')
        return 'unavailable'
      }
      setStatus({
        state: 'active',
        bindingCount: totalCount,
        activeBindingCount: activeCount,
      })
      return 'active'
    }

    const scheduleReconcile = (): Promise<void> => {
      const next = reconcileChain.then(async () => {
        if (disposed || abortController.signal.aborted) return
        await startResolvedRuntime()
        if (runtime) await runtime.whenIdle()
      })
      reconcileChain = next.catch(() => {})
      return next
    }

    const startHotReload = (): void => {
      activeReconciler = scheduleReconcile
      void startResolvedRuntime().catch(() => {
        disposeCurrentRuntime()
        if (!disposed && !abortController.signal.aborted) {
          setStatus({
            state: 'failed',
            reason: 'startup_failed',
            bindingCount: lastEffectiveBindings.length + testBindings.length,
            activeBindingCount: 0,
          })
          warn?.('conductable-conductor Stage 6 hot-reload startup aborted')
        }
      })
    }

    if (needsProductionServices && (!access || !coordination)) {
      const missing: string[] = []
      if (!access) missing.push(ACCESS_SERVICE_KEY)
      if (!coordination) missing.push(COORDINATION_SERVICE_KEY)
      const reason = !access ? 'missing_access_service' : 'missing_coordination_service'
      warn?.(
        `conductable-conductor failed closed (UNAVAILABLE): missing required services (${missing.join(', ')})`,
      )
      setStatus({
        state: 'unavailable',
        reason,
        missingDependencies: missing,
        bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
            bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
          bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
          bindingCount: staticBindings.length + persistedCount + testBindings.length,
          activeBindingCount: 0,
        })
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableRecoveryGateV1 is present without __conductableRecoveryGateReporterRegistry',
        )
      } else {
        setStatus({
          state: 'waiting-recovery-gate',
          bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
              bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
                bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
                bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
              activeReconciler = scheduleReconcile
              const outcome = await startResolvedRuntime()
              if (disposed || abortController.signal.aborted) return
              if (outcome === 'unavailable') {
                boundHandle.complete('automation', 'failed', { error: 'binding_authentication_failed' })
                return
              }
              boundHandle.complete('automation', 'ready')
            } catch (err) {
              if (stageStarted) {
                disposeCurrentRuntime()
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
                  bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
          if (!disposed) {
            activeReconciler = scheduleReconcile
            await startResolvedRuntime()
          }
        })
        .catch(() => {
          if (!disposed) {
            setStatus({
              state: 'failed',
              reason: 'outbox_wait_failed',
              bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
        bindingCount: staticBindings.length + persistedCount + testBindings.length,
        activeBindingCount: 0,
      })
      warn?.('conductable-conductor failed closed (UNAVAILABLE): conductableRecoveryGateV1 is absent')
    }
  }

  // Real Cordis host: use reactive `ctx.inject` so providing or reloading `conductableAccessV1`,
  // `conductableCoordinationV1`, or `conductableRecoveryGateV1` automatically disposes prior
  // wiring and re-wires cleanly.
  if (typeof rootCtx.inject === 'function' && !config?.awaitOutboxReady) {
    const requiredDeps: string[] =
      needsProductionServices || (autoResolveFromOrg && testBindings.length === 0)
        ? [ACCESS_SERVICE_KEY, COORDINATION_SERVICE_KEY, RECOVERY_GATE_SERVICE_KEY]
        : [RECOVERY_GATE_SERVICE_KEY]
    const missing = requiredDeps.filter(key => rootCtx.get?.(key) === undefined)
    if (missing.length > 0) {
      const reason = missing.includes(ACCESS_SERVICE_KEY)
        ? 'missing_access_service'
        : missing.includes(COORDINATION_SERVICE_KEY)
          ? 'missing_coordination_service'
          : 'missing_recovery_gate'
      setStatus({
        state: 'unavailable',
        reason,
        missingDependencies: missing,
        bindingCount: staticBindings.length + persistedCount + testBindings.length,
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
  CONDUCTOR_GRANT_CAPABILITIES,
  deriveProviderInstanceIdFromEndpointRef,
  hasActiveConductorGrant,
  validateSerializableBindingEntry,
  type ConductorSerializableBindingConfig,
} from './domain/binding-policy.js'
export {
  createConductorRuntime,
  formatConductorWakePrompt,
  type ConductorBindingConfig,
  type ConductorRuntimeHandle,
  type ConductorRuntimeOptions,
} from './domain/conductor-runtime.js'
export {
  mergeConductorBindings,
  resolveOrgConductorBindings,
  type OrgConductorResolutionResult,
} from './domain/org-binding-resolver.js'
export {
  openConductorConfigStore,
  resolveConductorDbPath,
  type ConductorConfigStore,
  type PersistedConductorConfig,
} from './infra/config-store.js'
