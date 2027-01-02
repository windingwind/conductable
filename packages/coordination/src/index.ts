/**
 * @conductable/coordination — DSH (Cordis) plugin entry (R04; ADR-0005, ADR-0007, ADR-0010).
 *
 * Provides `CoordinationRegistryV1` under `conductableCoordinationV1`, registers the bound
 * coordination view provider on `conductableAccessV1` when present, and registers the synchronous
 * terminal-task authority fence on `conductableOrganizationV1` via `register('policy', ...)`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY, type AccessPrincipalV1, type AccessServiceV1 } from '@conductable/api-v1/access'
import type { Disposer, IsoTimestamp } from '@conductable/api-v1/common'
import { COORDINATION_SERVICE_KEY, type CoordinationRegistryV1 } from '@conductable/api-v1/coordination'
import { ORGANIZATION_SERVICE_KEY, type OrganizationRegistryV1 } from '@conductable/api-v1/organization'
import type { ParticipantId } from '@conductable/api-v1/organization'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RuntimeEventV1,
  type SessionClientV1,
} from '@conductable/api-v1/session'
import {
  CoordinationRepository,
  type CoordinationOutboxRow,
  type LedgerContext,
  type RestartReconcileOptions,
  type RestartReconcileSummary,
} from './domain/repository.js'
import {
  TERMINAL_TASK_FENCE_POLICY_ID,
  createTerminalTaskFencePolicy,
} from './domain/terminal-fence-policy.js'
import {
  CoordinationError,
  openCoordinationDb,
  resolveCoordinationDbPath,
  type JournalMode,
} from './infra/sqlite.js'
import {
  createDecisionService,
  type NativeRequestVerifier,
  type ParticipantKindResolver,
} from './domain/decision-service.js'
import { SqliteDecisionRepository } from './infra/sqlite-decision-repository.js'
import {
  registerCoordinationStage1Owner,
  startCoordinationStage5Gate,
  type CoordinationRecoveryReporter,
} from './public/recovery-gate.js'
import {
  createCoordinationRuntime,
  type CoordinationRuntime,
  type CoordinationRuntimeOptions,
  type DeliverTaskReportFn,
  type IssueTaskGrantFn,
  type RevokeTaskGrantFn,
} from './public/service.js'

/** Cordis plugin name for `@conductable/coordination`. */
export const name = 'conductable-coordination'

/** Optional host service injections for bound view and Boot 2 recovery gate. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [RECOVERY_GATE_SERVICE_KEY]: { required: false },
} as const

/** Optional plugin configuration (explicit `dbPath` overrides the profile-scoped default). */
export interface CoordinationPluginConfig {
  readonly dbPath?: string
  readonly decisionDbPath?: string
  readonly journalMode?: JournalMode
  readonly standaloneOwnerId?: ParticipantId
  readonly issueTaskGrant?: IssueTaskGrantFn
  readonly revokeTaskGrant?: RevokeTaskGrantFn
  readonly deliverTaskReport?: DeliverTaskReportFn
  readonly verifyNativeRequest?: NativeRequestVerifier
  readonly resolveParticipantKind?: ParticipantKindResolver
  readonly resolveSessionClient?: (principal: AccessPrincipalV1) => SessionClientV1 | undefined
  readonly subscribeSessionEvents?: (listener: (event: RuntimeEventV1) => void) => Disposer
  readonly autoDispatchDecisionApply?: boolean
  readonly clock?: () => IsoTimestamp
  readonly pollIntervalMs?: number
  readonly restartReconcileOptions?: RestartReconcileOptions
  /**
   * Explicit opt-in for isolated standalone tests running without `conductableRecoveryGateV1`
   * (ADR-0012 §2). Defaults to `false` (fail closed when gate is absent).
   */
  readonly allowStandaloneWithoutGate?: boolean
  /** Optional Stage 5 reporter handle invoked around the initial reconciliation + outbox drain pass. */
  readonly recoveryReporter?: CoordinationRecoveryReporter
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    conductableCoordinationV1: CoordinationRegistryV1
  }
}

function resolveDecisionDbPath(taskDbPath: string, override?: string): string {
  if (override !== undefined) return override
  if (taskDbPath === ':memory:') return ':memory:'
  return taskDbPath.endsWith('.sqlite')
    ? `${taskDbPath.slice(0, -'.sqlite'.length)}-decisions.sqlite`
    : `${taskDbPath}-decisions.sqlite`
}

function createOrgParticipantKindResolver(ctx: Context): ParticipantKindResolver {
  let ownerOrgPromise:
    | Promise<
        | {
            query(
              name: 'participants',
              input: { readonly cursor?: string; readonly limit?: number },
            ): Promise<{
              readonly ok: boolean
              readonly value?: {
                readonly items: readonly { readonly id: ParticipantId; readonly kind: 'agent' | 'human' | 'service' }[]
                readonly nextCursor?: string
              }
            }>
          }
        | undefined
      >
    | undefined

  return async (participantId: ParticipantId) => {
    const services = ctx as unknown as {
      [ACCESS_SERVICE_KEY]?: AccessServiceV1 & { getOwnerSecret?: () => string }
      get?: (key: string) => unknown
    }
    const access =
      services[ACCESS_SERVICE_KEY] ??
      (services.get?.(ACCESS_SERVICE_KEY) as (AccessServiceV1 & { getOwnerSecret?: () => string }) | undefined)
    if (!access || typeof access.getOwnerSecret !== 'function' || typeof access.authenticate !== 'function') {
      return undefined
    }
    if (!ownerOrgPromise) {
      ownerOrgPromise = access
        .authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
        .then((res) => (res.ok ? (res.value.organization as never) : undefined))
        .catch(() => undefined)
    }
    const org = await ownerOrgPromise
    if (!org) {
      ownerOrgPromise = undefined
      return undefined
    }
    let cursor: string | undefined
    for (let page = 0; page < 50; page += 1) {
      const res = await org.query('participants', cursor ? { cursor, limit: 200 } : { limit: 200 })
      if (!res.ok || !res.value) return undefined
      const hit = res.value.items.find((p) => p.id === participantId)
      if (hit) return hit.kind
      if (!res.value.nextCursor) return undefined
      cursor = res.value.nextCursor
    }
    return undefined
  }
}

/** Activates `@conductable/coordination` inside a Cordis host and registers cleanup on dispose. */
export function apply(ctx: Context, config?: CoordinationPluginConfig): void {
  const stage1 = registerCoordinationStage1Owner(ctx, Boolean(config?.recoveryReporter))
  let db: ReturnType<typeof openCoordinationDb> | undefined
  let decisionRepo: SqliteDecisionRepository | undefined
  try {
    const dbPath = resolveCoordinationDbPath(ctx, config?.dbPath)
    db = openCoordinationDb(dbPath, config?.journalMode ?? 'WAL')
    const decisionDbPath = resolveDecisionDbPath(dbPath, config?.decisionDbPath)
    decisionRepo = new SqliteDecisionRepository({ dbPath: decisionDbPath })
  } catch (err) {
    stage1.completeStage1Failed(err)
    decisionRepo?.close()
    db?.close()
    throw err
  }
  stage1.completeStage1Ready()

  const activeDb = db
  const activeDecisionRepo = decisionRepo
  const disposers: Array<() => void> = []
  let decisionService: ReturnType<typeof createDecisionService> | undefined
  let runtime: CoordinationRuntime | undefined
  let stage5Started = false
  let decisionDispatchAllowed = false
  try {
    const accessCheck = (
      (ctx as unknown as { [ACCESS_SERVICE_KEY]?: { getOwnerSecret?: unknown }; get?: (k: string) => unknown })[
        ACCESS_SERVICE_KEY
      ] ?? (ctx as unknown as { get?: (k: string) => unknown }).get?.(ACCESS_SERVICE_KEY)
    ) as { getOwnerSecret?: unknown } | undefined
    const resolveParticipantKind =
      config?.resolveParticipantKind ??
      (typeof accessCheck?.getOwnerSecret === 'function' ? createOrgParticipantKindResolver(ctx) : undefined)
    decisionService = createDecisionService({
      repository: activeDecisionRepo,
      ...(resolveParticipantKind ? { resolveParticipantKind } : {}),
      ...(config?.verifyNativeRequest ? { verifyNativeRequest: config.verifyNativeRequest } : {}),
      ...(config?.resolveSessionClient ? { resolveSessionClient: config.resolveSessionClient } : {}),
      ...(config?.clock ? { clock: config.clock } : {}),
    })

    let publishEvents: ((events: Parameters<CoordinationRuntime['publishEvents']>[0]) => void) | undefined
    const repository = new CoordinationRepository(activeDb, (events) => publishEvents?.(events))
    const restoredLeaseIds = repository.listExecutionLeaseIds()
    runtime = createCoordinationRuntime({
      repository,
      decisionService,
      ...(config?.standaloneOwnerId ? { standaloneOwnerId: config.standaloneOwnerId } : {}),
      ...(config?.issueTaskGrant ? { issueTaskGrant: config.issueTaskGrant } : {}),
      ...(config?.revokeTaskGrant ? { revokeTaskGrant: config.revokeTaskGrant } : {}),
      ...(config?.deliverTaskReport ? { deliverTaskReport: config.deliverTaskReport } : {}),
      ...(config?.resolveSessionClient ? { resolveSessionClient: config.resolveSessionClient } : {}),
      ...(config?.subscribeSessionEvents ? { subscribeSessionEvents: config.subscribeSessionEvents } : {}),
      ...(config?.autoDispatchDecisionApply !== undefined
        ? { autoDispatchDecisionApply: config.autoDispatchDecisionApply }
        : {}),
      isDecisionDispatchAllowed: () => decisionDispatchAllowed,
    })
    publishEvents = runtime.publishEvents

    const services = ctx as unknown as {
      [ACCESS_SERVICE_KEY]?: AccessServiceV1
      [ORGANIZATION_SERVICE_KEY]?: OrganizationRegistryV1
      provide?: (key: string, value: unknown) => void
      get?: (key: string) => unknown
      inject?: (deps: readonly string[], callback: (subCtx: Context) => void) => { dispose?: () => void } | void
    }
    services.provide?.(COORDINATION_SERVICE_KEY, runtime.registry)

    const activeRuntime = runtime
    if (typeof services.inject === 'function') {
      const orgFork = services.inject([ORGANIZATION_SERVICE_KEY], (orgCtx) => {
        const reg =
          (orgCtx as unknown as { [ORGANIZATION_SERVICE_KEY]?: OrganizationRegistryV1 })[ORGANIZATION_SERVICE_KEY] ??
          ((orgCtx as unknown as { get?: (key: string) => unknown }).get?.(ORGANIZATION_SERVICE_KEY) as
            | OrganizationRegistryV1
            | undefined)
        if (!reg) return
        const disposeFence = reg.register('policy', activeRuntime.terminalFencePolicy)
        orgCtx.effect(() => () => disposeFence())
      })
      if (orgFork && typeof orgFork.dispose === 'function') {
        disposers.push(() => orgFork.dispose?.())
      }
    } else {
      const orgRegistry =
        services[ORGANIZATION_SERVICE_KEY] ??
        (services.get?.(ORGANIZATION_SERVICE_KEY) as OrganizationRegistryV1 | undefined)
      if (orgRegistry) {
        disposers.push(orgRegistry.register('policy', activeRuntime.terminalFencePolicy))
      }
    }

    const accessService =
      services[ACCESS_SERVICE_KEY] ?? (services.get?.(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined)
    if (accessService) {
      disposers.push(accessService.register('view', activeRuntime.viewProvider))
    }

    const stage5 = startCoordinationStage5Gate({
      ctx,
      runtime: activeRuntime,
      stage1,
      restoredLeaseIds,
      ...(config?.recoveryReporter ? { recoveryReporter: config.recoveryReporter } : {}),
      ...(config?.allowStandaloneWithoutGate !== undefined
        ? { allowStandaloneWithoutGate: config.allowStandaloneWithoutGate }
        : {}),
      ...(config?.pollIntervalMs !== undefined ? { pollIntervalMs: config.pollIntervalMs } : {}),
      ...(config?.restartReconcileOptions
        ? { restartReconcileOptions: config.restartReconcileOptions }
        : {}),
      onOutboxReady: () => {
        decisionDispatchAllowed = true
      },
    })
    stage5Started = true

    const activeDecisionService = decisionService
    ctx.effect(() => () => {
      for (const dispose of disposers) dispose()
      const finalize = () => {
        activeRuntime.dispose()
        activeDecisionService.dispose()
        activeDecisionRepo.close()
        activeDb.close()
      }
      const pending = stage5.dispose()
      if (pending) return pending.then(finalize)
      finalize()
      return undefined
    })
  } catch (err) {
    if (!stage5Started && stage1.earlyStage5Reporter) {
      try {
        stage1.earlyStage5Reporter.startOutbox()
        stage1.earlyStage5Reporter.completeOutbox('failed', {
          error: err instanceof Error ? err.name : 'unknown',
        })
      } catch {
        // Ignore gate errors while propagating plugin setup failure.
      }
    }
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // Best-effort cleanup on partial activation failure.
      }
    }
    runtime?.dispose()
    decisionService?.dispose()
    activeDecisionRepo.close()
    activeDb.close()
    throw err
  }
}

export {
  type CoordinationRecoveryReporter,
} from './public/recovery-gate.js'

export {
  CoordinationError,
  CoordinationRepository,
  TERMINAL_TASK_FENCE_POLICY_ID,
  createCoordinationRuntime,
  createTerminalTaskFencePolicy,
  openCoordinationDb,
  resolveCoordinationDbPath,
  type CoordinationOutboxRow,
  type CoordinationRuntime,
  type CoordinationRuntimeOptions,
  type DeliverTaskReportFn,
  type IssueTaskGrantFn,
  type JournalMode,
  type LedgerContext,
  type RestartReconcileOptions,
  type RestartReconcileSummary,
  type RevokeTaskGrantFn,
}

export {
  buildResolveRequestInput,
  computeResolveRequestDigest,
  type BoundApplyContext,
} from './domain/decision-apply.js'
export {
  createDecisionService,
  type DecisionClientView,
  type DecisionCommandName,
  type DecisionQueryName,
  type DecisionServiceHandle,
  type DecisionServiceOptions,
  type NativeRequestVerifier,
  type ParticipantKindResolver,
} from './domain/decision-service.js'
export {
  deterministicApplyRequestId,
  EscalationPolicyRegistry,
  type EvaluatedRoute,
} from './domain/routing.js'
export {
  InMemoryDecisionRepository,
  type CreateDecisionAtomicInput,
  type DecisionLedgerWrite,
  type DecisionOutboxEntry,
  type DecisionRepository,
  type ListDecisionsFilter,
  type UpdateDecisionCasInput,
} from './infra/decision-repository.js'
export {
  DECISION_SCHEMA_VERSION,
  SqliteDecisionRepository,
  type SqliteDecisionRepositoryOptions,
} from './infra/sqlite-decision-repository.js'
