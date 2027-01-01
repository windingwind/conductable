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

/** Optional access service injection for registering authority adapter and bound view provider. */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
} as const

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
  const dbPath = resolveOrganizationDbPath(ctx, config?.dbPath)
  const db = openOrganizationDb(dbPath, config?.journalMode ?? 'WAL')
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
    ctx.effect(() => () => {
      for (const dispose of disposers) dispose()
      db.close()
    })
  } catch (err) {
    db.close()
    throw err
  }
}
