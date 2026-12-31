/**
 * @conductable/organization — DSH (Cordis) plugin entry.
 *
 * Provides `conductableOrganizationV1` backed by a profile-scoped SQLite database
 * (ADR-0005), creating the default personal organization on first start and closing
 * the database cleanly on disposal without deleting persisted data.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ORGANIZATION_SERVICE_KEY, type OrganizationServiceV1 } from '@conductable/api-v1/organization'
import { OrganizationError } from './domain/errors.js'
import {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
} from './domain/repository.js'
import { openOrganizationDb, resolveOrganizationDbPath, type JournalMode } from './infra/sqlite.js'
import { createOrganizationService } from './public/service.js'

/** Cordis plugin name. */
export const name = 'conductable-organization'

/** Optional plugin configuration (explicit `dbPath` overrides the profile-scoped default). */
export interface OrganizationPluginConfig {
  readonly dbPath?: string
  readonly journalMode?: JournalMode
}

export {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationError,
  OrganizationRepository,
  createOrganizationService,
  openOrganizationDb,
  resolveOrganizationDbPath,
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    conductableOrganizationV1: OrganizationServiceV1
  }
}

/** Activate `@conductable/organization` and register `conductableOrganizationV1` on `ctx`. */
export function apply(ctx: Context, config?: OrganizationPluginConfig): void {
  const dbPath = resolveOrganizationDbPath(ctx, config?.dbPath)
  const db = openOrganizationDb(dbPath, config?.journalMode ?? 'WAL')
  try {
    const repository = new OrganizationRepository(db)
    repository.ensureDefaultPersonalOrg()
    const service = createOrganizationService({ repository })
    ctx.provide(ORGANIZATION_SERVICE_KEY, service)
    ctx.effect(() => () => {
      db.close()
    })
  } catch (err) {
    db.close()
    throw err
  }
}
