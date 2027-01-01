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
import type { RuntimeEventV1, SessionClientV1 } from '@conductable/api-v1/session'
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
import { createDecisionService, type NativeRequestVerifier } from './domain/decision-service.js'
import { SqliteDecisionRepository } from './infra/sqlite-decision-repository.js'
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

/** Optional host service injections for bound view and terminal-task authority fence registration. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [ORGANIZATION_SERVICE_KEY]: { required: false },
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
  readonly resolveSessionClient?: (principal: AccessPrincipalV1) => SessionClientV1 | undefined
  readonly subscribeSessionEvents?: (listener: (event: RuntimeEventV1) => void) => Disposer
  readonly autoDispatchDecisionApply?: boolean
  readonly clock?: () => IsoTimestamp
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

/** Activates `@conductable/coordination` inside a Cordis host and registers cleanup on dispose. */
export function apply(ctx: Context, config?: CoordinationPluginConfig): void {
  const dbPath = resolveCoordinationDbPath(ctx, config?.dbPath)
  const db = openCoordinationDb(dbPath, config?.journalMode ?? 'WAL')
  let decisionRepo: SqliteDecisionRepository | undefined
  try {
    const decisionDbPath = resolveDecisionDbPath(dbPath, config?.decisionDbPath)
    decisionRepo = new SqliteDecisionRepository({ dbPath: decisionDbPath })
    const decisionService = createDecisionService({
      repository: decisionRepo,
      ...(config?.verifyNativeRequest ? { verifyNativeRequest: config.verifyNativeRequest } : {}),
      ...(config?.resolveSessionClient ? { resolveSessionClient: config.resolveSessionClient } : {}),
      ...(config?.clock ? { clock: config.clock } : {}),
    })

    let publishEvents: ((events: Parameters<CoordinationRuntime['publishEvents']>[0]) => void) | undefined
    const repository = new CoordinationRepository(db, (events) => publishEvents?.(events))
    const runtime = createCoordinationRuntime({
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
    })
    publishEvents = runtime.publishEvents

    const services = ctx as unknown as {
      [ACCESS_SERVICE_KEY]?: AccessServiceV1
      [ORGANIZATION_SERVICE_KEY]?: OrganizationRegistryV1
      provide?: (key: string, value: unknown) => void
    }
    services.provide?.(COORDINATION_SERVICE_KEY, runtime.registry)

    const disposers: Array<() => void> = []
    const orgRegistry = services[ORGANIZATION_SERVICE_KEY]
    if (orgRegistry) {
      disposers.push(orgRegistry.register('policy', runtime.terminalFencePolicy))
    }
    const accessService = services[ACCESS_SERVICE_KEY]
    if (accessService) {
      disposers.push(accessService.register('view', runtime.viewProvider))
    }

    const repoToClose = decisionRepo
    ctx.effect(() => () => {
      for (const dispose of disposers) dispose()
      runtime.dispose()
      decisionService.dispose()
      repoToClose.close()
      db.close()
    })
  } catch (err) {
    decisionRepo?.close()
    db.close()
    throw err
  }
}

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
