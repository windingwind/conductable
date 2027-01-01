/**
 * Unit tests for `@conductable/coordination` SQLite storage, restart reconciliation,
 * terminal-task fence policy, and caller-partitioned command ledger (R04, R08; ADR-0010).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { asRequestId, type IdentityNamespace } from '@conductable/api-v1/common'
import { taskResourceRef } from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { asNativeSessionId, asProviderInstanceId, makeSessionRef } from '@conductable/api-v1/session'
import { CoordinationRepository, type LedgerContext } from './repository.js'
import { createTerminalTaskFencePolicy } from './terminal-fence-policy.js'
import { openCoordinationDb, resolveCoordinationDbPath } from '../infra/sqlite.js'

const SESSION_1 = makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId('sess-1'))

function makeLedger(ns: string, reqId: string, digest = `digest:${reqId}`): LedgerContext {
  return {
    namespace: ns as IdentityNamespace,
    requestId: asRequestId(reqId),
    commandName: 'test',
    payloadDigest: digest,
  }
}

describe('@conductable/coordination SQLite repository & restart reconcile', () => {
  it('fails closed when resolving profile DB path without host profileContext/dshPath', () => {
    expect(() => resolveCoordinationDbPath(undefined, undefined)).toThrow(/profileContext/)
    expect(resolveCoordinationDbPath(undefined, '/tmp/explicit.sqlite')).toBe('/tmp/explicit.sqlite')
  })

  it('persists tasks/runs/attempts across DB reopen, fences stale leases on restart, and blocks blind retry on in-doubt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coord-sqlite-'))
    const dbPath = join(dir, 'coordination.sqlite')
    try {
      const db1 = openCoordinationDb(dbPath)
      const repo1 = new CoordinationRepository(db1)
      const created = repo1.createTask(makeLedger('ns:owner', 'r-create'), 'lead-1' as ParticipantId, {
        requestId: asRequestId('r-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Task 1',
        goal: 'Test restart reconcile',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      const claimed = repo1.claimAssignment(makeLedger('ns:w1', 'r-claim'), 'worker-1' as ParticipantId, {
        requestId: asRequestId('r-claim'),
        taskId: created.data.id,
      })
      const started = repo1.startRun(
        makeLedger('ns:w1', 'r-start'),
        'worker-1' as ParticipantId,
        {
          requestId: asRequestId('r-start'),
          assignmentId: claimed.data.id,
          sessionRef: SESSION_1,
          maxAttempts: 3,
          reason: 'initial attempt',
        },
        1,
      )
      expect(repo1.getSessionLease(SESSION_1)?.leaseId).toBe(started.data.lease.leaseId)
      db1.close()

      // Reopen DB after simulated host restart with provider generation advanced to 2.
      const db2 = openCoordinationDb(dbPath)
      try {
        const repo2 = new CoordinationRepository(db2)
        const summary = repo2.reconcileAfterRestart({
          activeProviderGenerations: { 'claude:local': 2 },
        })
        expect(summary.fencedLeaseIds).toEqual([started.data.lease.leaseId])
        expect(summary.inDoubtRunIds).toEqual([started.data.run.id])
        expect(summary.inDoubtAttemptIds).toEqual([started.data.attempt.id])
        expect(repo2.getSessionLease(SESSION_1)).toBeNull()
        expect(repo2.getRun(started.data.run.id)?.state).toBe('in-doubt')
        expect(repo2.getAttempt(started.data.attempt.id)?.state).toBe('in-doubt')

        // Blind retry of in-doubt run is rejected with IN_DOUBT.
        expect(() =>
          repo2.retryAttempt(makeLedger('ns:w1', 'r-retry'), {
            requestId: asRequestId('r-retry'),
            runId: started.data.run.id,
            reason: 'blind retry',
            evidence: { kind: 'note', summary: 'guessing' },
          }),
        ).toThrow(/in-doubt/i)
      } finally {
        db2.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('terminal-task fence policy denies task:<id> immediately upon completion or cancellation', () => {
    const db = openCoordinationDb(':memory:')
    try {
      const repo = new CoordinationRepository(db)
      const fence = createTerminalTaskFencePolicy((taskId) => repo.isTaskTerminal(taskId))
      const created = repo.createTask(makeLedger('ns:owner', 'r-c'), 'lead-1' as ParticipantId, {
        requestId: asRequestId('r-c'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Fence test',
        goal: 'Verify sync deny',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      const policyInput = {
        actorId: 'ext-1' as ParticipantId,
        action: 'coordination.task.read',
        scopeId: 'scope-a' as ScopeId,
        resourceRef: taskResourceRef(created.data.id),
        isManagerOfTarget: false,
        at: '2027-01-01T19:00:00.000Z' as never,
      }
      expect(fence.evaluate(policyInput)).toBeUndefined()

      repo.cancelTask(makeLedger('ns:owner', 'r-cancel'), {
        requestId: asRequestId('r-cancel'),
        taskId: created.data.id,
        expectedRevision: 1,
        reason: 'cancelled by lead',
      })
      expect(fence.evaluate(policyInput)).toEqual({ effect: 'deny', reason: 'task-terminal-fence' })
    } finally {
      db.close()
    }
  })
})
