/**
 * Repository contract suite (run against both `InMemorySessionRepository` and `SqliteSessionRepository`),
 * ADR-0005 SQLite invariants (profile scoping, WAL, 0600, backup-before-migrate, verified restore,
 * safe error mapping), and simulated crash/restart tests at reservation, dispatch, and settlement.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
        new SqliteSessionRepository({ dbPath, backupDir })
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
})
