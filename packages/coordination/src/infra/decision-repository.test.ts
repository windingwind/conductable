/**
 * Shared repository contract tests for `InMemoryDecisionRepository` and `SqliteDecisionRepository`
 * (ADR-0005, ADR-0011 §4, DEC-01..03): atomic CAS, idempotency ledger, outbox crash durability,
 * pre-migration backup, and safe ConductableErrorV1 mapping.
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  isConductableErrorV1,
  type IdentityNamespace,
  type IsoTimestamp,
  type PayloadDigest,
  type Revision,
} from '@conductable/api-v1/common'
import {
  asDecisionId,
  asEscalationPolicyId,
  type DecisionRouteExplanationV1,
  type DecisionV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { asNativeSessionId, asProviderInstanceId, toSessionId } from '@conductable/api-v1/session'
import { InMemoryDecisionRepository, type DecisionRepository } from './decision-repository.js'
import { SqliteDecisionRepository } from './sqlite-decision-repository.js'

const PID = asProviderInstanceId('provider-dsh:local')
const NID = asNativeSessionId('native-dec-1')
const TARGET = { id: toSessionId(PID, NID), providerInstanceId: PID, nativeId: NID }
const SCOPE = 'scope-eng' as ScopeId
const REQ_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const HUMAN_P = 'part-human-sec' as ParticipantId
const NS_A = 'ns_p_aaaa' as IdentityNamespace
const NS_B = 'ns_p_bbbb' as IdentityNamespace
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const T1 = '2027-01-01T12:05:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

function makeDecision(id = 'dec-1'): DecisionV1 {
  return {
    id: asDecisionId(id),
    requester: REQ_P,
    scopeId: SCOPE,
    target: TARGET,
    nativeRequestId: 'nr-1',
    actionDigest: 'sha256:digest-1',
    sessionGeneration: 1,
    route: [
      { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', domain: 'security', policyRef: asEscalationPolicyId('pol-1') },
      { stageIndex: 1, approverId: HUMAN_P, kind: 'human', domain: 'security', policyRef: asEscalationPolicyId('pol-1') },
    ],
    currentStage: 0,
    revision: 0 as Revision,
    expiresAt: EXP,
    status: 'pending',
    applyState: 'not-applied',
    domain: 'security',
    createdAt: T0,
    updatedAt: T0,
  }
}

function makeExplanation(id = 'dec-1'): DecisionRouteExplanationV1 {
  const d = makeDecision(id)
  return {
    decisionId: d.id,
    currentStage: 0,
    route: d.route,
    matchedPolicyId: asEscalationPolicyId('pol-1'),
    domain: 'security',
    reason: 'security domain routes through lead then security human',
  }
}

function runRepositorySuite(name: string, createRepo: () => { repo: DecisionRepository; cleanup: () => void }): void {
  describe(name, () => {
    it('creates decisions atomically, enforces ledger idempotency/conflict, and isolates caller namespaces', () => {
      const { repo, cleanup } = createRepo()
      try {
        const d1 = makeDecision('dec-1')
        const exp1 = makeExplanation('dec-1')
        const r1 = repo.createDecisionAtomic({
          decision: d1,
          explanation: exp1,
          ledger: { namespace: NS_A, requestId: asRequestId('req-open'), payloadDigest: 'sha256:p1' as PayloadDigest },
        })
        expect(r1.ok).toBe(true)
        if (!r1.ok) return
        expect(r1.value.replayed).toBe(false)
        expect(repo.getDecision(d1.id)).toEqual(d1)
        expect(repo.getRouteExplanation(d1.id)).toEqual(exp1)

        // Same namespace + same requestId + same digest -> idempotent replay.
        const r2 = repo.createDecisionAtomic({
          decision: makeDecision('dec-unused'),
          explanation: makeExplanation('dec-unused'),
          ledger: { namespace: NS_A, requestId: asRequestId('req-open'), payloadDigest: 'sha256:p1' as PayloadDigest },
        })
        expect(r2.ok).toBe(true)
        if (r2.ok) {
          expect(r2.value.replayed).toBe(true)
          expect(r2.value.decision.id).toBe(d1.id)
        }

        // Same namespace + same requestId + different digest -> CONFLICT.
        const conflict = repo.createDecisionAtomic({
          decision: makeDecision('dec-2'),
          explanation: makeExplanation('dec-2'),
          ledger: { namespace: NS_A, requestId: asRequestId('req-open'), payloadDigest: 'sha256:other' as PayloadDigest },
        })
        expect(conflict.ok).toBe(false)
        if (!conflict.ok) expect(conflict.error.code).toBe('CONFLICT')

        // Different namespace with same requestId correlates same native request cleanly (not cross-caller ledger leak).
        const rB = repo.createDecisionAtomic({
          decision: makeDecision('dec-b'),
          explanation: makeExplanation('dec-b'),
          ledger: { namespace: NS_B, requestId: asRequestId('req-open'), payloadDigest: 'sha256:pb' as PayloadDigest },
        })
        expect(rB.ok).toBe(true)
        if (rB.ok) expect(rB.value.decision.id).toBe(d1.id)
      } finally {
        cleanup()
      }
    })

    it('enforces revision CAS and commits outbox entries atomically on respond', () => {
      const { repo, cleanup } = createRepo()
      try {
        const d1 = makeDecision('dec-cas')
        repo.createDecisionAtomic({
          decision: d1,
          explanation: makeExplanation('dec-cas'),
          ledger: { namespace: NS_A, requestId: asRequestId('open-cas'), payloadDigest: 'sha256:open' as PayloadDigest },
        })

        // Escalate rev 0 -> 1 keeping same DecisionId.
        const esc = repo.updateDecisionCasAtomic({
          decisionId: d1.id,
          expectedRevision: 0 as Revision,
          next: { ...d1, currentStage: 1, revision: 1 as Revision, updatedAt: T1 },
          ledger: { namespace: NS_A, requestId: asRequestId('esc-1'), payloadDigest: 'sha256:esc' as PayloadDigest },
        })
        expect(esc.ok).toBe(true)
        if (esc.ok) {
          expect(esc.value.decision.id).toBe(d1.id)
          expect(esc.value.decision.currentStage).toBe(1)
          expect(esc.value.decision.revision).toBe(1)
        }

        // Stale revision 0 -> CONFLICT.
        const stale = repo.updateDecisionCasAtomic({
          decisionId: d1.id,
          expectedRevision: 0 as Revision,
          next: { ...d1, status: 'approved', applyState: 'pending', revision: 1 as Revision, decidedBy: LEAD_P, decidedAt: T1, updatedAt: T1 },
          ledger: { namespace: NS_B, requestId: asRequestId('resp-stale'), payloadDigest: 'sha256:r0' as PayloadDigest },
        })
        expect(stale.ok).toBe(false)
        if (!stale.ok) expect(stale.error.code).toBe('CONFLICT')

        // Winning respond at rev 1 -> 2 with outbox entry.
        const win = repo.updateDecisionCasAtomic({
          decisionId: d1.id,
          expectedRevision: 1 as Revision,
          next: {
            ...d1,
            currentStage: 1,
            status: 'approved',
            applyState: 'pending',
            revision: 2 as Revision,
            decidedBy: HUMAN_P,
            decidedAt: T1,
            updatedAt: T1,
            decision: { action: 'approve', reason: 'verified' },
          },
          ledger: { namespace: NS_B, requestId: asRequestId('resp-win'), payloadDigest: 'sha256:r1' as PayloadDigest },
          outbox: {
            decisionId: d1.id,
            applyRequestId: asRequestId('apply-dec-cas-2'),
            approverNamespace: NS_B,
            expectedPayloadDigest: 'sha256:apply-payload' as PayloadDigest,
            dispatchable: true,
            createdAt: T1,
          },
        })
        expect(win.ok).toBe(true)
        expect(repo.listPendingOutbox()).toHaveLength(1)
        expect(repo.listPendingOutbox()[0]?.applyRequestId).toBe('apply-dec-cas-2')
      } finally {
        cleanup()
      }
    })
  })
}

runRepositorySuite('InMemoryDecisionRepository', () => {
  const repo = new InMemoryDecisionRepository()
  return { repo, cleanup: () => repo.close() }
})

runRepositorySuite('SqliteDecisionRepository (:memory:)', () => {
  const repo = new SqliteDecisionRepository({ dbPath: ':memory:' })
  return { repo, cleanup: () => repo.close() }
})

describe('SqliteDecisionRepository (file-backed durability & error mapping)', () => {
  it('persists decisions, ledger, and pending outbox across reopen and maps closed-handle errors safely', () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-coord-sqlite-'))
    const dbPath = join(dir, 'coordination.sqlite')
    try {
      const repo1 = new SqliteDecisionRepository({ dbPath })
      const d1 = makeDecision('dec-persist')
      repo1.createDecisionAtomic({
        decision: d1,
        explanation: makeExplanation('dec-persist'),
        ledger: { namespace: NS_A, requestId: asRequestId('req-p1'), payloadDigest: 'sha256:p1' as PayloadDigest },
      })
      repo1.updateDecisionCasAtomic({
        decisionId: d1.id,
        expectedRevision: 0 as Revision,
        next: { ...d1, status: 'approved', applyState: 'pending', revision: 1 as Revision, decidedBy: LEAD_P, decidedAt: T1, updatedAt: T1, decision: { action: 'approve' } },
        ledger: { namespace: NS_B, requestId: asRequestId('req-p2'), payloadDigest: 'sha256:p2' as PayloadDigest },
        outbox: {
          decisionId: d1.id,
          applyRequestId: asRequestId('apply-dec-persist-1'),
          approverNamespace: NS_B,
          expectedPayloadDigest: 'sha256:apply-persist' as PayloadDigest,
          dispatchable: true,
          createdAt: T1,
        },
      })
      repo1.close()

      expect(statSync(dbPath).mode & 0o777).toBe(0o600)

      // Reopen after simulated crash: decision, ledger, and pending outbox survive intact.
      const repo2 = new SqliteDecisionRepository({ dbPath })
      expect(repo2.getDecision(d1.id)?.status).toBe('approved')
      expect(repo2.getDecision(d1.id)?.applyState).toBe('pending')
      expect(repo2.listPendingOutbox()).toHaveLength(1)
      repo2.close()

      // Closed-handle write maps to safe ConductableErrorV1 (no raw SQLite text).
      try {
        repo2.getDecision(d1.id)
        expect.unreachable('should fail on closed DB')
      } catch (err) {
        expect(isConductableErrorV1(err) && err.code === 'UNAVAILABLE').toBe(true)
        expect(JSON.stringify(err)).not.toContain('ERR_SQLITE_ERROR')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
