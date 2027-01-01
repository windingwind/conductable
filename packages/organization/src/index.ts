/**
 * @conductable/organization — DSH (Cordis) plugin entry.
 *
 * Provides `OrganizationRegistryV1` under `conductableOrganizationV1`, registers
 * `AuthorityAdapterV1` and the bound organization view provider on `conductableAccessV1`
 * when present, and owns a profile-scoped SQLite database (ADR-0005, ADR-0007).
 */
import type { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY, type AccessServiceV1 } from '@conductable/api-v1/access'
import { ORGANIZATION_SERVICE_KEY, type OrganizationRegistryV1 } from '@conductable/api-v1/organization'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type RestartRecoveryStageV1,
} from '@conductable/api-v1/session'
import {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
} from './domain/repository.js'
import {
  PERSONAL_DEFAULT_TEMPLATE_V1,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1,
  getBuiltinTemplate,
  listBuiltinTemplateSummaries,
  previewOrganizationTemplate,
} from './domain/templates/index.js'
import { openOrganizationDb, resolveOrganizationDbPath, type JournalMode } from './infra/sqlite.js'
import {
  createOrganizationRuntime,
  type OrganizationRuntime,
  type OrganizationRuntimeOptions,
} from './public/service.js'

/** Cordis plugin name. */
export const name = 'conductable-organization'

/** Optional access and recovery-gate service injections. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [RECOVERY_GATE_SERVICE_KEY]: { required: false },
} as const

const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry'

interface InternalRecoveryStageHandle {
  start(stage: RestartRecoveryStageV1, detail?: Readonly<Record<string, unknown>>): void
  complete(
    stage: RestartRecoveryStageV1,
    outcome: 'ready' | 'degraded' | 'failed',
    detail?: Readonly<Record<string, unknown>>,
  ): void
}

interface InternalRecoveryReporterRegistry {
  registerOwner(
    ownerId: string,
    stages: readonly RestartRecoveryStageV1[],
  ): InternalRecoveryStageHandle
}

/** Optional plugin configuration (explicit `dbPath` overrides the profile-scoped default). */
export interface OrganizationPluginConfig {
  readonly dbPath?: string
  readonly journalMode?: JournalMode
}

export {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  PERSONAL_DEFAULT_TEMPLATE_V1,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_V1,
  createOrganizationRuntime,
  getBuiltinTemplate,
  listBuiltinTemplateSummaries,
  openOrganizationDb,
  previewOrganizationTemplate,
  resolveOrganizationDbPath,
  type OrganizationRuntime,
  type OrganizationRuntimeOptions,
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    conductableOrganizationV1: OrganizationRegistryV1
  }
}

/** Activate `@conductable/organization`, provide registry, and register authority/view on access. */
export function apply(ctx: Context, config?: OrganizationPluginConfig): void {
  const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
  const internalRegistry = (
    ctx as unknown as { get(key: string): InternalRecoveryReporterRegistry | undefined }
  ).get(RECOVERY_GATE_REPORTER_REGISTRY_KEY)

  let orgGateHandle: InternalRecoveryStageHandle | undefined
  let registeredStage1 = false
  let registeredStage2 = false
  if (gate && internalRegistry) {
    const snap = gate.snapshot()
    const stage1Status = snap.stages.find(s => s.stage === 'migration-backup')?.status
    const stage2Status = snap.stages.find(s => s.stage === 'identity-grants')?.status
    const stagesToOwn: RestartRecoveryStageV1[] = []
    if (stage1Status === 'pending' || stage1Status === 'running') {
      stagesToOwn.push('migration-backup')
      registeredStage1 = true
    }
    if (stage2Status === 'pending' || stage2Status === 'running') {
      stagesToOwn.push('identity-grants')
      registeredStage2 = true
    }
    if (stagesToOwn.length > 0) {
      orgGateHandle = internalRegistry.registerOwner('conductable-organization', stagesToOwn)
      if (registeredStage1) orgGateHandle.start('migration-backup')
    }
  }

  let db: ReturnType<typeof openOrganizationDb>
  try {
    const dbPath = resolveOrganizationDbPath(ctx, config?.dbPath)
    db = openOrganizationDb(dbPath, config?.journalMode ?? 'WAL')
  } catch (err) {
    if (orgGateHandle && registeredStage1) {
      try {
        orgGateHandle.complete('migration-backup', 'failed', {
          error: err instanceof Error ? err.name : 'unknown',
        })
      } catch {
        // Ignore gate errors while propagating the storage failure.
      }
    }
    throw err
  }

  try {
    const repository = new OrganizationRepository(db)
    repository.ensureDefaultPersonalOrg()
    const runtime = createOrganizationRuntime({ repository })
    ctx.provide(ORGANIZATION_SERVICE_KEY, runtime.registry)
    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
    const disposers: Array<() => void> = []
    if (access) {
      disposers.push(access.register('authority', runtime.authority))
      disposers.push(access.register('view', runtime.viewProvider))
    }

    const abortController = new AbortController()
    let disposed = false
    if (orgGateHandle && registeredStage1) {
      orgGateHandle.complete('migration-backup', 'ready')
    }
    if (gate && orgGateHandle && registeredStage2) {
      const boundHandle = orgGateHandle
      void (async () => {
        try {
          const stage1 = await gate.waitFor('migration-backup', { signal: abortController.signal })
          if (disposed || stage1.status !== 'ready') return
          boundHandle.start('identity-grants')
          boundHandle.complete('identity-grants', 'ready')
        } catch {
          // Cleanly absorb abort/disposal without unhandled rejections.
        }
      })()
    }

    ctx.effect(() => () => {
      disposed = true
      abortController.abort()
      for (const dispose of disposers) dispose()
      db.close()
    })
  } catch (err) {
    if (orgGateHandle && registeredStage1) {
      try {
        orgGateHandle.complete('migration-backup', 'failed', {
          error: err instanceof Error ? err.name : 'unknown',
        })
      } catch {
        // Ignore gate errors while propagating the startup failure.
      }
    }
    db.close()
    throw err
  }
}
