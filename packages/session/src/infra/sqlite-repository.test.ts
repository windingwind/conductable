/**
 * Repository contract suite (run against both `InMemorySessionRepository` and `SqliteSessionRepository`),
 * ADR-0005 SQLite invariants (profile scoping, WAL, 0600, backup-before-migrate, verified restore,
 * safe error mapping), and simulated crash/restart tests at reservation, dispatch, and settlement.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  commandPayloadDigest,
  isConductableErrorV1,
  toIsoTimestamp,
  type CommandReceiptV1,
  type Disposer,
  type IdentityNamespace,
} from '@conductable/api-v1/common'
import {
  SESSION_CAPABILITIES,
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type CreateSessionReceiptDataV1,
  type OwnedSessionV1,
  type RuntimeProviderV1,
  type SessionObservation,
} from '@conductable/api-v1/session'
import { createAccessService } from '../access/access-service.js'
import { CommandLedger, deriveCorrelationId } from '../domain/ledger.js'
import { apply as applySessionPlugin } from '../index.js'
import { createSessionRegistry } from '../public/service.js'
import { InMemorySessionRepository, type LedgerRecord, type SessionRepository } from './repository.js'
import {
  resolveSessionDbPath,
  restoreSessionBackup,
  verifySqliteIntegrity,
} from './sqlite-helpers.js'
import { SESSION_MIGRATIONS, SqliteSessionRepository } from './sqlite-repository.js'

const PID = asProviderInstanceId('fake:sqlite')
const NS_A = 'ns_p_agent_a' as IdentityNamespace
const NS_B = 'ns_p_agent_b' as IdentityNamespace
const NOW = toIsoTimestamp(1_700_000_000_000)

function makeObs(nativeId: string, ownership: SessionObservation['ownership'] = 'managed', nativeState: 'reserved' | 'created' = 'created'): SessionObservation {
  return {
    ref: makeSessionRef(PID, asNativeSessionId(nativeId)),
    ownership,
    nativeState,
    lifecycle: 'live',
    activity: 'idle',
    connectivity: 'connected',
    pendingRequests: [],
    observedAt: NOW,
    source: 'snapshot',
    confidence: 'authoritative',
    generation: 1,
  }
}

describe.each([
  { name: 'InMemorySessionRepository', create: () => new InMemorySessionRepository() as SessionRepository },
  { name: 'SqliteSessionRepository (:memory:)', create: () => new SqliteSessionRepository({ dbPath: ':memory:' }) as SessionRepository },
])('SessionRepository contract ($name)', ({ create }) => {
  it('persists sessions, namespace-isolated ledger records, and provider epochs', async () => {
    const repo = create()
    try {
      const s1 = makeObs('n-1', 'managed', 'reserved')
      const s2 = makeObs('n-2', 'adopted', 'created')
      repo.putSession(s1)
      repo.putSession(s2)
      expect(repo.getSession(s1.ref.id)).toEqual(s1)
      expect(repo.listSessions()).toHaveLength(2)
      repo.deleteSession(s2.ref.id)
      expect(repo.getSession(s2.ref.id)).toBeUndefined()

      const digest = await commandPayloadDigest('send', { requestId: 'req-1', content: 'hi' })
      const recA: LedgerRecord = {
        namespace: NS_A,
        correlationId: deriveCorrelationId(NS_A, asRequestId('req-1')),
        providerInstanceId: PID,
        dispatchEpoch: 1,
        record: {
          requestId: asRequestId('req-1'),
          operation: 'send',
          payloadDigest: digest,
          state: 'reserved',
          sessionId: s1.ref.id,
          createdAt: NOW,
          updatedAt: NOW,
        },
      }
      const recB: LedgerRecord = {
        ...recA,
        namespace: NS_B,
        correlationId: deriveCorrelationId(NS_B, asRequestId('req-1')),
      }
      repo.putLedger(recA)
      repo.putLedger(recB)
      expect(repo.getLedger(NS_A, asRequestId('req-1'))).toEqual(recA)
      expect(repo.getLedger(NS_B, asRequestId('req-1'))).toEqual(recB)
      expect(repo.listLedger()).toHaveLength(2)

      expect(repo.getProviderGeneration(PID)).toBe(0)
      repo.setProviderGeneration(PID, 4)
      expect(repo.getProviderGeneration(PID)).toBe(4)
    } finally {
      repo.close?.()
    }
  })
})

describe('SqliteSessionRepository (ADR-0005)', () => {
  it('enforces fail-closed profile-scoped path resolution', () => {
    const home = '/tmp/dsh-home-test'
    const okCtx = {
      get: (k: string) =>
        k === 'profileContext'
          ? { name: 'work-1', home }
          : k === 'dshPath'
            ? (...segs: string[]) => join(home, ...segs)
            : undefined,
    }
    expect(resolveSessionDbPath(okCtx)).toBe(join(home, 'data', 'profiles', 'work-1', 'conductable-session', 'session.sqlite'))

    // Missing profileContext -> UNAVAILABLE.
    try {
      resolveSessionDbPath({ get: () => undefined })
      expect.unreachable('should fail closed')
    } catch (err) {
      expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
    }

    // Traversal profile name -> INVALID.
    try {
      resolveSessionDbPath({
        get: k => (k === 'profileContext' ? { name: '../escape', home } : (...s: string[]) => join(home, ...s)),
      })
      expect.unreachable('should fail closed')
    } catch (err) {
      expect(isConductableErrorV1(err) && err.code === 'INVALID').toBe(true)
    }
  })

  it('creates 0600 WAL database, backs up before forward migration, supports verified restore, and maps SQLite errors safely', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-session-sqlite-'))
    try {
      const dbPath = join(dir, 'session.sqlite')
      const backupDir = join(dir, 'backups')

      // Initial open at v1 -> mode 0600, WAL, busy_timeout 5000.
      const repo1 = new SqliteSessionRepository({ dbPath, backupDir })
      const s1 = makeObs('mig-1', 'managed', 'created')
      repo1.putSession(s1)
      repo1.setProviderGeneration(PID, 2)
      repo1.checkpoint()
      repo1.close()

      expect(statSync(dbPath).mode & 0o777).toBe(0o600)
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const jm = inspectDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
        const uv = inspectDb.prepare('PRAGMA user_version').get() as { user_version: number }
        expect(jm.journal_mode.toLowerCase()).toBe('wal')
        expect(uv.user_version).toBe(1)
      } finally {
        inspectDb.close()
      }

      // Forward migration v1 -> v2 takes a verified pre-migration backup BEFORE applying v2.
      const v2Migrations = [
        ...SESSION_MIGRATIONS,
        {
          version: 2,
          up: (db: DatabaseSync) => {
            db.exec('CREATE TABLE IF NOT EXISTS session_v2_marker (id INTEGER PRIMARY KEY) STRICT')
            db.exec('INSERT INTO session_v2_marker (id) VALUES (1)')
          },
        },
      ]
      const repo2 = new SqliteSessionRepository({ dbPath, backupDir, migrations: v2Migrations })
      const preMigBackup = repo2.lastMigrationBackupPath
      expect(preMigBackup).toBeDefined()
      if (!preMigBackup) throw new TypeError('expected pre-migration backup')
      expect(statSync(preMigBackup).mode & 0o777).toBe(0o600)
      verifySqliteIntegrity(preMigBackup)
      // Mutate post-v2 state, then close.
      repo2.deleteSession(s1.ref.id)
      expect(repo2.getSession(s1.ref.id)).toBeUndefined()
      repo2.close()

      // Reopening with v1 migrations on a v2 DB fails with UNSUPPORTED (no raw SQLite text).
      try {
        const reopened = new SqliteSessionRepository({ dbPath, backupDir })
        reopened.close()
        expect.unreachable('should reject future schema version')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNSUPPORTED').toBe(true)
      }

      // Verified restore rolls back cleanly to pre-migration v1 backup (restoring s1).
      restoreSessionBackup(dbPath, preMigBackup)
      const restored = new SqliteSessionRepository({ dbPath, backupDir })
      expect(restored.getSession(s1.ref.id)).toEqual(s1)
      expect(restored.getProviderGeneration(PID)).toBe(2)

      // Closed-handle write maps SQLite error to safe ConductableErrorV1 without raw SQLite diagnostics.
      restored.close()
      try {
        restored.putSession(s1)
        expect.unreachable('should fail on closed handle')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
        expect(JSON.stringify(err)).not.toContain('SQLITE')
        expect(JSON.stringify(err)).not.toContain(dbPath)
      }

      // Corrupted backup file is rejected by restoreSessionBackup.
      const badBackup = join(dir, 'corrupt.sqlite')
      writeFileSync(badBackup, 'not a sqlite file')
      try {
        restoreSessionBackup(dbPath, badBackup)
        expect.unreachable('should reject corrupt backup')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recovers crashes at reservation, dispatch, and settlement and restores managed/adopted ownership on reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-session-crash-'))
    try {
      const dbPath = join(dir, 'session.sqlite')
      const digest = await commandPayloadDigest('send', { requestId: 'shared', content: 'hi' })

      // Phase 1: persist a reservation crash, a dispatched crash, a completed settlement, and managed + adopted sessions.
      const repo1 = new SqliteSessionRepository({ dbPath })
      const ledger1 = new CommandLedger(repo1, () => NOW)
      const managedObs = makeObs('nat-managed', 'managed', 'reserved')
      const adoptedObs = makeObs('nat-adopted', 'adopted', 'created')
      repo1.putSession(managedObs)
      repo1.putSession(adoptedObs)

      const cReserved = ledger1.reserve({
        namespace: NS_A,
        requestId: asRequestId('crash-reserved'),
        operation: 'send',
        providerInstanceId: PID,
        dispatchEpoch: 1,
        payloadDigest: digest,
        sessionId: managedObs.ref.id,
      })
      const cDispatched = ledger1.reserve({
        namespace: NS_A,
        requestId: asRequestId('crash-dispatched'),
        operation: 'send',
        providerInstanceId: PID,
        dispatchEpoch: 1,
        payloadDigest: digest,
        sessionId: managedObs.ref.id,
      })
      const cCompleted = ledger1.reserve({
        namespace: NS_A,
        requestId: asRequestId('crash-completed'),
        operation: 'send',
        providerInstanceId: PID,
        dispatchEpoch: 1,
        payloadDigest: digest,
        sessionId: managedObs.ref.id,
      })
      if (cReserved.kind !== 'reserved' || cDispatched.kind !== 'reserved' || cCompleted.kind !== 'reserved') {
        throw new TypeError('expected reserved')
      }
      cDispatched.handle.markDispatched()
      cCompleted.handle.markDispatched()
      cCompleted.handle.finishAccepted({ sessionId: managedObs.ref.id })
      ledger1.settle(cCompleted.handle.correlationId, PID, 1, managedObs.ref.id, 'completed')

      // Simulate abrupt process exit by closing the DB file while cReserved and cDispatched remain unresolved.
      repo1.close()

      // Phase 2: reopen the SAME SQLite file in a fresh runtime.
      const repo2 = new SqliteSessionRepository({ dbPath })
      const access = createAccessService()
      const registry = createSessionRegistry({ repository: repo2, clock: () => NOW })
      const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
      try {
        // Verify ledger crash recovery states directly via fresh CommandLedger on same DB.
        const checkLedger = new CommandLedger(repo2, () => NOW)
        expect(checkLedger.getRecord(NS_A, asRequestId('crash-reserved'))?.state).toBe('in-doubt')
        expect(checkLedger.getRecord(NS_A, asRequestId('crash-dispatched'))?.state).toBe('in-doubt')
        expect(checkLedger.getRecord(NS_A, asRequestId('crash-completed'))?.state).toBe('completed')

        // Re-registering provider invokes restoreOwnership BEFORE discover with both managed(reserved) & adopted(created).
        const order: string[] = []
        let restoredOwned: readonly OwnedSessionV1[] = []
        const prov: RuntimeProviderV1 = {
          describe: () => ({
            id: PID,
            harness: 'fake',
            displayName: 'Crash Reopen Stub',
            version: '1.0.0',
            runtimeVersion: '1.0.0',
            supportedCapabilities: [...SESSION_CAPABILITIES],
          }),
          restoreOwnership: async owned => {
            order.push('restoreOwnership')
            restoredOwned = owned
          },
          discover: async () => {
            order.push('discover')
            return { items: [managedObs, adoptedObs] }
          },
          snapshot: async ref => (ref.id === managedObs.ref.id ? managedObs : adoptedObs),
          capabilities: async () => ({ providerInstanceId: PID, capabilities: {}, observedAt: NOW }),
          create: async (): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> => ({
            status: 'accepted',
            requestId: asRequestId('c'),
            data: { sessionRef: managedObs.ref, nativeState: 'reserved' },
          }),
          execute: async () => ({ status: 'accepted', requestId: asRequestId('e') }),
          subscribe: (): Disposer => () => undefined,
        }
        const dProv = registry.register('provider', {
          id: PID,
          apiRange: '^1.0.0',
          capabilities: [...SESSION_CAPABILITIES],
          implementation: prov,
        })
        await registry.reconcileProvider(PID)
        expect(order.slice(0, 2)).toEqual(['restoreOwnership', 'discover'])
        expect(restoredOwned).toHaveLength(2)
        expect(restoredOwned).toEqual(
          expect.arrayContaining([
            { nativeId: adoptedObs.ref.nativeId, ownership: 'adopted', nativeState: 'created' },
            { nativeId: managedObs.ref.nativeId, ownership: 'managed', nativeState: 'reserved' },
          ]),
        )
        dProv()
      } finally {
        dView()
        registry.dispose()
        access.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prevents two-handle reservation overwrite (Major 1), preserves WAL on failed restore (Major 2), and rejects zero-byte/unrelated backups (Major 3)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-session-m123-'))
    try {
      // Major 1: Two repositories on one SQLite file; A's internal getLedger observes a miss, then B completes
      // BEFORE A calls reserveLedger() -> exercises the actual SQLite INSERT OR IGNORE conflict branch.
      const dbPath = join(dir, 'two-handle.sqlite')
      const repoA = new SqliteSessionRepository({ dbPath })
      const repoB = new SqliteSessionRepository({ dbPath })
      const ledgerB = new CommandLedger(repoB, () => NOW)
      const digest = await commandPayloadDigest('send', { requestId: 'race-1', content: 'hi' })
      const diffDigest = await commandPayloadDigest('send', { requestId: 'race-1', content: 'other' })
      const obs = makeObs('m1-s1')

      let interleavedOnce = false
      const origGetLedger = repoA.getLedger.bind(repoA)
      const interleavedRepoA: SessionRepository = {
        getSession: id => repoA.getSession(id),
        listSessions: () => repoA.listSessions(),
        putSession: o => repoA.putSession(o),
        deleteSession: id => repoA.deleteSession(id),
        listLedger: () => repoA.listLedger(),
        reserveLedger: rec => repoA.reserveLedger(rec),
        putLedger: rec => repoA.putLedger(rec),
        getProviderGeneration: id => repoA.getProviderGeneration(id),
        setProviderGeneration: (id, g) => repoA.setProviderGeneration(id, g),
        getLedger: (ns, reqId) => {
          const miss = origGetLedger(ns, reqId)
          if (!interleavedOnce && miss === undefined) {
            interleavedOnce = true
            const claimB = ledgerB.reserve({ namespace: NS_A, requestId: asRequestId('race-1'), operation: 'send', providerInstanceId: PID, dispatchEpoch: 1, payloadDigest: digest, sessionId: obs.ref.id })
            if (claimB.kind !== 'reserved') throw new TypeError('expected B reserved')
            expect(claimB.handle.markDispatched()).toBe(true)
            claimB.handle.finishAccepted({ sessionId: obs.ref.id })
            ledgerB.settle(claimB.handle.correlationId, PID, 1, obs.ref.id, 'completed')
          }
          return miss
        },
      }
      const ledgerA = new CommandLedger(interleavedRepoA, () => NOW)

      // A's getLedger returns the stale miss, so A enters repoA.reserveLedger() against B's completed row -> replayed!
      const claimA = ledgerA.reserve({ namespace: NS_A, requestId: asRequestId('race-1'), operation: 'send', providerInstanceId: PID, dispatchEpoch: 1, payloadDigest: digest, sessionId: obs.ref.id })
      expect(interleavedOnce).toBe(true)
      expect(claimA.kind).toBe('replayed')
      if (claimA.kind === 'replayed') expect(claimA.receipt.ok && claimA.receipt.value.state === 'completed').toBe(true)
      // A with mismatched digest -> conflict!
      const conflictA = ledgerA.reserve({ namespace: NS_A, requestId: asRequestId('race-1'), operation: 'send', providerInstanceId: PID, dispatchEpoch: 1, payloadDigest: diffDigest, sessionId: obs.ref.id })
      expect(conflictA.kind).toBe('conflict')
      expect(repoB.getLedger(NS_A, asRequestId('race-1'))?.record.state).toBe('completed')
      repoA.close()
      repoB.close()

      // Major 2: Failed rename during restore preserves committed WAL data on offline target.
      const walSrcPath = join(dir, 'wal-src.sqlite')
      const walSrc = new SqliteSessionRepository({ dbPath: walSrcPath })
      walSrc.setProviderGeneration(PID, 1)
      walSrc.checkpoint()
      const validBackup = walSrc.backupTo(join(dir, 'valid-backup.sqlite'))
      walSrc.setProviderGeneration(PID, 7)
      // Copy main + WAL without checkpointing walSrc to an offline target.
      const offlineTarget = join(dir, 'offline-target.sqlite')
      copyFileSync(walSrcPath, offlineTarget)
      if (existsSync(`${walSrcPath}-wal`)) copyFileSync(`${walSrcPath}-wal`, `${offlineTarget}-wal`)
      if (existsSync(`${walSrcPath}-shm`)) copyFileSync(`${walSrcPath}-shm`, `${offlineTarget}-shm`)
      walSrc.close()

      try {
        restoreSessionBackup(offlineTarget, validBackup, {
          rename: () => { throw new Error('injected rename failure') },
        })
        expect.unreachable('should fail on injected rename')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }
      const afterFailedRestore = new SqliteSessionRepository({ dbPath: offlineTarget })
      expect(afterFailedRestore.getProviderGeneration(PID)).toBe(7)
      afterFailedRestore.close()

      // Major 3: Zero-byte backup and unrelated SQLite DB both fail restore and leave generation 7 intact.
      const zeroFile = join(dir, 'zero.sqlite')
      writeFileSync(zeroFile, '')
      try {
        restoreSessionBackup(offlineTarget, zeroFile)
        expect.unreachable('should reject zero-byte backup')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }
      const unrelatedFile = join(dir, 'unrelated.sqlite')
      const unrelDb = new DatabaseSync(unrelatedFile)
      unrelDb.exec('CREATE TABLE foo (id INTEGER PRIMARY KEY) STRICT; PRAGMA user_version = 1')
      unrelDb.close()
      try {
        restoreSessionBackup(offlineTarget, unrelatedFile)
        expect.unreachable('should reject unrelated sqlite backup')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }
      const stillIntact = new SqliteSessionRepository({ dbPath: offlineTarget })
      expect(stillIntact.getProviderGeneration(PID)).toBe(7)
      // Incompatible column schema backup (e.g. renamed record_json) is rejected and original ledger stays readable.
      const renamedColBackup = stillIntact.backupTo(join(dir, 'renamed-col.sqlite'))
      stillIntact.putLedger({
        namespace: NS_A,
        correlationId: deriveCorrelationId(NS_A, asRequestId('keep-1')),
        providerInstanceId: PID,
        dispatchEpoch: 1,
        record: {
          requestId: asRequestId('keep-1'),
          operation: 'send',
          payloadDigest: digest,
          state: 'completed',
          sessionId: obs.ref.id,
          createdAt: NOW,
          updatedAt: NOW,
        },
      })
      stillIntact.close()

      const tamperDb = new DatabaseSync(renamedColBackup)
      tamperDb.exec('ALTER TABLE command_ledger RENAME COLUMN record_json TO old_record')
      tamperDb.close()
      try {
        restoreSessionBackup(offlineTarget, renamedColBackup)
        expect.unreachable('should reject backup with missing/renamed column')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }
      const afterSchemaReject = new SqliteSessionRepository({ dbPath: offlineTarget })
      expect(afterSchemaReject.listLedger()).toHaveLength(1)
      expect(afterSchemaReject.getProviderGeneration(PID)).toBe(7)
      // Backup with a read-only VIEW replacing a required table is also rejected and leaves target generation 7 unchanged.
      const viewBackup = afterSchemaReject.backupTo(join(dir, 'view-replace.sqlite'))
      afterSchemaReject.close()

      const viewDb = new DatabaseSync(viewBackup)
      viewDb.exec("DROP TABLE provider_generations; CREATE VIEW provider_generations AS SELECT 'p' AS provider_instance_id, 1 AS generation")
      viewDb.close()
      try {
        restoreSessionBackup(offlineTarget, viewBackup)
        expect.unreachable('should reject backup with a view replacing a required table')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }
      const afterViewReject = new SqliteSessionRepository({ dbPath: offlineTarget })
      expect(afterViewReject.getProviderGeneration(PID)).toBe(7)
      afterViewReject.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed in apply() without host profile (Major 4), maps directory open errors (Major 5), rolls back multi-step migrations atomically (Major 6), and ignores late provider dispose after session unload (L8)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-session-m456-'))
    try {
      // Major 4: apply(ctx) with neither profileContext nor dshPath and no config fails closed with UNAVAILABLE.
      const bareCtx = new Context()
      try {
        applySessionPlugin(bareCtx)
        expect.unreachable('apply() must fail closed without host profile or explicit dbPath')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }

      // Major 5: Passing an existing directory as dbPath maps DatabaseSync open error cleanly (no raw ERR_SQLITE_ERROR).
      try {
        const openedDir = new SqliteSessionRepository({ dbPath: dir })
        openedDir.close()
        expect.unreachable('opening a directory must fail')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
        expect(JSON.stringify(err)).not.toContain('ERR_SQLITE_ERROR')
        expect(JSON.stringify(err)).not.toContain('unable to open database file')
      }
      try {
        verifySqliteIntegrity(dir)
        expect.unreachable('verifying a directory must fail')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
        expect(JSON.stringify(err)).not.toContain('ERR_SQLITE_ERROR')
      }

      // Major 6: Direct file-backed v1 -> v2 without backupDir still creates backup; failed v1 -> v2 -> v3 rolls back atomically.
      const migDbPath = join(dir, 'mig-atomic.sqlite')
      const initRepo = new SqliteSessionRepository({ dbPath: migDbPath })
      initRepo.setProviderGeneration(PID, 9)
      initRepo.close()

      const failingMultiStep = [
        ...SESSION_MIGRATIONS,
        { version: 2, up: (db: DatabaseSync) => { db.exec('DELETE FROM provider_generations') } },
        { version: 3, up: () => { throw new Error('v3 boom') } },
      ]
      try {
        const failedMigRepo = new SqliteSessionRepository({ dbPath: migDbPath, migrations: failingMultiStep })
        failedMigRepo.close()
        expect.unreachable('v3 migration must fail')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
      }
      // Original v1 repo still opens cleanly and generation 9 is intact!
      const afterFailedMig = new SqliteSessionRepository({ dbPath: migDbPath })
      expect(afterFailedMig.getProviderGeneration(PID)).toBe(9)
      afterFailedMig.close()

      // Direct file-backed v1 -> v2 without backupDir derives sibling backups/ and populates lastMigrationBackupPath.
      const okV2 = [
        ...SESSION_MIGRATIONS,
        { version: 2, up: (db: DatabaseSync) => { db.exec('CREATE TABLE IF NOT EXISTS v2_ok (id INTEGER PRIMARY KEY) STRICT') } },
      ]
      const upgraded = new SqliteSessionRepository({ dbPath: migDbPath, migrations: okV2 })
      expect(upgraded.lastMigrationBackupPath).toBeDefined()
      upgraded.close()

      // L8 unload-order regression: session.dispose() closes SQLite first, then provider's late disposeProv() must NOT throw.
      const unloadDbPath = join(dir, 'unload-order.sqlite')
      const unloadRepo = new SqliteSessionRepository({ dbPath: unloadDbPath })
      const registry = createSessionRegistry({ repository: unloadRepo })
      const obs = makeObs('unload-1')
      const prov: RuntimeProviderV1 = {
        describe: () => ({ id: PID, harness: 'fake', displayName: 'Unload', version: '1.0.0', runtimeVersion: '1.0.0', supportedCapabilities: [...SESSION_CAPABILITIES] }),
        discover: async () => ({ items: [] }),
        snapshot: async () => obs,
        capabilities: async () => ({ providerInstanceId: PID, capabilities: {}, observedAt: NOW }),
        create: async () => ({ status: 'accepted', requestId: asRequestId('c'), data: { sessionRef: obs.ref, nativeState: 'created' } }),
        execute: async () => ({ status: 'accepted', requestId: asRequestId('e') }),
        subscribe: (): Disposer => () => undefined,
      }
      const dProv = registry.register('provider', { id: PID, apiRange: '^1.0.0', capabilities: [...SESSION_CAPABILITIES], implementation: prov })
      registry.dispose() // disposes active providers AND closes unloadRepo
      expect(() => dProv()).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
