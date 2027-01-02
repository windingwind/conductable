/**
 * Contract tests for `@conductable/coordination` covering R04 acceptance IDs:
 * - TASK-01: turn end never completes a task; explicit completion requires evidence + revision CAS
 * - TASK-02: exclusive atomic CAS claim (exactly one winner); collaborative multi-assignment; per-session lease
 * - TASK-03: bounded auditable retry (new AttemptId, reason, evidence), in-doubt blocks blind retry,
 *   cross-team task grant fenced immediately on complete/cancel even while outbox worker is paused
 *   and cleaned up on resume, plus independent reporting without mutating organization lineage.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { writeProbeEvidence } from '../probes/support/index.js'
import type { AccessPrincipalV1, AuthorityRequestV1 } from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
  type IdentityNamespace,
  type IsoTimestamp,
  type ResultV1,
} from '../../packages/api-v1/src/common/index.js'
import {
  COORDINATION_ACTIONS,
  asReportingPolicyId,
  type CoordinationClientV1,
  type CoordinationEventV1,
  type TaskId,
} from '../../packages/api-v1/src/coordination/index.js'
import type { GrantId, ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import { asNativeSessionId, asProviderInstanceId, makeSessionRef } from '../../packages/api-v1/src/session/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  openCoordinationDb,
} from '../../packages/coordination/src/index.js'

const SESS_A = makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId('sess-a'))
const SESS_B = makeSessionRef(asProviderInstanceId('codex:local'), asNativeSessionId('sess-b'))
const SQLITE_VERSION = process.versions['sqlite'] ?? 'unknown'

async function withTaskEvidence(
  spec: {
    readonly testId: 'TASK-01' | 'TASK-02' | 'TASK-03'
    readonly caseSlug?: string
    readonly expected: Record<string, unknown>
    readonly notes: string
  },
  run: () => Promise<Record<string, unknown>>,
): Promise<void> {
  let actual: Record<string, unknown> = {}
  let passed = false
  try {
    actual = await run()
    passed = true
  } finally {
    writeProbeEvidence({
      requirement: 'R04',
      testId: spec.testId,
      ...(spec.caseSlug ? { caseSlug: spec.caseSlug } : {}),
      status: passed ? 'PASS' : 'FAIL',
      mode: 'deterministic',
      command: 'corepack pnpm@11.28.5 test:contract',
      versions: { node: process.version, sqlite: SQLITE_VERSION },
      expected: spec.expected,
      actual: passed ? actual : { failed: true },
      notes: spec.notes,
    })
  }
}

interface HarnessGrant {
  readonly grantId: GrantId
  readonly participantId: ParticipantId
  readonly scopeId: ScopeId
  readonly resourceRef: string
  readonly capabilities: readonly string[]
  readonly expiresAt: string
  revoked: boolean
}

function makeTestHarness() {
  const db = openCoordinationDb(':memory:')
  const grants = new Map<GrantId, HarnessGrant>()
  const deliveredReports: Array<{ reportId: string; recipients: readonly ParticipantId[] }> = []
  let grantSeq = 0
  let publishRef: ((events: readonly CoordinationEventV1[]) => void) | undefined

  const repository = new CoordinationRepository(db, (events) => publishRef?.(events))
  const runtime = createCoordinationRuntime({
    repository,
    issueTaskGrant: async (input) => {
      grantSeq += 1
      const grantId = `grant_${grantSeq}` as GrantId
      grants.set(grantId, {
        grantId,
        participantId: input.participantId,
        scopeId: input.scopeId,
        resourceRef: input.resourceRef,
        capabilities: input.capabilities,
        expiresAt: input.expiresAt,
        revoked: false,
      })
      return grantId
    },
    revokeTaskGrant: async ({ grantId }) => {
      const g = grants.get(grantId)
      if (g) g.revoked = true
    },
    deliverTaskReport: async ({ reportId, recipients }) => {
      deliveredReports.push({ reportId, recipients })
    },
  })
  publishRef = runtime.publishEvents

  function openClient(
    participantId: string,
    opts?: { readonly isTeamMember?: boolean; readonly allowedActions?: readonly string[] },
  ): {
    readonly client: CoordinationClientV1
    invalidate(): void
  } {
    let active = true
    const listeners = new Set<() => void>()
    const principal: AccessPrincipalV1 = {
      subject: {
        kind: 'participant',
        participantId: participantId as ParticipantId,
        endpointRef: `ep:${participantId}` as never,
        bindingId: `bind:${participantId}` as never,
        epoch: 1,
        ingressId: 'test-ingress' as never,
      },
      namespace: `ns:${participantId}` as IdentityNamespace,
      check: () => (active ? ok(undefined) : fail(conductableError('FORBIDDEN', 'binding invalidated'))),
      authorize: async (req: AuthorityRequestV1): Promise<ResultV1<void>> => {
        if (!active) return fail(conductableError('FORBIDDEN', 'binding invalidated'))
        // Evaluate synchronous terminal-task fence policy FIRST (mirrors Organization AuthorityAdapterV1 deny precedence).
        const fenceDecision = runtime.terminalFencePolicy.evaluate({
          actorId: participantId as ParticipantId,
          action: req.action,
          scopeId: (req.scopeId ?? 'scope-a') as ScopeId,
          ...(req.resourceRef ? { resourceRef: req.resourceRef } : {}),
          isManagerOfTarget: false,
          at: new Date().toISOString() as IsoTimestamp,
        })
        if (fenceDecision?.effect === 'deny') {
          return fail(conductableError('FORBIDDEN', fenceDecision.reason))
        }
        if (opts?.allowedActions) {
          return opts.allowedActions.includes(req.action)
            ? ok(undefined)
            : fail(conductableError('FORBIDDEN', `missing capability ${req.action}`))
        }
        if (opts?.isTeamMember !== false) return ok(undefined)
        // Cross-team participant relies strictly on an active, unexpired task-scoped grant.
        const now = Date.now()
        const matched = [...grants.values()].find(
          (g) =>
            !g.revoked &&
            g.participantId === participantId &&
            g.scopeId === req.scopeId &&
            g.resourceRef === req.resourceRef &&
            Date.parse(g.expiresAt) > now &&
            (g.capabilities.includes('*') || g.capabilities.includes(req.action)),
        )
        return matched ? ok(undefined) : fail(conductableError('FORBIDDEN', 'no active grant'))
      },
      onInvalidated: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    return {
      client: runtime.viewProvider.open(principal),
      invalidate: () => {
        active = false
        for (const l of listeners) l()
        listeners.clear()
      },
    }
  }

  return {
    db,
    repository,
    runtime,
    grants,
    deliveredReports,
    openClient,
    close: () => {
      runtime.dispose()
      db.close()
    },
  }
}

describe('R04 coordination contracts (TASK-01, TASK-02, TASK-03)', () => {
  const task03Aggregate: {
    completeRan: boolean
    completePassed: boolean
    completeActual: Record<string, unknown> | undefined
    cancelRan: boolean
    cancelPassed: boolean
    cancelActual: Record<string, unknown> | undefined
  } = {
    completeRan: false,
    completePassed: false,
    completeActual: undefined,
    cancelRan: false,
    cancelPassed: false,
    cancelActual: undefined,
  }

  afterAll(() => {
    if (!task03Aggregate.completeRan && !task03Aggregate.cancelRan) return
    const passed = task03Aggregate.completePassed && task03Aggregate.cancelPassed
    writeProbeEvidence({
      requirement: 'R04',
      testId: 'TASK-03',
      status: passed ? 'PASS' : 'FAIL',
      mode: 'deterministic',
      command: 'corepack pnpm@11.28.5 test:contract',
      versions: { node: process.version, sqlite: SQLITE_VERSION },
      expected: {
        boundedAuditableRetry: true,
        retryBudgetExhaustionConflict: true,
        inDoubtBlocksBlindRetry: true,
        independentReporting: true,
        terminalGrantFenceOnComplete: true,
        terminalGrantFenceOnCancel: true,
      },
      actual: passed
        ? {
            ...task03Aggregate.completeActual,
            ...task03Aggregate.cancelActual,
            subCriteria: {
              boundedAuditableRetry: 'PASS',
              retryBudgetExhaustionConflict: 'PASS',
              inDoubtBlocksBlindRetry: 'PASS',
              independentReporting: 'PASS',
              terminalGrantFenceOnComplete: 'PASS',
              terminalGrantFenceOnCancel: 'PASS',
            },
          }
        : {
            failed: true,
            completeRan: task03Aggregate.completeRan,
            completePassed: task03Aggregate.completePassed,
            cancelRan: task03Aggregate.cancelRan,
            cancelPassed: task03Aggregate.cancelPassed,
          },
      notes:
        'Deterministic contract suite for @conductable/coordination (TASK-03: aggregate verdict requiring both completeTask and cancelTask cases).',
    })
  })
  it('TASK-01: turn completion never closes a task; explicit completion requires evidence and revision CAS', async () => {
    await withTaskEvidence(
      {
        testId: 'TASK-01',
        expected: {
          distinctLifecycleEntities: true,
          turnEndLeavesTaskActive: true,
          explicitCompletionRequiresEvidence: true,
          staleRevisionConflict: true,
        },
        notes: 'Deterministic contract suite for @conductable/coordination (TASK-01).',
      },
      async () => {
        const h = makeTestHarness()
        try {
          const lead = h.openClient('lead-1')
          const worker = h.openClient('worker-1')

          const created = await lead.client.command('createTask', {
            requestId: asRequestId('t1-create'),
            scopeId: 'scope-a' as ScopeId,
            title: 'Implement feature',
            goal: 'Separate task from turn',
            mode: 'exclusive',
            completionCriteria: { summary: 'Unit tests and review pass', requiresReviewer: true },
            reportRoutes: ['director-1' as ParticipantId],
          })
          expect(created.ok).toBe(true)
          if (!created.ok) throw new Error('expected createTask ok')
          const taskId = created.value.data.id

          const claimed = await worker.client.command('claimAssignment', {
            requestId: asRequestId('t1-claim'),
            taskId,
          })
          expect(claimed.ok).toBe(true)
          if (!claimed.ok) throw new Error('expected claimAssignment ok')

          const started = await worker.client.command('startRun', {
            requestId: asRequestId('t1-start'),
            assignmentId: claimed.value.data.id,
            sessionRef: SESS_A,
            maxAttempts: 2,
            reason: 'first run',
          })
          expect(started.ok).toBe(true)
          if (!started.ok) throw new Error('expected startRun ok')

          // Attach two harness turns and mark attempt completed: task MUST remain active (not completed).
          await worker.client.command('attachTurn', {
            requestId: asRequestId('t1-turn-1'),
            attemptId: started.value.data.attempt.id,
            turnRef: {
              providerInstanceId: SESS_A.providerInstanceId,
              nativeExecutionId: 'sess-a:turn-1',
              turnId: 'turn-1',
              generation: 1,
            },
          })
          const turn2 = await worker.client.command('attachTurn', {
            requestId: asRequestId('t1-turn-2'),
            attemptId: started.value.data.attempt.id,
            turnRef: {
              providerInstanceId: SESS_A.providerInstanceId,
              nativeExecutionId: 'sess-a:turn-2',
              turnId: 'turn-2',
              generation: 1,
            },
          })
          expect(turn2.ok && turn2.value.data.turnRefs).toHaveLength(2)

          const attDone = await worker.client.command('recordAttemptOutcome', {
            requestId: asRequestId('t1-att-done'),
            attemptId: started.value.data.attempt.id,
            state: 'completed',
            reason: 'worker turn finished',
            evidence: { kind: 'test-report', summary: 'unit tests green' },
          })
          expect(attDone.ok).toBe(true)

          const afterTurn = await lead.client.query('getTask', { taskId })
          expect(afterTurn.ok && afterTurn.value.state).toBe('active')
          if (!afterTurn.ok) throw new Error('expected getTask ok')

          // Stale revision CAS -> CONFLICT.
          const staleRev = await lead.client.command('completeTask', {
            requestId: asRequestId('t1-complete-stale'),
            taskId,
            expectedRevision: 1,
            evidence: { kind: 'test-report', summary: 'done' },
            reviewerEvidence: { kind: 'review', summary: 'approved' },
          })
          expect(!staleRev.ok && staleRev.error.code).toBe('CONFLICT')

          // Missing reviewerEvidence when requiresReviewer=true -> INVALID.
          const missingRev = await lead.client.command('completeTask', {
            requestId: asRequestId('t1-complete-norev'),
            taskId,
            expectedRevision: afterTurn.value.revision,
            evidence: { kind: 'test-report', summary: 'done' },
          })
          expect(!missingRev.ok && missingRev.error.code).toBe('INVALID')

          // Explicit completion with evidence + reviewerEvidence + current revision -> completed.
          const completed = await lead.client.command('completeTask', {
            requestId: asRequestId('t1-complete-ok'),
            taskId,
            expectedRevision: afterTurn.value.revision,
            evidence: { kind: 'test-report', summary: 'TASK-01 verified' },
            reviewerEvidence: { kind: 'review-verdict', summary: 'Approved by reviewer' },
          })
          expect(completed.ok && completed.value.data.state).toBe('completed')
          expect(completed.ok && completed.value.data.completionEvidence?.summary).toBe('TASK-01 verified')
          return {
            distinctLifecycleEntities: true,
            attachedTurns: 2,
            turnEndLeavesTaskActive: true,
            staleRevisionConflict: true,
            missingReviewerEvidenceInvalid: true,
            explicitCompletionRequiresEvidence: true,
            subCriteria: {
              distinctLifecycleEntities: 'PASS',
              turnEndLeavesTaskActive: 'PASS',
              explicitCompletionWithEvidenceAndCas: 'PASS',
            },
          }
        } finally {
          h.close()
        }
      },
    )
  })

  it('TASK-02: exclusive atomic CAS claim allows exactly one winner; collaborative supports multiple assignees and per-session lease', async () => {
    await withTaskEvidence(
      {
        testId: 'TASK-02',
        expected: {
          exclusiveAtomicCasSingleWinner: true,
          collaborativeMultiAssignment: true,
          activeLeasePerSession: true,
        },
        notes: 'Deterministic contract suite for @conductable/coordination (TASK-02).',
      },
      async () => {
        const h = makeTestHarness()
        try {
          const lead = h.openClient('lead-1')
          const w1 = h.openClient('worker-1')
          const w2 = h.openClient('worker-2')

          // Exclusive task: concurrent claims -> exactly 1 winner, 1 CONFLICT.
          const excl = await lead.client.command('createTask', {
            requestId: asRequestId('t2-excl'),
            scopeId: 'scope-a' as ScopeId,
            title: 'Exclusive work',
            goal: 'Atomic CAS',
            mode: 'exclusive',
            completionCriteria: { summary: 'Done', requiresReviewer: false },
          })
          expect(excl.ok).toBe(true)
          if (!excl.ok) throw new Error('expected exclusive createTask ok')

          const [c1, c2] = await Promise.all([
            w1.client.command('claimAssignment', { requestId: asRequestId('t2-c1'), taskId: excl.value.data.id }),
            w2.client.command('claimAssignment', { requestId: asRequestId('t2-c2'), taskId: excl.value.data.id }),
          ])
          const winners = [c1, c2].filter((r) => r.ok)
          const losers = [c1, c2].filter((r) => !r.ok)
          expect(winners).toHaveLength(1)
          expect(losers).toHaveLength(1)
          if (losers[0] && !losers[0].ok) expect(losers[0].error.code).toBe('CONFLICT')

          // Collaborative task: multiple explicit assignees succeed; per-session lease blocks concurrent run on same session.
          const collab = await lead.client.command('createTask', {
            requestId: asRequestId('t2-collab'),
            scopeId: 'scope-a' as ScopeId,
            title: 'Collaborative work',
            goal: 'Two assignees',
            mode: 'collaborative',
            completionCriteria: { summary: 'Both finish', requiresReviewer: false },
          })
          expect(collab.ok).toBe(true)
          if (!collab.ok) throw new Error('expected collaborative createTask ok')

          const a1 = await w1.client.command('claimAssignment', {
            requestId: asRequestId('t2-ca1'),
            taskId: collab.value.data.id,
          })
          const a2 = await w2.client.command('claimAssignment', {
            requestId: asRequestId('t2-ca2'),
            taskId: collab.value.data.id,
          })
          expect(a1.ok && a2.ok).toBe(true)
          if (!a1.ok || !a2.ok) throw new Error('expected collaborative claims ok')

          const run1 = await w1.client.command('startRun', {
            requestId: asRequestId('t2-r1'),
            assignmentId: a1.value.data.id,
            sessionRef: SESS_A,
            maxAttempts: 2,
            reason: 'collab run 1',
          })
          expect(run1.ok).toBe(true)

          // Same session SESS_A is already leased -> CONFLICT.
          const conflictRun = await w2.client.command('startRun', {
            requestId: asRequestId('t2-r2-conflict'),
            assignmentId: a2.value.data.id,
            sessionRef: SESS_A,
            maxAttempts: 2,
            reason: 'should collide on lease',
          })
          expect(!conflictRun.ok && conflictRun.error.code).toBe('CONFLICT')

          // Distinct session SESS_B succeeds concurrently.
          const run2 = await w2.client.command('startRun', {
            requestId: asRequestId('t2-r2-ok'),
            assignmentId: a2.value.data.id,
            sessionRef: SESS_B,
            maxAttempts: 2,
            reason: 'collab run 2 on distinct session',
          })
          expect(run2.ok).toBe(true)
          return {
            exclusiveAtomicCasSingleWinner: true,
            collaborativeMultiAssignment: true,
            activeLeasePerSession: true,
            subCriteria: {
              exclusiveAtomicCasClaim: 'PASS',
              collaborativeMultiAssignment: 'PASS',
              perSessionActiveLease: 'PASS',
            },
          }
        } finally {
          h.close()
        }
      },
    )
  })

  it('TASK-03: bounded retry, in-doubt blocks blind retry, independent reporting, and immediate terminal-state grant fence with paused outbox', async () => {
    task03Aggregate.completeRan = true
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const external = h.openClient('ext-worker-1', { isTeamMember: false })
      const events: CoordinationEventV1[] = []
      const unsub = external.client.subscribe({}, (ev) => events.push(ev))

      // Register a reporting policy that appends an independent auditor route.
      h.runtime.registry.register('reportingPolicy', {
        id: asReportingPolicyId('audit-cc'),
        resolveRecipients: (_task, recipients) => [...recipients, 'auditor-1' as ParticipantId],
      })

      const created = await lead.client.command('createTask', {
        requestId: asRequestId('t3-create'),
        scopeId: 'scope-team-a' as ScopeId,
        title: 'Cross-team task',
        goal: 'Retry + grant fence',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
        reportRoutes: ['human-director' as ParticipantId],
      })
      expect(created.ok).toBe(true)
      if (!created.ok) throw new Error('expected createTask ok')
      const taskId: TaskId = created.value.data.id

      // Before delegation, external participant has no access (NOT_FOUND avoids probing task existence)
      // and its unfiltered subscription receives zero events.
      const deniedBefore = await external.client.query('getTask', { taskId })
      expect(!deniedBefore.ok && deniedBefore.error.code).toBe('NOT_FOUND')
      await new Promise((r) => setTimeout(r, 15))
      expect(events).toHaveLength(0)

      // Unfiltered listTasks/listAssignments/listRuns return zero unauthorized items.
      const extTasks = await external.client.query('listTasks', {})
      expect(extTasks.ok && extTasks.value.items).toEqual([])
      const extAsgns = await external.client.query('listAssignments', {})
      expect(extAsgns.ok && extAsgns.value.items).toEqual([])
      const extRuns = await external.client.query('listRuns', {})
      expect(extRuns.ok && extRuns.value.items).toEqual([])

      // Delegate with unexpired cross-team task-scoped grant.
      const futureExpiry = new Date(Date.now() + 60 * 60 * 1000).toISOString() as IsoTimestamp
      const delegated = await lead.client.command('delegate', {
        requestId: asRequestId('t3-delegate'),
        taskId,
        participantId: 'ext-worker-1' as ParticipantId,
        grantExpiresAt: futureExpiry,
        grantCapabilities: [
          COORDINATION_ACTIONS.taskRead,
          COORDINATION_ACTIONS.taskClaim,
          COORDINATION_ACTIONS.runStart,
          COORDINATION_ACTIONS.runRetry,
          COORDINATION_ACTIONS.reportSubmit,
        ],
      })
      expect(delegated.ok && delegated.value.data.grantId).toBeTruthy()
      if (!delegated.ok || !delegated.value.data.grantId) throw new Error('expected delegate ok')
      const grantId = delegated.value.data.grantId

      // With active grant, external participant can read, claim, run, retry, and submit report.
      expect((await external.client.query('getTask', { taskId })).ok).toBe(true)
      const claimed = await external.client.command('claimAssignment', {
        requestId: asRequestId('t3-claim'),
        taskId,
        assignmentId: delegated.value.data.id,
      })
      expect(claimed.ok).toBe(true)
      if (!claimed.ok) throw new Error('expected claimAssignment ok')

      const started = await external.client.command('startRun', {
        requestId: asRequestId('t3-start'),
        assignmentId: claimed.value.data.id,
        sessionRef: SESS_A,
        maxAttempts: 2,
        reason: 'attempt 1',
      })
      expect(started.ok).toBe(true)
      if (!started.ok) throw new Error('expected startRun ok')

      // Attempt 1 fails -> bounded retry allocates Attempt 2 with new AttemptId + persisted reason + evidence.
      await external.client.command('recordAttemptOutcome', {
        requestId: asRequestId('t3-fail-1'),
        attemptId: started.value.data.attempt.id,
        state: 'failed',
        reason: 'transient error confirmed terminated',
      })
      const retried = await external.client.command('retryAttempt', {
        requestId: asRequestId('t3-retry-2'),
        runId: started.value.data.run.id,
        reason: 'retrying after confirmed failure',
        evidence: { kind: 'diagnostic', summary: 'exit code 1' },
      })
      expect(retried.ok).toBe(true)
      if (!retried.ok) throw new Error('expected retryAttempt ok')
      expect(retried.value.data.attempt.id).not.toBe(started.value.data.attempt.id)
      expect(retried.value.data.attempt.index).toBe(2)

      // Verify persisted attempt reason and evidence via query.
      const listedAttempts = await external.client.query('listAttempts', { runId: started.value.data.run.id })
      expect(listedAttempts.ok).toBe(true)
      const persistedRetry = listedAttempts.ok
        ? listedAttempts.value.items.find((a) => a.id === retried.value.data.attempt.id)
        : undefined
      expect(persistedRetry?.reason).toBe('retrying after confirmed failure')
      expect(persistedRetry?.evidence).toEqual({ kind: 'diagnostic', summary: 'exit code 1' })

      // Attempt 2 becomes in-doubt -> blind retry MUST be rejected with IN_DOUBT.
      await external.client.command('recordAttemptOutcome', {
        requestId: asRequestId('t3-indoubt-2'),
        attemptId: retried.value.data.attempt.id,
        state: 'in-doubt',
        reason: 'provider disconnected before settlement',
      })
      const blindRetry = await external.client.command('retryAttempt', {
        requestId: asRequestId('t3-retry-3'),
        runId: started.value.data.run.id,
        reason: 'should be blocked',
        evidence: { kind: 'note', summary: 'blind retry' },
      })
      expect(!blindRetry.ok && blindRetry.error.code).toBe('IN_DOUBT')

      // Separate exhausted run (maxAttempts=1) with confirmed failed attempt -> retry MUST fail with CONFLICT and unchanged attempt count.
      const budgetTask = await lead.client.command('createTask', {
        requestId: asRequestId('t3-budget-create'),
        scopeId: 'scope-team-a' as ScopeId,
        title: 'Retry budget exhaustion check',
        goal: 'Verify maxAttempts=1 enforces CONFLICT',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(budgetTask.ok).toBe(true)
      if (!budgetTask.ok) throw new Error('expected budget createTask ok')
      const budgetClaim = await lead.client.command('claimAssignment', {
        requestId: asRequestId('t3-budget-claim'),
        taskId: budgetTask.value.data.id,
      })
      expect(budgetClaim.ok).toBe(true)
      if (!budgetClaim.ok) throw new Error('expected budget claimAssignment ok')
      const budgetRun = await lead.client.command('startRun', {
        requestId: asRequestId('t3-budget-start'),
        assignmentId: budgetClaim.value.data.id,
        sessionRef: SESS_B,
        maxAttempts: 1,
        reason: 'single-attempt budget',
      })
      expect(budgetRun.ok).toBe(true)
      if (!budgetRun.ok) throw new Error('expected budget startRun ok')
      const budgetFail = await lead.client.command('recordAttemptOutcome', {
        requestId: asRequestId('t3-budget-fail'),
        attemptId: budgetRun.value.data.attempt.id,
        state: 'failed',
        reason: 'confirmed failure at budget limit',
      })
      expect(budgetFail.ok).toBe(true)
      const budgetExhausted = await lead.client.command('retryAttempt', {
        requestId: asRequestId('t3-budget-retry'),
        runId: budgetRun.value.data.run.id,
        reason: 'exceeds maxAttempts=1',
        evidence: { kind: 'diagnostic', summary: 'over budget' },
      })
      expect(!budgetExhausted.ok && budgetExhausted.error.code).toBe('CONFLICT')
      const budgetAttemptsAfter = await lead.client.query('listAttempts', { runId: budgetRun.value.data.run.id })
      expect(budgetAttemptsAfter.ok && budgetAttemptsAfter.value.items).toHaveLength(1)
      const budgetRunsAfter = await lead.client.query('listRuns', { taskId: budgetTask.value.data.id })
      expect(budgetRunsAfter.ok && budgetRunsAfter.value.items[0]?.attemptCount).toBe(1)

      // Independent report includes both task reportRoutes and reportingPolicy recipients.
      const report = await external.client.command('submitReport', {
        requestId: asRequestId('t3-report'),
        taskId,
        runId: started.value.data.run.id,
        summary: 'Cross-team status report',
        evidence: { kind: 'summary', summary: 'attempt 2 in-doubt' },
      })
      expect(report.ok).toBe(true)
      if (report.ok) {
        expect(report.value.data.recipients).toEqual(['human-director', 'auditor-1'])
      }

      // Complete task while outbox worker is PAUSED: unexpired grant is still not revoked in grants map,
      // yet synchronous terminal-state fence MUST immediately deny reads with NOT_FOUND!
      const currentTask = await lead.client.query('getTask', { taskId })
      expect(currentTask.ok).toBe(true)
      if (!currentTask.ok) throw new Error('expected getTask ok')
      const completed = await lead.client.command('completeTask', {
        requestId: asRequestId('t3-complete'),
        taskId,
        expectedRevision: currentTask.value.revision,
        evidence: { kind: 'summary', summary: 'Explicitly completed by lead' },
      })
      expect(completed.ok).toBe(true)
      expect(h.grants.get(grantId)?.revoked).toBe(false) // outbox still paused!

      const readWhilePaused = await external.client.query('getTask', { taskId })
      expect(!readWhilePaused.ok && readWhilePaused.error.code).toBe('NOT_FOUND')

      // Resume outbox worker: drains report delivery and grant revocation cleanly.
      while ((await h.runtime.processOutboxOnce()) === 'processed') {
        // drain all pending outbox entries
      }
      expect(h.grants.get(grantId)?.revoked).toBe(true)
      expect(h.deliveredReports).toHaveLength(1)
      expect(h.deliveredReports[0]?.recipients).toEqual(['human-director', 'auditor-1'])

      // Verify binding invalidation tears down live subscriptions immediately.
      const countBefore = events.length
      external.invalidate()
      await lead.client.command('createTask', {
        requestId: asRequestId('t3-after-invalidate'),
        scopeId: 'scope-team-a' as ScopeId,
        title: 'After revoke',
        goal: 'Should not reach invalidated subscriber',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(events.length).toBe(countBefore)
      unsub()

      task03Aggregate.completeActual = {
        boundedAuditableRetry: true,
        retryReasonAndEvidencePersisted: true,
        retryBudgetExhaustionConflict: true,
        inDoubtBlocksBlindRetry: true,
        independentReporting: true,
        terminalGrantFenceOnComplete: true,
        outboxDrainedGrantRevokedOnComplete: true,
      }
      task03Aggregate.completePassed = true
    } finally {
      h.close()
    }
  })

  it('TASK-03 (cancelTask): unexpired cross-team grant is immediately denied on cancellation even with paused outbox', async () => {
    task03Aggregate.cancelRan = true
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const external = h.openClient('ext-worker-2', { isTeamMember: false })
      const created = await lead.client.command('createTask', {
        requestId: asRequestId('t3c-create'),
        scopeId: 'scope-team-a' as ScopeId,
        title: 'Cancellable cross-team task',
        goal: 'Verify cancel fence',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) throw new Error('expected createTask ok')
      const taskId = created.value.data.id

      const delegated = await lead.client.command('delegate', {
        requestId: asRequestId('t3c-del'),
        taskId,
        participantId: 'ext-worker-2' as ParticipantId,
        grantExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() as IsoTimestamp,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      })
      expect(delegated.ok && delegated.value.data.grantId).toBeTruthy()
      if (!delegated.ok || !delegated.value.data.grantId) throw new Error('expected delegated grantId')
      const cancelGrantId = delegated.value.data.grantId
      expect(h.grants.get(cancelGrantId)?.revoked).toBe(false)
      expect((await external.client.query('getTask', { taskId })).ok).toBe(true)

      const cancelled = await lead.client.command('cancelTask', {
        requestId: asRequestId('t3c-cancel'),
        taskId,
        expectedRevision: created.value.data.revision,
        reason: 'no longer needed',
      })
      expect(cancelled.ok && cancelled.value.data.state).toBe('cancelled')
      expect(h.grants.get(cancelGrantId)?.revoked).toBe(false) // outbox still paused!

      // Even before outbox runs, read is immediately denied (NOT_FOUND) via terminal-state fence.
      const readAfterCancel = await external.client.query('getTask', { taskId })
      expect(!readAfterCancel.ok && readAfterCancel.error.code).toBe('NOT_FOUND')

      // Drain outbox -> grant cleaned up.
      while ((await h.runtime.processOutboxOnce()) === 'processed') {
        // drain
      }
      expect(h.grants.get(cancelGrantId)?.revoked).toBe(true)

      task03Aggregate.cancelActual = {
        terminalGrantFenceOnCancel: true,
        outboxDrainedGrantRevokedOnCancel: true,
      }
      task03Aggregate.cancelPassed = true
    } finally {
      h.close()
    }
  })

  it('idempotency: replays identical requestId with replayed=true, rejects payload mismatch with CONFLICT, isolates callers', async () => {
    const h = makeTestHarness()
    try {
      const lead1 = h.openClient('lead-1')
      const lead2 = h.openClient('lead-2')
      const payload = {
        requestId: asRequestId('idem-1'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Same task',
        goal: 'Idempotent create',
        mode: 'exclusive' as const,
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      }
      const r1 = await lead1.client.command('createTask', payload)
      const r2 = await lead1.client.command('createTask', payload)
      expect(r1.ok && r2.ok).toBe(true)
      if (r1.ok && r2.ok) {
        expect(r1.value.replayed).toBe(false)
        expect(r2.value.replayed).toBe(true)
        expect(r2.value.data.id).toBe(r1.value.data.id)
      }

      const conflict = await lead1.client.command('createTask', { ...payload, title: 'Different title' })
      expect(!conflict.ok && conflict.error.code).toBe('CONFLICT')

      // Different caller using same requestId gets its own task (namespace isolation).
      const otherCaller = await lead2.client.command('createTask', { ...payload, title: 'Lead 2 task' })
      expect(otherCaller.ok).toBe(true)
      if (r1.ok && otherCaller.ok) {
        expect(otherCaller.value.data.id).not.toBe(r1.value.data.id)
        expect(otherCaller.value.data.requester).toBe('lead-2')
      }
    } finally {
      h.close()
    }
  })

  it('security: delegate refuses self-grants and capabilities the delegator lacks; unauthorized getSessionLease returns null', async () => {
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const limitedDelegator = h.openClient('limited-1', {
        allowedActions: [COORDINATION_ACTIONS.taskDelegate, COORDINATION_ACTIONS.taskRead],
      })
      const outsider = h.openClient('outsider-1', { isTeamMember: false })

      const created = await lead.client.command('createTask', {
        requestId: asRequestId('sec-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Sensitive task',
        goal: 'Test delegation bounds',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const taskId = created.value.data.id

      const futureExpiry = new Date(Date.now() + 3600_000).toISOString() as IsoTimestamp
      // Limited delegator cannot mint complete/cancel for itself.
      const selfEsc = await limitedDelegator.client.command('delegate', {
        requestId: asRequestId('sec-self-grant'),
        taskId,
        participantId: 'limited-1' as ParticipantId,
        grantExpiresAt: futureExpiry,
        grantCapabilities: [COORDINATION_ACTIONS.taskComplete, COORDINATION_ACTIONS.taskCancel],
      })
      expect(!selfEsc.ok && selfEsc.error.code).toBe('FORBIDDEN')

      // Limited delegator also cannot mint a capability it lacks for another participant.
      const widerGrant = await limitedDelegator.client.command('delegate', {
        requestId: asRequestId('sec-wider-grant'),
        taskId,
        participantId: 'outsider-1' as ParticipantId,
        grantExpiresAt: futureExpiry,
        grantCapabilities: [COORDINATION_ACTIONS.taskComplete],
      })
      expect(!widerGrant.ok && widerGrant.error.code).toBe('FORBIDDEN')
      expect(h.grants.size).toBe(0)

      // Active lease is visible to authorized team member, hidden (null) from outsider.
      const claimed = await lead.client.command('claimAssignment', {
        requestId: asRequestId('sec-claim'),
        taskId,
      })
      expect(claimed.ok).toBe(true)
      if (!claimed.ok) return
      await lead.client.command('startRun', {
        requestId: asRequestId('sec-start'),
        assignmentId: claimed.value.data.id,
        sessionRef: SESS_A,
        maxAttempts: 1,
        reason: 'lease visibility check',
      })
      const leadLease = await lead.client.query('getSessionLease', { sessionRef: SESS_A })
      expect(leadLease.ok && leadLease.value?.sessionRef.id).toBe(SESS_A.id)
      const outsiderLease = await outsider.client.query('getSessionLease', { sessionRef: SESS_A })
      expect(outsiderLease.ok && outsiderLease.value).toBeNull()
    } finally {
      h.close()
    }
  })

  it('regression: snapshots mutable command input before async authorize so caller mutation cannot redirect target', async () => {
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const t1 = await lead.client.command('createTask', {
        requestId: asRequestId('snap-t1'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Authorized task',
        goal: 'Stay target of claim',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      const t2 = await lead.client.command('createTask', {
        requestId: asRequestId('snap-t2'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Other task',
        goal: 'Must not be claimed via mutation',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(t1.ok && t2.ok).toBe(true)
      if (!t1.ok || !t2.ok) return

      let releaseAuth!: () => void
      const authGate = new Promise<void>((resolve) => {
        releaseAuth = resolve
      })
      let authEntered!: () => void
      const authEnteredPromise = new Promise<void>((resolve) => {
        authEntered = resolve
      })
      const principal: AccessPrincipalV1 = {
        subject: {
          kind: 'participant',
          participantId: 'worker-snap' as ParticipantId,
          endpointRef: 'ep:worker-snap' as never,
          bindingId: 'bind:worker-snap' as never,
          epoch: 1,
          ingressId: 'test-ingress' as never,
        },
        namespace: 'ns:worker-snap' as IdentityNamespace,
        check: () => ok(undefined),
        authorize: async () => {
          authEntered()
          await authGate
          return ok(undefined)
        },
        onInvalidated: () => () => {},
      }
      const workerClient = h.runtime.viewProvider.open(principal)
      const mutableInput = {
        requestId: asRequestId('snap-claim'),
        taskId: t1.value.data.id,
      }
      const pending = workerClient.command('claimAssignment', mutableInput)
      await authEnteredPromise
      // Mutate caller object while authorize() is suspended.
      mutableInput.taskId = t2.value.data.id
      releaseAuth()
      const res = await pending
      expect(res.ok).toBe(true)
      if (!res.ok) return
      expect(res.value.data.taskId).toBe(t1.value.data.id)
      const t2Assignments = await lead.client.query('listAssignments', { taskId: t2.value.data.id })
      expect(t2Assignments.ok && t2Assignments.value.items.length).toBe(0)
    } finally {
      h.close()
    }
  })

  it('regression: rejects non-canonical SessionRef id so callers cannot forge a second lease for the same session', async () => {
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const created = await lead.client.command('createTask', {
        requestId: asRequestId('canon-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Canonical SessionRef check',
        goal: 'Reject mismatched SessionRef.id',
        mode: 'collaborative',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const a1 = await lead.client.command('claimAssignment', {
        requestId: asRequestId('canon-claim'),
        taskId: created.value.data.id,
      })
      expect(a1.ok).toBe(true)
      if (!a1.ok) return

      const forgedSessionRef = {
        id: makeSessionRef(asProviderInstanceId('claude:local'), asNativeSessionId('other-native')).id,
        providerInstanceId: SESS_A.providerInstanceId,
        nativeId: SESS_A.nativeId,
      }
      const started = await lead.client.command('startRun', {
        requestId: asRequestId('canon-start'),
        assignmentId: a1.value.data.id,
        sessionRef: forgedSessionRef,
        maxAttempts: 1,
        reason: 'forged session id',
      })
      expect(!started.ok && started.error.code).toBe('INVALID')
      const leaseQuery = await lead.client.query('getSessionLease', { sessionRef: forgedSessionRef })
      expect(!leaseQuery.ok && leaseQuery.error.code).toBe('INVALID')
    } finally {
      h.close()
    }
  })

  it('regression: recordAttemptOutcome rejects late outcomes on superseded or restart-fenced in-doubt attempts', async () => {
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const created = await lead.client.command('createTask', {
        requestId: asRequestId('late-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Late attempt outcome guard',
        goal: 'Reject stale and fenced attempt outcomes',
        mode: 'collaborative',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const a1 = await lead.client.command('claimAssignment', {
        requestId: asRequestId('late-claim-1'),
        taskId: created.value.data.id,
      })
      expect(a1.ok).toBe(true)
      if (!a1.ok) return

      // Case 1: fail attempt 1, start attempt 2, then try to report late completion on attempt 1.
      const run1 = await lead.client.command('startRun', {
        requestId: asRequestId('late-run-1'),
        assignmentId: a1.value.data.id,
        sessionRef: SESS_A,
        maxAttempts: 2,
        reason: 'first run',
      })
      expect(run1.ok).toBe(true)
      if (!run1.ok) return
      const fail1 = await lead.client.command('recordAttemptOutcome', {
        requestId: asRequestId('late-fail-1'),
        attemptId: run1.value.data.attempt.id,
        state: 'failed',
        reason: 'transient error',
      })
      expect(fail1.ok).toBe(true)
      const retry = await lead.client.command('retryAttempt', {
        requestId: asRequestId('late-retry-2'),
        runId: run1.value.data.run.id,
        reason: 'retry after failure',
        evidence: { kind: 'log', summary: 'attempt 1 failed' },
      })
      expect(retry.ok).toBe(true)
      if (!retry.ok) return

      const lateAttempt1 = await lead.client.command('recordAttemptOutcome', {
        requestId: asRequestId('late-stale-1'),
        attemptId: run1.value.data.attempt.id,
        state: 'completed',
        reason: 'stale completion',
      })
      expect(!lateAttempt1.ok && lateAttempt1.error.code).toBe('CONFLICT')
      const leaseAfterStale = await lead.client.query('getSessionLease', { sessionRef: SESS_A })
      expect(leaseAfterStale.ok && leaseAfterStale.value?.attemptId).toBe(retry.value.data.attempt.id)

      // Case 2: restart fences attempt 2 into in-doubt; late outcome must not overwrite in-doubt.
      const reconciled = h.repository.reconcileAfterRestart({
        activeProviderGenerations: { 'claude:local': 2 },
      })
      expect(reconciled.inDoubtAttemptIds).toContain(retry.value.data.attempt.id)

      const lateFenced = await lead.client.command('recordAttemptOutcome', {
        requestId: asRequestId('late-fenced-2'),
        attemptId: retry.value.data.attempt.id,
        state: 'failed',
        reason: 'late error after restart fence',
      })
      expect(!lateFenced.ok && lateFenced.error.code).toBe('CONFLICT')

      const blindRetry = await lead.client.command('retryAttempt', {
        requestId: asRequestId('late-blind-retry'),
        runId: run1.value.data.run.id,
        reason: 'must stay blocked by in-doubt',
        evidence: { kind: 'note', summary: 'none' },
      })
      expect(!blindRetry.ok && blindRetry.error.code).toBe('IN_DOUBT')
    } finally {
      h.close()
    }
  })

  it('regression: concurrent identical delegate calls single-flight issueTaskGrant and never strand grants', async () => {
    const db = openCoordinationDb(':memory:')
    let grantCalls = 0
    let releaseGrant!: () => void
    const grantGate = new Promise<void>((resolve) => {
      releaseGrant = resolve
    })
    let grantEntered!: () => void
    const grantEnteredPromise = new Promise<void>((resolve) => {
      grantEntered = resolve
    })
    const repository = new CoordinationRepository(db)
    const runtime = createCoordinationRuntime({
      repository,
      issueTaskGrant: async () => {
        grantCalls += 1
        grantEntered()
        await grantGate
        return `grant_sf_${grantCalls}` as GrantId
      },
      revokeTaskGrant: async () => {},
    })
    try {
      const principal: AccessPrincipalV1 = {
        subject: {
          kind: 'participant',
          participantId: 'lead-sf' as ParticipantId,
          endpointRef: 'ep:lead-sf' as never,
          bindingId: 'bind:lead-sf' as never,
          epoch: 1,
          ingressId: 'test-ingress' as never,
        },
        namespace: 'ns:lead-sf' as IdentityNamespace,
        check: () => ok(undefined),
        authorize: async () => ok(undefined),
        onInvalidated: () => () => {},
      }
      const client = runtime.viewProvider.open(principal)
      const created = await client.command('createTask', {
        requestId: asRequestId('sf-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Single-flight delegate',
        goal: 'Prevent duplicate grant minting',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return

      const delegateInput = {
        requestId: asRequestId('sf-del'),
        taskId: created.value.data.id,
        participantId: 'ext-sf' as ParticipantId,
        grantExpiresAt: new Date(Date.now() + 3600_000).toISOString() as IsoTimestamp,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      }
      const p1 = client.command('delegate', delegateInput)
      await grantEnteredPromise
      const p2 = client.command('delegate', delegateInput)
      const pConflict = client.command('delegate', {
        ...delegateInput,
        participantId: 'ext-other' as ParticipantId,
      })
      releaseGrant()
      const [r1, r2, rConflict] = await Promise.all([p1, p2, pConflict])
      expect(grantCalls).toBe(1)
      expect(r1.ok && r2.ok).toBe(true)
      if (r1.ok && r2.ok) {
        expect(r1.value.replayed).toBe(false)
        expect(r2.value.replayed).toBe(true)
        expect(r2.value.data.grantId).toBe(r1.value.data.grantId)
      }
      expect(!rConflict.ok && rConflict.error.code).toBe('CONFLICT')
    } finally {
      runtime.dispose()
      db.close()
    }
  })

  it('regression: processOutboxOnce leaves rows pending when handlers are missing and prevents duplicate concurrent dispatch', async () => {
    const db = openCoordinationDb(':memory:')
    const repository = new CoordinationRepository(db)
    let deliveryCount = 0
    let releaseDelivery!: () => void
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve
    })
    let deliveryEntered!: () => void
    const deliveryEnteredPromise = new Promise<void>((resolve) => {
      deliveryEntered = resolve
    })
    const runtimeWithDelivery = createCoordinationRuntime({
      repository,
      deliverTaskReport: async () => {
        deliveryCount += 1
        deliveryEntered()
        await deliveryGate
      },
    })
    const runtimeWithoutDelivery = createCoordinationRuntime({ repository })
    try {
      const principal: AccessPrincipalV1 = {
        subject: {
          kind: 'participant',
          participantId: 'lead-outbox' as ParticipantId,
          endpointRef: 'ep:lead-outbox' as never,
          bindingId: 'bind:lead-outbox' as never,
          epoch: 1,
          ingressId: 'test-ingress' as never,
        },
        namespace: 'ns:lead-outbox' as IdentityNamespace,
        check: () => ok(undefined),
        authorize: async () => ok(undefined),
        onInvalidated: () => () => {},
      }
      const client = runtimeWithDelivery.viewProvider.open(principal)
      const created = await client.command('createTask', {
        requestId: asRequestId('ob-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Outbox durability check',
        goal: 'Keep pending without handler and deduplicate concurrent drain',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
        reportRoutes: ['director-1' as ParticipantId],
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const submitted = await client.command('submitReport', {
        requestId: asRequestId('ob-report'),
        taskId: created.value.data.id,
        summary: 'Queued for delivery',
        evidence: { kind: 'summary', summary: 'queued report' },
      })
      expect(submitted.ok && submitted.value.data.deliveryStatus).toBe('queued')

      // Without deliverTaskReport hook, processOutboxOnce must return idle and leave row pending.
      expect(await runtimeWithoutDelivery.processOutboxOnce()).toBe('idle')
      expect(repository.listPendingOutbox()).toHaveLength(1)
      const stillQueued = await client.query('listReports', { taskId: created.value.data.id })
      expect(stillQueued.ok && stillQueued.value.items[0]?.deliveryStatus).toBe('queued')

      // With deliverTaskReport hook held, concurrent processOutboxOnce calls must dispatch exactly once.
      const d1 = runtimeWithDelivery.processOutboxOnce()
      await deliveryEnteredPromise
      const d2 = runtimeWithDelivery.processOutboxOnce()
      releaseDelivery()
      const [res1, res2] = await Promise.all([d1, d2])
      expect(deliveryCount).toBe(1)
      expect([res1, res2].toSorted()).toEqual(['idle', 'processed'])
      expect(repository.listPendingOutbox()).toHaveLength(0)
      const delivered = await client.query('listReports', { taskId: created.value.data.id })
      expect(delivered.ok && delivered.value.items[0]?.deliveryStatus).toBe('delivered')
    } finally {
      runtimeWithoutDelivery.dispose()
      runtimeWithDelivery.dispose()
      db.close()
    }
  })

  it('regression: delegate requires revokeTaskGrant before issuance and persists durable grant.revoke outbox on failed compensation', async () => {
    const db = openCoordinationDb(':memory:')
    const repository = new CoordinationRepository(db)
    let issuedCount = 0
    const principal: AccessPrincipalV1 = {
      subject: {
        kind: 'participant',
        participantId: 'lead-comp' as ParticipantId,
        endpointRef: 'ep:lead-comp' as never,
        bindingId: 'bind:lead-comp' as never,
        epoch: 1,
        ingressId: 'test-ingress' as never,
      },
      namespace: 'ns:lead-comp' as IdentityNamespace,
      check: () => ok(undefined),
      authorize: async () => ok(undefined),
      onInvalidated: () => () => {},
    }

    // Part A: without revokeTaskGrant, delegate refuses to issue a grant (fail closed).
    const noRevokeRuntime = createCoordinationRuntime({
      repository,
      issueTaskGrant: async () => {
        issuedCount += 1
        return `grant_no_revoke_${issuedCount}` as GrantId
      },
    })
    try {
      const client = noRevokeRuntime.viewProvider.open(principal)
      const created = await client.command('createTask', {
        requestId: asRequestId('comp-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Compensation durability task',
        goal: 'Never strand grants',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const taskId = created.value.data.id

      const refused = await client.command('delegate', {
        requestId: asRequestId('comp-del-no-revoker'),
        taskId,
        participantId: 'ext-comp' as ParticipantId,
        grantExpiresAt: new Date(Date.now() + 3600_000).toISOString() as IsoTimestamp,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      })
      expect(!refused.ok && refused.error.code).toBe('UNAVAILABLE')
      expect(issuedCount).toBe(0)

      // Part B: DB insert fails + immediate revoke throws -> durable grant.revoke outbox row retained
      // AND failed ledger outcome persisted so retrying the same requestId (before or after drain)
      // with an idempotent issuer cannot commit an assignment referencing the compensated grant.
      db.exec(`CREATE TRIGGER abort_assignment_insert BEFORE INSERT ON assignments
               BEGIN SELECT RAISE(ABORT, 'simulated assignment insert failure'); END;`)
      let failRevoke = true
      const issuedByKey = new Map<string, GrantId>()
      const revokedGrants = new Set<GrantId>()
      const compRuntime = createCoordinationRuntime({
        repository,
        issueTaskGrant: async ({ idempotencyKey }) => {
          const prev = issuedByKey.get(idempotencyKey)
          if (prev) return prev
          issuedCount += 1
          const id = `grant_comp_${issuedCount}` as GrantId
          issuedByKey.set(idempotencyKey, id)
          return id
        },
        revokeTaskGrant: async ({ grantId }) => {
          if (failRevoke) throw new Error('temporary org outage')
          revokedGrants.add(grantId)
        },
      })
      try {
        const compClient = compRuntime.viewProvider.open(principal)
        const futureExp = new Date(Date.now() + 3600_000).toISOString() as IsoTimestamp
        const failedInput = {
          requestId: asRequestId('comp-del-abort'),
          taskId,
          participantId: 'ext-comp' as ParticipantId,
          grantExpiresAt: futureExp,
          grantCapabilities: [COORDINATION_ACTIONS.taskRead],
        }
        const failedDel = await compClient.command('delegate', failedInput)
        expect(!failedDel.ok && failedDel.error.code).toBe('UNAVAILABLE')
        expect(issuedCount).toBe(1)
        const pending = repository.listPendingOutbox()
        expect(pending).toHaveLength(1)
        expect(pending[0]?.kind).toBe('grant.revoke')
        expect(pending[0]?.payload['grantId']).toBe('grant_comp_1')

        // Remove trigger and restore revoker; retrying the SAME requestId BEFORE draining must still fail.
        db.exec('DROP TRIGGER abort_assignment_insert;')
        failRevoke = false
        const retryBeforeDrain = await compClient.command('delegate', failedInput)
        expect(!retryBeforeDrain.ok && retryBeforeDrain.error.code).toBe('UNAVAILABLE')
        expect(repository.listAssignments({ taskId }).items).toHaveLength(0)

        // Drain outbox -> grant_comp_1 revoked; retrying SAME requestId AFTER draining must also fail.
        expect(await compRuntime.processOutboxOnce()).toBe('processed')
        expect([...revokedGrants]).toEqual(['grant_comp_1'])
        expect(repository.listPendingOutbox()).toHaveLength(0)

        const retryAfterDrain = await compClient.command('delegate', failedInput)
        expect(!retryAfterDrain.ok && retryAfterDrain.error.code).toBe('UNAVAILABLE')
        expect(repository.listAssignments({ taskId }).items).toHaveLength(0)

        // A retry with a FRESH requestId issues a new active grant (grant_comp_2) that is NOT revoked.
        const freshDel = await compClient.command('delegate', {
          ...failedInput,
          requestId: asRequestId('comp-del-fresh'),
        })
        expect(freshDel.ok).toBe(true)
        if (freshDel.ok) {
          expect(freshDel.value.data.grantId).toBe('grant_comp_2')
          expect(revokedGrants.has(freshDel.value.data.grantId!)).toBe(false)
        }
      } finally {
        compRuntime.dispose()
      }
    } finally {
      noRevokeRuntime.dispose()
      db.close()
    }
  })

  it('regression: null or non-object command and query inputs return ResultV1 INVALID without throwing', async () => {
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const rStart = await lead.client.command('startRun', null as never)
      const rDel = await lead.client.command('delegate', null as never)
      const rClaim = await lead.client.command('claimAssignment', null as never)
      const rLease = await lead.client.query('getSessionLease', null as never)
      expect(!rStart.ok && rStart.error.code).toBe('INVALID')
      expect(!rDel.ok && rDel.error.code).toBe('INVALID')
      expect(!rClaim.ok && rClaim.error.code).toBe('INVALID')
      expect(!rLease.ok && rLease.error.code).toBe('INVALID')
    } finally {
      h.close()
    }
  })

  it('regression: recordAttemptOutcome rejects state running with INVALID and keeps the active lease intact', async () => {
    const h = makeTestHarness()
    try {
      const lead = h.openClient('lead-1')
      const created = await lead.client.command('createTask', {
        requestId: asRequestId('runstate-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Outcome state validation',
        goal: 'Reject non-terminal running state',
        mode: 'collaborative',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const a1 = await lead.client.command('claimAssignment', {
        requestId: asRequestId('runstate-claim-1'),
        taskId: created.value.data.id,
      })
      const a2 = await lead.client.command('claimAssignment', {
        requestId: asRequestId('runstate-claim-2'),
        taskId: created.value.data.id,
      })
      expect(a1.ok && a2.ok).toBe(true)
      if (!a1.ok || !a2.ok) return
      const run1 = await lead.client.command('startRun', {
        requestId: asRequestId('runstate-start-1'),
        assignmentId: a1.value.data.id,
        sessionRef: SESS_A,
        maxAttempts: 2,
        reason: 'active run',
      })
      expect(run1.ok).toBe(true)
      if (!run1.ok) return

      const invalidOutcome = await lead.client.command('recordAttemptOutcome', {
        requestId: asRequestId('runstate-bad-outcome'),
        attemptId: run1.value.data.attempt.id,
        state: 'running' as never,
        reason: 'illegal outcome state',
      })
      expect(!invalidOutcome.ok && invalidOutcome.error.code).toBe('INVALID')

      // Original active lease must still be held so no second run can lease SESS_A.
      const lease = await lead.client.query('getSessionLease', { sessionRef: SESS_A })
      expect(lease.ok && lease.value?.attemptId).toBe(run1.value.data.attempt.id)
      const dupRun = await lead.client.command('startRun', {
        requestId: asRequestId('runstate-start-2'),
        assignmentId: a2.value.data.id,
        sessionRef: SESS_A,
        maxAttempts: 1,
        reason: 'must conflict with intact lease',
      })
      expect(!dupRun.ok && dupRun.error.code).toBe('CONFLICT')
    } finally {
      h.close()
    }
  })

  it('regression: crash/reopen while delegate compensation revoke is in-flight preserves failed ledger and pending outbox', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-coord-crash-'))
    const dbPath = join(dir, 'coordination.sqlite')
    const issuedByKey = new Map<string, GrantId>()
    const revokedGrants = new Set<GrantId>()
    let issuedSeq = 0
    const principal: AccessPrincipalV1 = {
      subject: {
        kind: 'participant',
        participantId: 'lead-crash' as ParticipantId,
        endpointRef: 'ep:lead-crash' as never,
        bindingId: 'bind:lead-crash' as never,
        epoch: 1,
        ingressId: 'test-ingress' as never,
      },
      namespace: 'ns:lead-crash' as IdentityNamespace,
      check: () => ok(undefined),
      authorize: async () => ok(undefined),
      onInvalidated: () => () => {},
    }

    let revokeStarted!: () => void
    const revokeStartedPromise = new Promise<void>((resolve) => {
      revokeStarted = resolve
    })
    let releaseRevoke!: () => void
    const revokeHold = new Promise<void>((resolve) => {
      releaseRevoke = resolve
    })

    const db1 = openCoordinationDb(dbPath)
    const repo1 = new CoordinationRepository(db1)
    const rt1 = createCoordinationRuntime({
      repository: repo1,
      issueTaskGrant: async ({ idempotencyKey }) => {
        const prev = issuedByKey.get(idempotencyKey)
        if (prev) return prev
        issuedSeq += 1
        const id = `grant_crash_${issuedSeq}` as GrantId
        issuedByKey.set(idempotencyKey, id)
        return id
      },
      revokeTaskGrant: async ({ grantId }) => {
        revokedGrants.add(grantId)
        revokeStarted()
        await revokeHold
      },
    })

    try {
      const client1 = rt1.viewProvider.open(principal)
      const created = await client1.command('createTask', {
        requestId: asRequestId('crash-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Crash-boundary delegation',
        goal: 'Persist failure before awaiting external revoke',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const taskId = created.value.data.id

      // Install TEMP trigger so assignment INSERT aborts only in this connection.
      db1.exec(`CREATE TEMP TRIGGER abort_assignment_crash BEFORE INSERT ON assignments
                BEGIN SELECT RAISE(ABORT, 'simulated insert abort'); END;`)
      const delInput = {
        requestId: asRequestId('crash-del-1'),
        taskId,
        participantId: 'ext-crash' as ParticipantId,
        grantExpiresAt: new Date(Date.now() + 3600_000).toISOString() as IsoTimestamp,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      }

      const inFlight = client1.command('delegate', delInput)
      await revokeStartedPromise

      // Simulate hard restart while revokeTaskGrant is held: dispose and close DB before revoke settles.
      rt1.dispose()
      db1.close()
      releaseRevoke()
      await inFlight.catch(() => undefined)

      // Reopen file-backed DB (TEMP trigger is gone): failed ledger + pending outbox MUST be durable.
      const db2 = openCoordinationDb(dbPath)
      const repo2 = new CoordinationRepository(db2)
      const rt2 = createCoordinationRuntime({
        repository: repo2,
        issueTaskGrant: async ({ idempotencyKey }) => {
          const prev = issuedByKey.get(idempotencyKey)
          if (prev) return prev
          issuedSeq += 1
          const id = `grant_crash_${issuedSeq}` as GrantId
          issuedByKey.set(idempotencyKey, id)
          return id
        },
        revokeTaskGrant: async ({ grantId }) => {
          revokedGrants.add(grantId)
        },
      })
      try {
        expect(repo2.listPendingOutbox()).toHaveLength(1)
        const client2 = rt2.viewProvider.open(principal)
        const retrySame = await client2.command('delegate', delInput)
        expect(!retrySame.ok && retrySame.error.code).toBe('UNAVAILABLE')
        expect(repo2.listAssignments({ taskId }).items).toHaveLength(0)

        // Draining outbox completes the pending cleanup row cleanly.
        expect(await rt2.processOutboxOnce()).toBe('processed')
        expect(repo2.listPendingOutbox()).toHaveLength(0)
        expect(revokedGrants.has('grant_crash_1' as GrantId)).toBe(true)
      } finally {
        rt2.dispose()
        db2.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('regression: writer contention before or during grant issuance never strands or reuses a revoked grant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-coord-lock-'))
    const dbPath = join(dir, 'coordination.sqlite')
    const issuedByKey = new Map<string, GrantId>()
    const revokedGrants = new Set<GrantId>()
    let issuedSeq = 0
    const principal: AccessPrincipalV1 = {
      subject: {
        kind: 'participant',
        participantId: 'lead-lock' as ParticipantId,
        endpointRef: 'ep:lead-lock' as never,
        bindingId: 'bind:lead-lock' as never,
        epoch: 1,
        ingressId: 'test-ingress' as never,
      },
      namespace: 'ns:lead-lock' as IdentityNamespace,
      check: () => ok(undefined),
      authorize: async () => ok(undefined),
      onInvalidated: () => () => {},
    }

    const db1 = openCoordinationDb(dbPath)
    const db2 = openCoordinationDb(dbPath)
    db1.exec('PRAGMA busy_timeout = 10;')
    const repo = new CoordinationRepository(db1)
    let lockInsideIssuer = false
    const rt = createCoordinationRuntime({
      repository: repo,
      issueTaskGrant: async ({ idempotencyKey }) => {
        if (lockInsideIssuer) {
          db2.exec('BEGIN IMMEDIATE;')
        }
        const prev = issuedByKey.get(idempotencyKey)
        if (prev) return prev
        issuedSeq += 1
        const id = `grant_lock_${issuedSeq}` as GrantId
        issuedByKey.set(idempotencyKey, id)
        return id
      },
      revokeTaskGrant: async ({ grantId }) => {
        revokedGrants.add(grantId)
      },
    })

    try {
      const client = rt.viewProvider.open(principal)
      const created = await client.command('createTask', {
        requestId: asRequestId('lock-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Writer contention delegation',
        goal: 'Reserve before grant issuance',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return
      const taskId = created.value.data.id
      const futureExp = new Date(Date.now() + 3600_000).toISOString() as IsoTimestamp

      // Case 1: writer contention BEFORE issuance -> reservation fails, issuer is NOT called.
      db2.exec('BEGIN IMMEDIATE;')
      const resBefore = await client.command('delegate', {
        requestId: asRequestId('lock-before'),
        taskId,
        participantId: 'ext-lock' as ParticipantId,
        grantExpiresAt: futureExp,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      })
      db2.exec('ROLLBACK;')
      expect(!resBefore.ok && resBefore.error.code).toBe('UNAVAILABLE')
      expect(issuedSeq).toBe(0)

      // Case 2: writer contention INSIDE issueTaskGrant -> reservation is already durable,
      // both commit and recordFailedCommand time out, revokeTaskGrant revokes grant_lock_1,
      // and retrying the identical requestId after rollback is blocked (IN_DOUBT).
      lockInsideIssuer = true
      const insideInput = {
        requestId: asRequestId('lock-inside'),
        taskId,
        participantId: 'ext-lock' as ParticipantId,
        grantExpiresAt: futureExp,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      }
      const resInside = await client.command('delegate', insideInput)
      lockInsideIssuer = false
      db2.exec('ROLLBACK;')
      expect(!resInside.ok && resInside.error.code).toBe('UNAVAILABLE')
      expect(issuedSeq).toBe(1)
      expect(revokedGrants.has('grant_lock_1' as GrantId)).toBe(true)

      // Retrying the identical requestId MUST NOT commit an assignment with revoked grant_lock_1.
      const replaySame = await client.command('delegate', insideInput)
      expect(!replaySame.ok && replaySame.error.code).toBe('IN_DOUBT')
      expect(repo.listAssignments({ taskId }).items).toHaveLength(0)

      // Retrying with a fresh requestId succeeds with a new active grant (grant_lock_2).
      const fresh = await client.command('delegate', {
        ...insideInput,
        requestId: asRequestId('lock-fresh'),
      })
      expect(fresh.ok).toBe(true)
      if (fresh.ok) {
        expect(fresh.value.data.grantId).toBe('grant_lock_2')
        expect(revokedGrants.has(fresh.value.data.grantId!)).toBe(false)
      }
    } finally {
      rt.dispose()
      db2.close()
      db1.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('regression: throwing onEvents publisher after commit does not overwrite receipt or revoke committed grant', async () => {
    const db = openCoordinationDb(':memory:')
    let revokeCalls = 0
    let eventBatchCount = 0
    const repository = new CoordinationRepository(db, () => {
      eventBatchCount += 1
      // Allow task.created (batch 1), throw on assignment.delegated (batch 2).
      if (eventBatchCount >= 2) throw new Error('downstream event publisher failure')
    })
    const rt = createCoordinationRuntime({
      repository,
      issueTaskGrant: async () => 'grant_pub_1' as GrantId,
      revokeTaskGrant: async () => {
        revokeCalls += 1
      },
    })
    try {
      const principal: AccessPrincipalV1 = {
        subject: {
          kind: 'participant',
          participantId: 'lead-pub' as ParticipantId,
          endpointRef: 'ep:lead-pub' as never,
          bindingId: 'bind:lead-pub' as never,
          epoch: 1,
          ingressId: 'test-ingress' as never,
        },
        namespace: 'ns:lead-pub' as IdentityNamespace,
        check: () => ok(undefined),
        authorize: async () => ok(undefined),
        onInvalidated: () => () => {},
      }
      const client = rt.viewProvider.open(principal)
      const created = await client.command('createTask', {
        requestId: asRequestId('pub-create'),
        scopeId: 'scope-a' as ScopeId,
        title: 'Post-commit publisher isolation',
        goal: 'Committed grant must never be revoked on event publish throw',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(created.ok).toBe(true)
      if (!created.ok) return

      const delInput = {
        requestId: asRequestId('pub-del-1'),
        taskId: created.value.data.id,
        participantId: 'ext-pub' as ParticipantId,
        grantExpiresAt: new Date(Date.now() + 3600_000).toISOString() as IsoTimestamp,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      }
      const delegated = await client.command('delegate', delInput)
      expect(delegated.ok).toBe(true)
      if (!delegated.ok) return
      expect(delegated.value.data.grantId).toBe('grant_pub_1')
      expect(revokeCalls).toBe(0)
      expect(repository.listPendingOutbox()).toHaveLength(0)

      // Replay returns the original committed assignment, never a stored failure.
      const replay = await client.command('delegate', delInput)
      expect(replay.ok).toBe(true)
      if (replay.ok) {
        expect(replay.value.replayed).toBe(true)
        expect(replay.value.data.id).toBe(delegated.value.data.id)
        expect(replay.value.data.grantId).toBe('grant_pub_1')
      }
      expect(revokeCalls).toBe(0)
    } finally {
      rt.dispose()
      db.close()
    }
  })
})
