/**
 * `@conductable/session` — DSH (Cordis) plugin entry providing `conductableAccessV1` and
 * `conductableSessionV1` backed by profile-local SQLite (`node:sqlite`, ADR-0005, ADR-0007 §2, §9).
 * Uses only `@conductable/api-v1` across conductable package boundaries and never imports providers.
 */
import { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY } from '@conductable/api-v1/access'
import { RECOVERY_GATE_SERVICE_KEY, SESSION_SERVICE_KEY } from '@conductable/api-v1/session'
import { createAccessService } from './access/access-service.js'
import { FileOwnerSecretStore, InMemoryOwnerSecretStore, type OwnerSecretStore } from './access/owner-secret.js'
import { createRecoveryGate, type RecoveryGateRuntime } from './domain/recovery-gate.js'
import {
  resolveSessionBackupDir,
  resolveSessionDbPath,
  type SessionJournalMode,
} from './infra/sqlite-helpers.js'
import { SqliteSessionRepository } from './infra/sqlite-repository.js'
import { createSessionRegistry, type SessionLogger } from './public/service.js'

/** Cordis plugin name for `@conductable/session`. */
export const name = 'conductable-session'

/** Optional plugin configuration (explicit `dbPath` overrides the profile-scoped ADR-0005 default). */
export interface SessionPluginConfig {
  /** Explicit SQLite file path or `':memory:'` override. */
  readonly dbPath?: string
  /** Optional explicit backup directory for pre-migration backups. */
  readonly backupDir?: string
  /** SQLite journal mode; defaults to `'WAL'`. */
  readonly journalMode?: SessionJournalMode
  /** Optional externally constructed recovery gate runtime (ADR-0012); defaults to a fresh instance. */
  readonly recoveryGate?: RecoveryGateRuntime
  /**
   * Explicit opt-in for isolated standalone profiles without organization/provider stage owners
   * (ADR-0012 §2). Defaults to `false` so `@conductable/session` never marks `identity-grants`
   * or provider stages ready on behalf of their actual owners.
   */
  readonly allowStandaloneRecovery?: boolean
  /**
   * Optional explicit list of Stage 1 (`migration-backup`) owner plugin IDs that must complete
   * before Stage 1 can advance to `'ready'` (ADR-0012 §1). Always unioned with peer storage
   * plugins already mounted in this recovery-gate scope during the initial boot turn; plugins
   * mounted sequentially/asynchronously after `@conductable/session`'s Stage 1 microtask must be
   * declared here to hold Stage 1 deterministically.
   */
  readonly expectedStage1Owners?: readonly string[]
  /**
   * Fail-closed timeout (ms) for declared Stage 1 (`migration-backup`) peer owners to register
   * and complete (defaults to `10_000` ms when peer Stage 1 owners are declared).
   */
  readonly stage1RegistrationTimeoutMs?: number
}

/** Internal Cordis service key for stage-owner registration (never exposed on `conductableRecoveryGateV1`). */
const RECOVERY_GATE_REPORTER_REGISTRY_KEY = '__conductableRecoveryGateReporterRegistry' as const

/** Known sibling storage plugins that own Stage 1 (`migration-backup`) SQLite databases. */
const KNOWN_STAGE1_OWNER_PLUGINS: ReadonlySet<string> = new Set([
  'conductable-organization',
  'conductable-messaging',
  'conductable-coordination',
])

function discoverMountedStage1Owners(ctx: Context): string[] {
  const reg = (
    ctx as unknown as {
      registry?: {
        values?: () => Iterable<{
          name?: unknown
          fibers?: Iterable<{ ctx?: Record<symbol, Record<string, unknown> | undefined> }>
        }>
      }
    }
  ).registry
  if (!reg || typeof reg.values !== 'function') return []
  const isolateSym = Context.isolate
  const myGateSlot = (ctx as unknown as Record<symbol, Record<string, unknown> | undefined>)[isolateSym]?.[
    RECOVERY_GATE_SERVICE_KEY
  ]
  const found: string[] = []
  for (const runtime of reg.values()) {
    if (typeof runtime?.name !== 'string' || !KNOWN_STAGE1_OWNER_PLUGINS.has(runtime.name)) continue
    if (!runtime.fibers) continue
    for (const fiber of runtime.fibers) {
      const fiberGateSlot = fiber?.ctx?.[isolateSym]?.[RECOVERY_GATE_SERVICE_KEY]
      if (fiberGateSlot === myGateSlot) {
        found.push(runtime.name)
        break
      }
    }
  }
  return found
}

const SAFE_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function resolveOwnerSecretStore(ctx: Context): OwnerSecretStore {
  const profile = ctx.get('profileContext') as { readonly name?: string } | undefined
  const dshPath = ctx.get('dshPath') as ((category: string, ...segments: string[]) => string) | undefined
  if (profile?.name && SAFE_PROFILE_NAME.test(profile.name) && typeof dshPath === 'function') {
    return new FileOwnerSecretStore(dshPath('data', 'profiles', profile.name, 'conductable-session', 'owner.secret'))
  }
  return new InMemoryOwnerSecretStore()
}

function openPluginRepository(ctx: Context, config?: SessionPluginConfig): SqliteSessionRepository {
  // ADR-0005: always fail closed unless an explicit dbPath (e.g. ':memory:' in standalone tests) is passed.
  const dbPath = resolveSessionDbPath(ctx, config?.dbPath)
  const backupDir = resolveSessionBackupDir(ctx, config?.backupDir, dbPath)
  return new SqliteSessionRepository({
    dbPath,
    ...(backupDir !== undefined ? { backupDir } : {}),
    ...(config?.journalMode !== undefined ? { journalMode: config.journalMode } : {}),
  })
}

/** Activates `@conductable/session` in a Cordis host context, providing `conductableAccessV1` and `conductableSessionV1`. */
export function apply(ctx: Context, config?: SessionPluginConfig): void {
  const logger: SessionLogger | undefined =
    typeof (ctx as { logger?: { warn?: (m: string) => void } }).logger?.warn === 'function'
      ? { warn: msg => (ctx as { logger: { warn(m: string): void } }).logger.warn(msg) }
      : undefined
  const repository = openPluginRepository(ctx, config)
  try {
    const access = createAccessService({ ownerSecretStore: resolveOwnerSecretStore(ctx) })
    const session = createSessionRegistry({ repository, ...(logger ? { logger } : {}) })
    const ownsGate = config?.recoveryGate === undefined
    const recoveryGate = config?.recoveryGate ?? createRecoveryGate()
    const disposeView = access.register('view', { kind: 'session', open: principal => session.openView(principal) })
    const abortController = new AbortController()
    let disposed = false
    let stage1Timeout: ReturnType<typeof setTimeout> | undefined

    // Publish services and internal reporter registry BEFORE advancing any recovery stage so
    // sibling plugins applied in the same boot turn can register as Stage 1–5 owners without CONFLICT.
    ctx.provide(ACCESS_SERVICE_KEY, access)
    ctx.provide(SESSION_SERVICE_KEY, session)
    ctx.provide(RECOVERY_GATE_SERVICE_KEY, recoveryGate.observer)
    ;(ctx as unknown as { provide(key: string, value: unknown): void }).provide(
      RECOVERY_GATE_REPORTER_REGISTRY_KEY,
      Object.freeze({ registerOwner: recoveryGate.registerOwner }),
    )

    if (ownsGate && config?.allowStandaloneRecovery) {
      const standaloneOwner = recoveryGate.registerOwner('conductable-session-standalone', [
        'migration-backup',
        'identity-grants',
        'provider-register-fence',
        'native-snapshot-reconcile',
      ])
      for (const stage of standaloneOwner.stages) {
        standaloneOwner.start(stage)
        standaloneOwner.complete(stage, 'ready')
      }
    } else if (ownsGate) {
      // ADR-0012 §§1–2: session owns its own Stage 1 SQLite migration/backup and coordinates
      // Stages 3–4 (provider registration/fencing and native snapshot reconciliation) once
      // Stage 2 (`identity-grants`) completes. Stage 2 stays pending until `@conductable/organization`
      // (or another Stage 2 owner) registers and completes it.
      const sessionMigrationOwner = recoveryGate.registerOwner('conductable-session', ['migration-backup'])
      const providerStageOwner = recoveryGate.registerOwner('conductable-session-providers', [
        'provider-register-fence',
        'native-snapshot-reconcile',
      ])
      if (config?.expectedStage1Owners && config.expectedStage1Owners.length > 0) {
        recoveryGate.declareOwners('migration-backup', config.expectedStage1Owners)
      }
      sessionMigrationOwner.start('migration-backup')

      queueMicrotask(() => {
        if (disposed) return
        try {
          const discoveredPeers = discoverMountedStage1Owners(ctx)
          if (discoveredPeers.length > 0) {
            recoveryGate.declareOwners('migration-backup', discoveredPeers)
          }
          sessionMigrationOwner.complete('migration-backup', 'ready')
        } catch {
          return
        }
        const stage1AfterSession = recoveryGate.observer
          .snapshot()
          .stages.find(s => s.stage === 'migration-backup')?.status
        if (stage1AfterSession === 'running') {
          const timeoutMs = config?.stage1RegistrationTimeoutMs ?? 10_000
          stage1Timeout = setTimeout(() => {
            if (disposed) return
            recoveryGate.failStageIfIncomplete('migration-backup', {
              reason: 'stage1-owner-timeout',
            })
          }, timeoutMs)
          stage1Timeout.unref()
          void recoveryGate.observer
            .waitFor('migration-backup', { signal: abortController.signal })
            .then(() => {
              if (stage1Timeout) {
                clearTimeout(stage1Timeout)
                stage1Timeout = undefined
              }
            })
            .catch(() => {})
        }
        void (async () => {
          try {
            const stage2 = await recoveryGate.observer.waitFor('identity-grants', {
              signal: abortController.signal,
            })
            if (disposed || stage2.status !== 'ready') return
            providerStageOwner.start('provider-register-fence')
            providerStageOwner.complete('provider-register-fence', 'ready')
            // Await aggregate Stage 3 readiness across all registered provider owners
            // (ready or degraded) before entering Stage 4 (ADR-0012 §1 rows 3–4).
            const stage3 = await recoveryGate.observer.waitFor('provider-register-fence', {
              signal: abortController.signal,
            })
            if (disposed || (stage3.status !== 'ready' && stage3.status !== 'degraded')) return
            providerStageOwner.start('native-snapshot-reconcile')
            const reconcileSummary = await session.awaitProvidersReconciled(abortController.signal)
            if (disposed) return
            if (reconcileSummary.failedProviders.length > 0) {
              providerStageOwner.complete('native-snapshot-reconcile', 'degraded', {
                reconciledProviders: reconcileSummary.total - reconcileSummary.failedProviders.length,
                degradedProviders: reconcileSummary.failedProviders,
              })
            } else {
              providerStageOwner.complete('native-snapshot-reconcile', 'ready', {
                reconciledProviders: reconcileSummary.total,
              })
            }
          } catch (err) {
            if (!disposed && !abortController.signal.aborted) {
              logger?.warn(
                `conductable-session recovery startup aborted: ${err instanceof Error ? err.name : 'unknown'}`,
              )
            }
          }
        })()
      })
    }

    ctx.effect(() => () => {
      disposed = true
      if (stage1Timeout) {
        clearTimeout(stage1Timeout)
        stage1Timeout = undefined
      }
      abortController.abort()
      disposeView()
      if (ownsGate) recoveryGate.dispose()
      session.dispose()
      access.dispose()
    })
  } catch (err) {
    repository.close()
    throw err
  }
}

export {
  createAccessService,
  type AccessServiceHandle,
  type AccessServiceOptions,
} from './access/access-service.js'
export {
  FileOwnerSecretStore,
  InMemoryOwnerSecretStore,
  type OwnerSecretStore,
} from './access/owner-secret.js'
export {
  createRecoveryGate,
  type RecoveryGateRuntime,
  type RecoveryOwnerOutcome,
  type RecoveryStageReporterHandle,
} from './domain/recovery-gate.js'
export {
  SESSION_STARTUP_PHASES,
  SessionStartupGate,
  checkRecoverySideEffect,
  runSessionStartup,
  type RecoveryGuardContext,
  type RecoverySideEffectCheckInput,
  type SessionStartupHooks,
  type SessionStartupPhase,
  type SessionStartupReport,
} from './domain/startup.js'
export {
  InMemorySessionRepository,
  makeLedgerKey,
  type LedgerRecord,
  type SessionRepository,
} from './infra/repository.js'
export {
  createConsistentBackup,
  mapSqliteError,
  resolveSessionBackupDir,
  resolveSessionDbPath,
  restoreSessionBackup,
  runVersionedMigrations,
  verifySqliteIntegrity,
  type ProfilePathContext,
  type RestoreSessionBackupOptions,
  type SessionJournalMode,
  type SessionMigrationStep,
} from './infra/sqlite-helpers.js'
export {
  SESSION_MIGRATIONS,
  SESSION_SCHEMA_VERSION,
  SqliteSessionRepository,
  type SqliteSessionRepositoryOptions,
} from './infra/sqlite-repository.js'
export {
  createSessionRegistry,
  type SessionLogger,
  type SessionRegistryHandle,
  type SessionRegistryOptions,
} from './public/service.js'
