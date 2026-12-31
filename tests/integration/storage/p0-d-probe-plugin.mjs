/**
 * Real-host P0-D storage probe plugin loaded inside the pinned official DSH CLI.
 *
 * Records factual runtime observations of `ctx.storage` / `ctx.storageDomain` and
 * verifies profile-scoped `node:sqlite` atomicity, rollback, UNIQUE error code,
 * CAS conflict, consistent backup/restore, failure cleanup, and restart durability.
 */
import { appendFileSync, copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { InjectedFaultError, StorageScopeError, resolveProfileStoragePaths } from './p0-d-profile-paths.mjs'

/** Cordis plugin name for the P0-D probe. */
export const name = 'conductable-p0-d-storage-probe'

/** DSH services inspected by the probe. */
export const inject = ['storage', 'storageDomain', 'profileContext']

const PACKAGE_SEGMENT = 'conductable-p0-d'
const DB_FILENAME = 'probe.sqlite'
const SQLITE_CONSTRAINT_UNIQUE = 2067

function emit(traceFile, record) {
  appendFileSync(traceFile, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
}

function getBackendOrNull(backendRegistry, backendName) {
  try {
    return backendRegistry?.get?.(backendName) ?? null
  } catch {
    // Missing backend throws StorageError('backend-not-found'); treat as absent.
    return null
  }
}

function probeNativeStorage(ctx, paths, traceFile) {
  const storage = ctx.get('storage')
  const storageDomain = ctx.get('storageDomain')
  const jsonBackend = getBackendOrNull(storage?.backend, 'json')
  const sqliteBackend = getBackendOrNull(storage?.backend, 'sqlite')
  const jsonBackendFacets = jsonBackend
    ? Object.keys(jsonBackend)
        .filter((k) => {
          const val = jsonBackend[k]
          return typeof val === 'object' && val !== null && typeof val.open === 'function'
        })
        .toSorted()
    : []
  const domainFacilityMethods = storageDomain
    ? Object.getOwnPropertyNames(Object.getPrototypeOf(storageDomain))
        .filter(m => m !== 'constructor')
        .toSorted()
    : []
  const unknownSurfaceDetected =
    jsonBackendFacets.some(f => f !== 'kv')
    || domainFacilityMethods.some(m => !['closeAll', 'get', 'open'].includes(m))

  emit(traceFile, {
    phase: 'write',
    probe: 'dsh-native-storage-surface',
    hostRuntimeVersion: paths.runtimeVersion,
    nodeVersion: process.version,
    profileName: paths.profileName,
    pathResolver: paths.pathResolver,
    resolvedInsideProfileDataDir: paths.resolvedInsideProfileDataDir,
    dbPathSymbolic: `$DSH_HOME/data/profiles/${paths.profileName}/${PACKAGE_SEGMENT}/${DB_FILENAME}`,
    hasStorageService: Boolean(storage),
    hasStorageDomainService: Boolean(storageDomain),
    hasJsonBackend: Boolean(jsonBackend),
    hasSqliteBackend: Boolean(sqliteBackend),
    jsonBackendFacets,
    domainFacilityMethods,
    unknownSurfaceDetected,
  })
}

function probeFailClosedScope(traceFile) {
  const cases = [
    { get: () => undefined },
    { get: k => (k === 'profileContext' ? { name: '../escape', home: '/tmp' } : () => '/tmp/x') },
  ]
  const rejectedCodes = cases.map((fakeCtx) => {
    try {
      resolveProfileStoragePaths(fakeCtx, PACKAGE_SEGMENT, DB_FILENAME)
      return 'UNEXPECTED_SUCCESS'
    } catch (err) {
      return err instanceof StorageScopeError ? err.code : 'UNEXPECTED_ERROR'
    }
  })
  emit(traceFile, {
    phase: 'write',
    probe: 'fail-closed-profile-scope',
    status: rejectedCodes.every(c => c === 'INVALID_PROFILE_SCOPE') ? 'PASS' : 'FAIL',
    rejectedCodes,
  })
}

function openProbeDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`
      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        rev INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        entity_id TEXT NOT NULL,
        caller TEXT NOT NULL,
        operation TEXT NOT NULL,
        request_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE(caller, operation, request_id)
      ) STRICT;
    `)
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function probeAtomicCommit(db, traceFile) {
  db.exec('BEGIN IMMEDIATE')
  db.prepare('INSERT INTO entities (id, name, rev) VALUES (?, ?, ?)').run('e1', 'Lead', 1)
  db.prepare(
    'INSERT INTO outbox (id, entity_id, caller, operation, request_id, payload) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('o1', 'e1', 'p1', 'commit', 'req-1', JSON.stringify({ event: 'entity.created', id: 'e1' }))
  db.exec('COMMIT')

  const entity = db.prepare('SELECT id, name, rev FROM entities WHERE id = ?').get('e1')
  const outbox = db.prepare('SELECT id, entity_id, request_id FROM outbox WHERE id = ?').get('o1')
  emit(traceFile, {
    phase: 'write',
    probe: 'atomic-business-plus-outbox',
    status: entity?.id === 'e1' && outbox?.id === 'o1' ? 'PASS' : 'FAIL',
    entity,
    outbox,
  })
}

function probeInjectedRollback(db, traceFile) {
  let caughtCode = null
  let caughtStage = null
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('INSERT INTO entities (id, name, rev) VALUES (?, ?, ?)').run('e2', 'WillRollback', 1)
    db.prepare(
      'INSERT INTO outbox (id, entity_id, caller, operation, request_id, payload) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('o2', 'e2', 'p1', 'commit', 'req-2', JSON.stringify({ event: 'entity.created', id: 'e2' }))
    throw new InjectedFaultError('before-commit')
  } catch (err) {
    if (err instanceof InjectedFaultError) {
      caughtCode = err.code
      caughtStage = err.stage
    }
    if (db.isTransaction) db.exec('ROLLBACK')
  }

  const entityPresent = db.prepare('SELECT id FROM entities WHERE id = ?').get('e2') !== undefined
  const outboxPresent = db.prepare('SELECT id FROM outbox WHERE id = ?').get('o2') !== undefined
  emit(traceFile, {
    phase: 'write',
    probe: 'injected-exception-rollback',
    status: caughtCode === 'INJECTED_FAULT' && !entityPresent && !outboxPresent ? 'PASS' : 'FAIL',
    faultCode: caughtCode,
    faultStage: caughtStage,
    entityPresent,
    outboxPresent,
  })
}

function probeUniqueConstraint(db, traceFile) {
  let errorCode = null
  let sqliteErrcode = null
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('INSERT INTO entities (id, name, rev) VALUES (?, ?, ?)').run('e-dup', 'DupAttempt', 1)
    db.prepare(
      'INSERT INTO outbox (id, entity_id, caller, operation, request_id, payload) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('o-dup', 'e-dup', 'p1', 'commit', 'req-1', '{}')
    db.exec('COMMIT')
  } catch (err) {
    errorCode = typeof err?.code === 'string' ? err.code : 'UNKNOWN'
    sqliteErrcode = typeof err?.errcode === 'number' ? err.errcode : null
    if (db.isTransaction) db.exec('ROLLBACK')
  }

  const entityRolledBack = db.prepare('SELECT id FROM entities WHERE id = ?').get('e-dup') === undefined
  emit(traceFile, {
    phase: 'write',
    probe: 'unique-constraint-and-rollback',
    status: errorCode === 'ERR_SQLITE_ERROR' && sqliteErrcode === SQLITE_CONSTRAINT_UNIQUE && entityRolledBack ? 'PASS' : 'FAIL',
    errorCode,
    sqliteErrcode,
    entityRolledBack,
  })
}

function probeCasConflict(db, dbPath, traceFile) {
  const db2 = new DatabaseSync(dbPath)
  try {
    db2.exec('PRAGMA busy_timeout = 5000')
    // Both handles observe initial rev=1; handle 1 wins, handle 2 loses with 0 changes.
    db.exec('BEGIN IMMEDIATE')
    const winnerChanges = Number(
      db.prepare('UPDATE entities SET name = ?, rev = rev + 1 WHERE id = ? AND rev = ?').run('Lead-v2', 'e1', 1).changes,
    )
    db.exec('COMMIT')

    db2.exec('BEGIN IMMEDIATE')
    const loserChanges = Number(
      db2.prepare('UPDATE entities SET name = ?, rev = rev + 1 WHERE id = ? AND rev = ?').run('LostUpdate', 'e1', 1).changes,
    )
    db2.exec('ROLLBACK')

    const current = db2.prepare('SELECT name, rev FROM entities WHERE id = ?').get('e1')
    const preservedWinner = current?.rev === 2 && current?.name === 'Lead-v2'
    emit(traceFile, {
      phase: 'write',
      probe: 'cas-conflict',
      status: winnerChanges === 1 && loserChanges === 0 && preservedWinner ? 'PASS' : 'FAIL',
      winnerChanges,
      loserChanges,
      preservedWinner,
    })
  } finally {
    db2.close()
  }
}

function probeConsistentBackupAndRestore(dbPath, backupDir, traceFile) {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const backupFile = join(backupDir, 'probe.sqlite.bak')
  rmSync(backupFile, { force: true })

  let checkpointBusy = -1
  let insertedBeforeRestore = false
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('VACUUM INTO ?').run(backupFile)
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    checkpointBusy = Number(checkpoint?.busy ?? -1)
    db.prepare('INSERT INTO entities (id, name, rev) VALUES (?, ?, ?)').run('e3', 'PostBackup', 1)
    insertedBeforeRestore = db.prepare('SELECT id FROM entities WHERE id = ?').get('e3')?.id === 'e3'
  } finally {
    db.close()
  }

  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })
  copyFileSync(backupFile, dbPath)

  const reopened = new DatabaseSync(dbPath)
  try {
    const restoredEntity = reopened.prepare('SELECT id, name, rev FROM entities WHERE id = ?').get('e1')
    const postBackupRowRemoved = reopened.prepare('SELECT id FROM entities WHERE id = ?').get('e3') === undefined
    emit(traceFile, {
      phase: 'write',
      probe: 'consistent-backup-and-restore',
      status: checkpointBusy === 0 && insertedBeforeRestore && restoredEntity?.rev === 2 && postBackupRowRemoved ? 'PASS' : 'FAIL',
      checkpointBusy,
      restoredRev: restoredEntity?.rev ?? null,
      postBackupRowRemoved,
    })
  } finally {
    reopened.close()
  }
}

function probeFailureCleanup(dbPath, traceFile) {
  let caughtFaultCode = null
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('BEGIN IMMEDIATE')
    throw new InjectedFaultError('cleanup-check')
  } catch (err) {
    if (err instanceof InjectedFaultError) caughtFaultCode = err.code
    if (db.isTransaction) db.exec('ROLLBACK')
  } finally {
    db.close()
  }

  const reopened = new DatabaseSync(dbPath)
  try {
    const e1 = reopened.prepare('SELECT id, rev FROM entities WHERE id = ?').get('e1')
    emit(traceFile, {
      phase: 'write',
      probe: 'failure-cleanup-and-reopen',
      status: caughtFaultCode === 'INJECTED_FAULT' && e1?.rev === 2 ? 'PASS' : 'FAIL',
      faultCode: caughtFaultCode,
      reopenedRev: e1?.rev ?? null,
    })
  } finally {
    reopened.close()
  }
}

function runWritePhase(ctx, paths, traceFile) {
  probeNativeStorage(ctx, paths, traceFile)
  probeFailClosedScope(traceFile)
  const db = openProbeDb(paths.dbPath)
  try {
    probeAtomicCommit(db, traceFile)
    probeInjectedRollback(db, traceFile)
    probeUniqueConstraint(db, traceFile)
    probeCasConflict(db, paths.dbPath, traceFile)
  } finally {
    db.close()
  }
  probeConsistentBackupAndRestore(paths.dbPath, paths.backupDir, traceFile)
  probeFailureCleanup(paths.dbPath, traceFile)
}

function runVerifyPhase(paths, traceFile) {
  const db = new DatabaseSync(paths.dbPath)
  try {
    const entity = db.prepare('SELECT id, name, rev FROM entities WHERE id = ?').get('e1')
    const outbox = db.prepare('SELECT id FROM outbox WHERE id = ?').get('o1')
    const rolledBackAbsent =
      db.prepare('SELECT id FROM entities WHERE id = ?').get('e2') === undefined
      && db.prepare('SELECT id FROM outbox WHERE id = ?').get('o2') === undefined
    const restoredAbsent = db.prepare('SELECT id FROM entities WHERE id = ?').get('e3') === undefined
    emit(traceFile, {
      phase: 'verify',
      probe: 'restart-durability',
      profileName: paths.profileName,
      status: entity?.rev === 2 && entity?.name === 'Lead-v2' && outbox?.id === 'o1' && rolledBackAbsent && restoredAbsent ? 'PASS' : 'FAIL',
      entityRev: entity?.rev ?? null,
      rolledBackAbsent,
      restoredAbsent,
    })
  } finally {
    db.close()
  }
}

function runProfileMarkerPhase(paths, traceFile, phase) {
  const db = openProbeDb(paths.dbPath)
  try {
    const ownId = `marker-${paths.profileName}`
    if (phase === 'write-marker') {
      db.prepare('INSERT OR REPLACE INTO entities (id, name, rev) VALUES (?, ?, ?)').run(ownId, paths.profileName, 1)
    }
    const ownPresent = db.prepare('SELECT id FROM entities WHERE id = ?').get(ownId) !== undefined
    const foreignId = process.env.P0_D_FOREIGN_MARKER ?? ''
    const foreignAbsent = foreignId.length === 0 || db.prepare('SELECT id FROM entities WHERE id = ?').get(foreignId) === undefined
    emit(traceFile, {
      phase,
      probe: `profile-isolation-${paths.profileName}`,
      profileName: paths.profileName,
      status: ownPresent && foreignAbsent ? 'PASS' : 'FAIL',
      ownPresent,
      foreignAbsent,
    })
  } finally {
    db.close()
  }
}

/** Cordis plugin entry: executes the requested P0-D probe phase and exits cleanly. */
export function apply(ctx) {
  const traceFile = process.env.P0_D_TRACE_FILE
  const phase = process.env.P0_D_PHASE ?? 'write'
  if (!traceFile) process.exit(2)

  try {
    const paths = resolveProfileStoragePaths(ctx, PACKAGE_SEGMENT, DB_FILENAME)
    if (phase === 'write') runWritePhase(ctx, paths, traceFile)
    else if (phase === 'verify') runVerifyPhase(paths, traceFile)
    else if (phase === 'write-marker' || phase === 'verify-isolation') runProfileMarkerPhase(paths, traceFile, phase)
    else throw new Error(`unknown P0_D_PHASE: ${phase}`)
    process.exit(0)
  } catch (err) {
    emit(traceFile, {
      phase,
      probe: 'unexpected-error',
      status: 'FAIL',
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorCode: typeof err?.code === 'string' ? err.code : 'UNKNOWN',
    })
    process.exit(1)
  }
}
