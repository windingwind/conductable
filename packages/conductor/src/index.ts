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
import type { Cursor, Disposer, ResultV1 } from '@conductable/api-v1/common'
import { COORDINATION_SERVICE_KEY } from '@conductable/api-v1/coordination'
import {
  isChannelEndpointRef,
  parseChannelEndpointRef,
  type EndpointRef,
  type ParticipantId,
  type ParticipantKind,
  type ScopeId,
} from '@conductable/api-v1/organization'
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

const SERIALIZABLE_BINDING_KEYS: ReadonlySet<string> = new Set([
  'participantId',
  'providerInstanceId',
  'endpointRef',
  'sessionId',
  'adopt',
  'toolAttachmentRef',
  'workspace',
  'title',
  'scopeId',
])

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

interface GrantRow {
  readonly id: string
  readonly principalId: ParticipantId
  readonly capability: string
  readonly scopeId: ScopeId
  readonly resourceRef?: string
  readonly effect: 'allow' | 'deny'
  readonly expiresAt?: string
  readonly revokedAt?: string
}

const CONDUCTOR_ACTION_CAPABILITIES: ReadonlySet<string> = new Set([
  'coordination.decision.respond',
  'coordination.decision.escalate',
  '*',
])

const CONDUCTOR_READ_CAPABILITIES: ReadonlySet<string> = new Set([
  'coordination.decision.read',
  '*',
])

function hasActiveScopeWideGrant(
  grants: readonly GrantRow[],
  scopeId: ScopeId,
  allowedCapabilities: ReadonlySet<string>,
): boolean {
  let hasAllow = false
  for (const g of grants) {
    if (g.scopeId !== scopeId) continue
    if (g.revokedAt) continue
    if (g.resourceRef !== undefined && g.resourceRef.length > 0) continue
    if (!allowedCapabilities.has(g.capability)) continue
    if (g.effect === 'deny') return false
    if (g.effect === 'allow') hasAllow = true
  }
  return hasAllow
}

function hasActiveConductorGrant(grants: readonly GrantRow[], scopeId: ScopeId): boolean {
  return (
    hasActiveScopeWideGrant(grants, scopeId, CONDUCTOR_READ_CAPABILITIES) &&
    hasActiveScopeWideGrant(grants, scopeId, CONDUCTOR_ACTION_CAPABILITIES)
  )
}

interface ParticipantRow {
  readonly id: ParticipantId
  readonly kind: ParticipantKind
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

const WORKSPACE_REF_KEYS: ReadonlySet<string> = new Set(['rootPath', 'label', 'vcsRoot', 'branch'])

function isValidWorkspaceRef(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!WORKSPACE_REF_KEYS.has(key)) return false
    const v = rec[key]
    if (v !== undefined && typeof v !== 'string') return false
  }
  return typeof rec['rootPath'] === 'string' && rec['rootPath'].trim().length > 0
}

function validateSerializableBindingEntry(entry: unknown): ConductorSerializableBindingConfig | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined
  const rec = entry as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (!SERIALIZABLE_BINDING_KEYS.has(key)) return undefined
    const val = rec[key]
    if (typeof val === 'function' || typeof val === 'symbol') return undefined
  }
  if (typeof rec['participantId'] !== 'string' || rec['participantId'].trim().length === 0) return undefined
  if (typeof rec['providerInstanceId'] !== 'string' || rec['providerInstanceId'].trim().length === 0) return undefined
  if (typeof rec['scopeId'] !== 'string' || rec['scopeId'].trim().length === 0) return undefined
  if (rec['endpointRef'] !== undefined && (typeof rec['endpointRef'] !== 'string' || rec['endpointRef'].trim().length === 0)) {
    return undefined
  }
  if (rec['sessionId'] !== undefined && (typeof rec['sessionId'] !== 'string' || rec['sessionId'].trim().length === 0)) {
    return undefined
  }
  if (rec['adopt'] !== undefined && typeof rec['adopt'] !== 'boolean') return undefined
  if (
    rec['toolAttachmentRef'] !== undefined &&
    (typeof rec['toolAttachmentRef'] !== 'string' || rec['toolAttachmentRef'].trim().length === 0)
  ) {
    return undefined
  }
  if (rec['title'] !== undefined && typeof rec['title'] !== 'string') return undefined
  if (rec['workspace'] !== undefined && !isValidWorkspaceRef(rec['workspace'])) return undefined
  return rec as unknown as ConductorSerializableBindingConfig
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

/**
 * Strictly JSON-serializable conductor level binding configuration (production YAML/Cordis config).
 * The plugin mints each agent participant's `BoundClientV1` through `conductableAccessV1`
 * (`AccessServiceV1.authenticate`) using the participant's sole active primary endpoint binding.
 */
export interface ConductorSerializableBindingConfig {
  /** Stable organization agent participant representing this conductor level (never `'human'`). */
  readonly participantId: ParticipantId
  /** Target provider instance (typically `'provider-dsh:local'`). */
  readonly providerInstanceId: ProviderInstanceId
  /** Optional expected active primary endpoint ref for this conductor participant (never a channel ref). */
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
  /** Required organization scope authorizing this conductor binding and filtering Decision events. */
  readonly scopeId: ScopeId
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
  /** Number of bindings currently holding live Decision subscriptions. */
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
 * owner (spec p.32, ADR-0012): resolves `conductableAccessV1`, `conductableCoordinationV1`, and
 * `conductableRecoveryGateV1` via reactive `ctx.inject`, mints agent-only participant-bound
 * `BoundClientV1` handles for serializable `bindings`, reports `UNAVAILABLE` loudly when required
 * dependencies or bindings are absent or invalidated, and cleans up & re-wires cleanly on dispose
 * or service reload.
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

    const releaseVerifier = (): void => {
      pendingTokens.clear()
      try {
        disposeVerifier?.()
      } catch {
        // Isolate verifier cleanup errors on disposal or minting completion.
      }
      disposeVerifier = undefined
    }

    activeCtx.effect(() => () => {
      disposed = true
      abortController.abort()
      releaseVerifier()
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

    const resolveActiveAgentPrimary = async (
      ownerClient: BoundClientV1,
      participantsById: ReadonlyMap<ParticipantId, ParticipantRow>,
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
      })) as ResultV1<{ readonly items: readonly GrantRow[] }>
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
      })) as ResultV1<{ readonly items: readonly ActiveBindingRow[] }>
      if (!page.ok) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): organization binding lookup failed for '${binding.participantId}' (${page.error.code})`,
        )
        return { ok: false, forbidden: false }
      }
      // Enforce the sole active primary invariant first, then require any explicit endpointRef to match it.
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
      if (isChannelEndpointRef(chosen.endpointRef) || parseChannelEndpointRef(chosen.endpointRef)) {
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

    const mintSerializableBindings = async (): Promise<{
      readonly bindings: readonly ConductorBindingConfig[]
      readonly anyForbidden: boolean
    }> => {
      if (serializableBindings.length === 0) return { bindings: [], anyForbidden: false }
      if (!access) {
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 is absent; cannot authenticate serializable bindings',
        )
        return { bindings: [], anyForbidden: false }
      }
      if (typeof access.getOwnerSecret !== 'function') {
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableAccessV1 cannot resolve active participant bindings',
        )
        return { bindings: [], anyForbidden: false }
      }
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      if (!ownerAuth.ok) {
        warn?.(
          `conductable-conductor failed closed (UNAVAILABLE): localOwner lookup failed while resolving conductor bindings (${ownerAuth.error.code})`,
        )
        return { bindings: [], anyForbidden: false }
      }
      const participantsById = new Map<ParticipantId, ParticipantRow>()
      let participantCursor: Cursor | undefined
      for (;;) {
        const participantsPage = (await ownerAuth.value.organization.query('participants', {
          ...(participantCursor !== undefined ? { cursor: participantCursor } : {}),
        })) as ResultV1<{ readonly items: readonly ParticipantRow[]; readonly nextCursor?: Cursor }>
        if (!participantsPage.ok) {
          warn?.(
            `conductable-conductor failed closed (UNAVAILABLE): organization participant lookup failed (${participantsPage.error.code})`,
          )
          return { bindings: [], anyForbidden: false }
        }
        for (const p of participantsPage.value.items) participantsById.set(p.id, p)
        if (!participantsPage.value.nextCursor) break
        participantCursor = participantsPage.value.nextCursor
      }

      if (!ensureIngressVerifier(access)) {
        return { bindings: [], anyForbidden: false }
      }
      const minted: ConductorBindingConfig[] = []
      let anyForbidden = false
      try {
        for (const rawCfg of serializableBindings) {
          if (disposed || abortController.signal.aborted) return { bindings: [], anyForbidden }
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
          // Verify effective authorization through the minted principal's organization authority engine
          // (exact action / literal '*' matching, resourceRef checks, denies, and registered policies).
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
      return { bindings: minted, anyForbidden }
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
      if (serializableBindings.length > 0 && !coordination) {
        warn?.(
          'conductable-conductor failed closed (UNAVAILABLE): conductableCoordinationV1 is absent; cannot subscribe to decisions',
        )
        setStatus({
          state: 'unavailable',
          reason: 'missing_coordination_service',
          missingDependencies: [COORDINATION_SERVICE_KEY],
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

      const mintedResult = await mintSerializableBindings()
      if (disposed || abortController.signal.aborted) return 'unavailable'
      const allBindings: readonly ConductorBindingConfig[] = [...mintedResult.bindings, ...testBindings]
      if (allBindings.length === 0) {
        setStatus({
          state: mintedResult.anyForbidden ? 'failed' : 'unavailable',
          reason: mintedResult.anyForbidden ? 'FORBIDDEN' : 'binding_authentication_failed',
          bindingCount: totalBindingCount,
          activeBindingCount: 0,
        })
        return 'unavailable'
      }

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
              bindingCount: totalBindingCount,
              activeBindingCount: 0,
            })
            warn?.('conductable-conductor UNAVAILABLE: all active conductor bindings were invalidated')
          } else {
            setStatus({
              state: 'active',
              bindingCount: totalBindingCount,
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
          bindingCount: totalBindingCount,
          activeBindingCount: 0,
        })
        warn?.('conductable-conductor failed closed (UNAVAILABLE): zero live decision subscriptions established')
        return 'unavailable'
      }
      setStatus({
        state: 'active',
        bindingCount: totalBindingCount,
        activeBindingCount: activeCount,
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

    if (serializableBindings.length > 0 && (!access || !coordination)) {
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

  // Real Cordis host: use reactive `ctx.inject` so providing or reloading `conductableAccessV1`,
  // `conductableCoordinationV1`, or `conductableRecoveryGateV1` automatically disposes prior
  // wiring and re-wires cleanly.
  if (typeof rootCtx.inject === 'function' && !config?.awaitOutboxReady) {
    const requiredDeps: string[] =
      serializableBindings.length > 0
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
