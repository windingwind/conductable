/**
 * Wave-2 scenario driver E03 (`R04`; `TASK-01`, `TASK-02`, `TASK-03`; spec pp.27, 36; ADR-0010):
 * End-to-end deterministic composition of real `@conductable/coordination`, `@conductable/organization`,
 * `@conductable/messaging`, and `@conductable/session` (zero mocks of any package under test).
 *
 * Verifies:
 * - TASK-01: turn completion never closes a task; explicit completion requires evidence + revision CAS
 * - TASK-02: atomic CAS exclusive claim (single winner) and per-session active execution lease
 * - TASK-03: cross-team task-scoped grant via real `@conductable/organization` (`grantCapability`),
 *   bounded retry + `in-doubt` blocking blind retry, independent report routing via
 *   `organization.resolveReportRecipients` + `@conductable/messaging` delivery without mutating org
 *   lineage, synchronous terminal-state grant fence via `AuthorityPolicyV1` while outbox is paused,
 *   durable outbox grant revocation (`revokeGrant`), and restart lease fencing.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import { asRequestId, toIsoTimestamp, type IsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import {
  COORDINATION_ACTIONS,
  asReportingPolicyId,
  type TaskId,
} from '../../../packages/api-v1/src/coordination/index.js'
import type {
  GrantId,
  OrganizationEditV1,
  ParticipantId,
  ScopeId,
} from '../../../packages/api-v1/src/organization/index.js'
import {
  CoordinationRepository,
  createCoordinationRuntime,
  openCoordinationDb,
} from '../../../packages/coordination/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import { writeProbeEvidence, type ProbeEvidenceManifest } from '../../probes/support/evidence.js'
import { composeM2Stack, createE2eFakeProvider, makeE2eTempDir, unwrapOk } from '../support/compose.js'

const E03_COMMAND = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e03-coordination.test.ts'

describe('Wave-2 scenario E03 (fake tier): cross-team coordination, reporting, and grant fencing', () => {
  it('runs TASK-01, TASK-02, TASK-03, independent reporting, terminal grant fence, and restart fencing across real packages', async () => {
    const boot = await composeM2Stack({ dirPrefix: 'l3-w2-e03', messaging: { retryDelayMs: 0 } })
    const evidenceRoot = makeE2eTempDir('l3-w2-e03-evidence')
    const coordDbDir = makeE2eTempDir('l3-w2-e03-coord-db')
    const coordDbPath = join(coordDbDir, 'coordination.sqlite')
    const coordDb = openCoordinationDb(coordDbPath)
    const trace: Record<string, unknown>[] = []
    const logs: string[] = []

    const claude = createE2eFakeProvider({ id: 'claude:e03', harness: 'claude', clock: boot.clock })
    const codex = createE2eFakeProvider({ id: 'codex:e03', harness: 'codex', clock: boot.clock })

    const scopeA = 'scope-team-a' as ScopeId
    const scopeB = 'scope-team-b' as ScopeId
    const pLead = 'p_e03_lead' as ParticipantId
    const pWorker1 = 'p_e03_worker1' as ParticipantId
    const pWorker2 = 'p_e03_worker2' as ParticipantId
    const pDirector = 'p_e03_director' as ParticipantId
    const pExt = 'p_e03_ext' as ParticipantId

    const issuedGrantIds = new Map<GrantId, readonly GrantId[]>()
    const deliveredReports: Array<{ reportId: string; recipients: readonly ParticipantId[] }> = []

    let coordRuntime: ReturnType<typeof createCoordinationRuntime> | undefined
    let unregPolicy: (() => void) | undefined
    let unregView: (() => void) | undefined

    try {
      await boot.registerProvider(claude.provider)
      await boot.registerProvider(codex.provider)
      await boot.session.reconcileProvider(claude.providerId)
      await boot.session.reconcileProvider(codex.providerId)

      const owner = await boot.authenticateOwner()

      // Seed real organization hierarchy: Team A, Team B, independent reporting route to pDirector.
      const teamCaps = Object.values(COORDINATION_ACTIONS)
      const seedChanges: OrganizationEditV1[] = [
        { kind: 'createScope', id: scopeA, name: 'Team A', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'createScope', id: scopeB, name: 'Team B', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'createParticipant', id: pLead, participantKind: 'agent', name: 'Lead A' },
        { kind: 'createParticipant', id: pWorker1, participantKind: 'agent', name: 'Worker A1' },
        { kind: 'createParticipant', id: pWorker2, participantKind: 'agent', name: 'Worker A2' },
        { kind: 'createParticipant', id: pDirector, participantKind: 'human', name: 'Director A' },
        { kind: 'createParticipant', id: pExt, participantKind: 'agent', name: 'External B' },
        { kind: 'addMember', memberId: pLead, scopeId: scopeA },
        { kind: 'addMember', memberId: pWorker1, scopeId: scopeA },
        { kind: 'addMember', memberId: pWorker2, scopeId: scopeA },
        { kind: 'addMember', memberId: pDirector, scopeId: scopeA },
        { kind: 'addMember', memberId: pExt, scopeId: scopeB },
        { kind: 'setManager', memberId: pWorker1, managerId: pLead, scopeId: scopeA },
        { kind: 'addReportRoute', from: pLead, to: pDirector, scopeId: scopeA },
        { kind: 'grantCapability', principalId: pLead, capability: 'organization.commit', scopeId: scopeA },
        { kind: 'grantCapability', principalId: pLead, capability: 'organization.delegateGrant', scopeId: scopeA },
        { kind: 'grantCapability', principalId: pLead, capability: 'organization.grant.revoke', scopeId: scopeA },
        { kind: 'grantCapability', principalId: pLead, capability: 'messaging.send', scopeId: scopeA },
        { kind: 'grantCapability', principalId: pDirector, capability: 'messaging.receive', scopeId: scopeA },
        { kind: 'grantCapability', principalId: pDirector, capability: 'messaging.read', scopeId: scopeA },
        { kind: 'grantCapability', principalId: pDirector, capability: COORDINATION_ACTIONS.taskRead, scopeId: scopeA },
        ...teamCaps.map(
          (cap): OrganizationEditV1 => ({
            kind: 'grantCapability',
            principalId: pLead,
            capability: cap,
            scopeId: scopeA,
          }),
        ),
        ...teamCaps.map(
          (cap): OrganizationEditV1 => ({
            kind: 'grantCapability',
            principalId: pWorker1,
            capability: cap,
            scopeId: scopeA,
          }),
        ),
        ...teamCaps.map(
          (cap): OrganizationEditV1 => ({
            kind: 'grantCapability',
            principalId: pWorker2,
            capability: cap,
            scopeId: scopeA,
          }),
        ),
      ]
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('e03-seed-org'),
          changes: seedChanges,
        }),
      )
      for (const [participantId, agent] of [
        [pLead, 'e03-lead'],
        [pWorker1, 'e03-worker1'],
        [pWorker2, 'e03-worker2'],
        [pDirector, 'e03-director'],
        [pExt, 'e03-ext'],
      ] as const) {
        unwrapOk(
          await owner.organization.command('bindEndpoint', {
            requestId: asRequestId(`e03-bind-${participantId}`),
            participantId,
            endpointRef: `dsh:${agent}`,
            primary: true,
          }),
        )
      }

      // Wire real CoordinationRepository + real Organization grants + real Messaging report delivery.
      let publishRef: ((events: readonly unknown[]) => void) | undefined
      const coordRepo = new CoordinationRepository(coordDb, (evs) => publishRef?.(evs))
      let grantBatchSeq = 0
      coordRuntime = createCoordinationRuntime({
        repository: coordRepo,
        issueTaskGrant: async (input) => {
          grantBatchSeq += 1
          const primaryGrantId = `g_e03_${grantBatchSeq}_0` as GrantId
          const batchIds: GrantId[] = []
          const changes: OrganizationEditV1[] = input.capabilities.map((cap, idx) => {
            const gid = `g_e03_${grantBatchSeq}_${idx}` as GrantId
            batchIds.push(gid)
            return {
              kind: 'grantCapability',
              id: gid,
              principalId: input.participantId,
              capability: cap,
              scopeId: input.scopeId,
              resourceRef: input.resourceRef,
              expiresAt: input.expiresAt as IsoTimestamp,
            }
          })
          const orgRuntime = boot.orgRuntime
          if (!orgRuntime) throw new Error('Expected orgRuntime in ComposedM2Stack')
          const delegatorOrg = orgRuntime.viewProvider.open(input.delegator)
          unwrapOk(
            await delegatorOrg.command('commit', {
              requestId: asRequestId(`org-grant-${input.idempotencyKey}`),
              changes,
            }),
          )
          issuedGrantIds.set(primaryGrantId, batchIds)
          return primaryGrantId
        },
        revokeTaskGrant: async ({ grantId }) => {
          const batch = issuedGrantIds.get(grantId) ?? [grantId]
          const changes: OrganizationEditV1[] = batch.map((gid) => ({ kind: 'revokeGrant', grantId: gid }))
          unwrapOk(
            await owner.organization.command('commit', {
              requestId: asRequestId(`org-revoke-${grantId}`),
              changes,
            }),
          )
        },
        deliverTaskReport: async ({ reportId, taskId, scopeId, recipients }) => {
          const storedReport = coordRepo.listReports({ taskId }).items.find((r) => r.id === reportId)
          const summaryText = storedReport ? `${storedReport.summary} (report ${reportId})` : `Task ${taskId} report ${reportId}`
          for (const recipient of recipients) {
            unwrapOk(
              await owner.messaging.command('send', {
                requestId: asRequestId(`msg-report-${reportId}-${recipient}`),
                to: recipient,
                scopeId,
                taskId,
                kind: 'report',
                delivery: 'inbox',
                content: [{ kind: 'text', text: summaryText }],
              }),
            )
          }
          deliveredReports.push({ reportId, recipients })
        },
      })
      publishRef = coordRuntime.publishEvents as (events: readonly unknown[]) => void

      // Register synchronous terminal-state fence policy in Organization and bound view in AccessService.
      if (!boot.orgRegistry) throw new Error('Expected orgRegistry in ComposedM2Stack')
      unregPolicy = boot.orgRegistry.register('policy', coordRuntime.terminalFencePolicy)
      unregView = boot.access.register('view', coordRuntime.viewProvider)

      // Resolve independent reporting recipients via real Organization graph without mutating lineage.
      const resolvedRoute = unwrapOk(
        await owner.organization.query('resolveReportRecipients', {
          scopeId: scopeA,
          subjectParticipantId: pLead,
        }),
      )
      expect(resolvedRoute.recipients).toContain(pDirector)
      coordRuntime.registry.register('reportingPolicy', {
        id: asReportingPolicyId('org-report-route'),
        resolveRecipients: (_task, existing) => [...new Set([...existing, ...resolvedRoute.recipients])],
      })

      // Authenticate real AccessPrincipalV1 instances through AccessService and open bound coordination views.
      const activeCoordRuntime = coordRuntime
      const authBound = async (agent: string) =>
        unwrapOk(
          await boot.access.authenticate({
            kind: 'hostCall',
            ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
            context: { agent },
          }),
        )
      const openCoord = (bound: Awaited<ReturnType<typeof authBound>>) =>
        bound.coordination ?? activeCoordRuntime.viewProvider.open(boot.principalOf(bound))

      const lead = openCoord(await authBound('e03-lead'))
      const worker1 = openCoord(await authBound('e03-worker1'))
      const worker2 = openCoord(await authBound('e03-worker2'))
      const directorBound = await authBound('e03-director')
      const directorCoord = openCoord(directorBound)
      const ext = openCoord(await authBound('e03-ext'))

      const claudeRef = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: claude.providerId,
          requestId: asRequestId('e03-sess-claude'),
          title: 'E03 Claude',
        }),
      ).created?.sessionRef
      const codexRef = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: codex.providerId,
          requestId: asRequestId('e03-sess-codex'),
          title: 'E03 Codex',
        }),
      ).created?.sessionRef
      if (!claudeRef || !codexRef) throw new Error('Expected created session refs')

      // --- Phase 1: TASK-01 & TASK-02 (exclusive CAS claim, per-session lease, turn != task) ---
      const t1 = unwrapOk(
        await lead.command('createTask', {
          requestId: asRequestId('e03-t1-create'),
          scopeId: scopeA,
          title: 'Exclusive delivery task',
          goal: 'Prove CAS claim and explicit completion',
          mode: 'exclusive',
          completionCriteria: { summary: 'Verified with reviewer evidence', requiresReviewer: true },
        }),
      ).data
      const [c1, c2] = await Promise.all([
        worker1.command('claimAssignment', { requestId: asRequestId('e03-c1'), taskId: t1.id }),
        worker2.command('claimAssignment', { requestId: asRequestId('e03-c2'), taskId: t1.id }),
      ])
      expect([c1.ok, c2.ok].filter(Boolean)).toHaveLength(1)
      const winner = c1.ok ? worker1 : worker2
      const winnerAsgn = c1.ok ? c1.value.data : c2.ok ? c2.value.data : undefined
      if (!winnerAsgn) throw new Error('Expected one CAS winner')
      trace.push({ phase: 'task02_cas_claim', taskId: t1.id, winnerAssignmentId: winnerAsgn.id })

      const run1 = unwrapOk(
        await winner.command('startRun', {
          requestId: asRequestId('e03-run1'),
          assignmentId: winnerAsgn.id,
          sessionRef: claudeRef,
          maxAttempts: 2,
          reason: 'initial execution',
        }),
      ).data
      const dupLease = await winner.command('startRun', {
        requestId: asRequestId('e03-run1-dup'),
        assignmentId: winnerAsgn.id,
        sessionRef: claudeRef,
        maxAttempts: 1,
        reason: 'conflicting lease',
      })
      expect(!dupLease.ok && dupLease.error.code).toBe('CONFLICT')

      unwrapOk(
        await winner.command('recordAttemptOutcome', {
          requestId: asRequestId('e03-att1-done'),
          attemptId: run1.attempt.id,
          state: 'completed',
          reason: 'turn finished',
        }),
      )
      const stillActive = unwrapOk(await lead.query('getTask', { taskId: t1.id }))
      expect(stillActive.state).toBe('active')

      // Exhausted retry budget on a failed run (maxAttempts=1) must fail with CONFLICT and create no new attempt.
      const budgetRun = unwrapOk(
        await winner.command('startRun', {
          requestId: asRequestId('e03-budget-run'),
          assignmentId: winnerAsgn.id,
          sessionRef: claudeRef,
          maxAttempts: 1,
          reason: 'bounded retry budget check',
        }),
      ).data
      unwrapOk(
        await winner.command('recordAttemptOutcome', {
          requestId: asRequestId('e03-budget-fail'),
          attemptId: budgetRun.attempt.id,
          state: 'failed',
          reason: 'exhausted single attempt',
        }),
      )
      const overBudget = await winner.command('retryAttempt', {
        requestId: asRequestId('e03-budget-retry'),
        runId: budgetRun.run.id,
        reason: 'exceeds maxAttempts=1',
        evidence: { kind: 'log', summary: 'attempt 1 failed' },
      })
      expect(!overBudget.ok && overBudget.error.code).toBe('CONFLICT')
      const budgetAttempts = unwrapOk(await winner.query('listAttempts', { runId: budgetRun.run.id })).items
      expect(budgetAttempts).toHaveLength(1)

      const missingRev = await lead.command('completeTask', {
        requestId: asRequestId('e03-t1-complete-no-rev'),
        taskId: t1.id,
        expectedRevision: stillActive.revision,
        evidence: { kind: 'summary', summary: 'work done' },
      })
      expect(!missingRev.ok && missingRev.error.code).toBe('INVALID')

      // Stale expectedRevision CAS check must reject with CONFLICT and leave task active.
      const staleRev = await lead.command('completeTask', {
        requestId: asRequestId('e03-t1-complete-stale-rev'),
        taskId: t1.id,
        expectedRevision: stillActive.revision - 1,
        evidence: { kind: 'summary', summary: 'work done' },
        reviewerEvidence: { kind: 'review', summary: 'approved' },
      })
      expect(!staleRev.ok && staleRev.error.code).toBe('CONFLICT')
      expect(unwrapOk(await lead.query('getTask', { taskId: t1.id })).state).toBe('active')

      const t1Completed = unwrapOk(
        await lead.command('completeTask', {
          requestId: asRequestId('e03-t1-complete'),
          taskId: t1.id,
          expectedRevision: stillActive.revision,
          evidence: { kind: 'summary', summary: 'work done' },
          reviewerEvidence: { kind: 'review', summary: 'approved' },
        }),
      ).data
      expect(t1Completed.state).toBe('completed')
      trace.push({ phase: 'task01_explicit_complete', taskId: t1.id, revision: t1Completed.revision })

      // --- Phase 2: TASK-03 (cross-team grant, bounded retry, in-doubt, independent report, terminal fence) ---
      const t2: TaskId = unwrapOk(
        await lead.command('createTask', {
          requestId: asRequestId('e03-t2-create'),
          scopeId: scopeA,
          title: 'Cross-team task',
          goal: 'Verify real org grant + terminal fence + independent report',
          mode: 'exclusive',
          completionCriteria: { summary: 'Complete cleanly', requiresReviewer: false },
        }),
      ).data.id

      const extDeniedBefore = await ext.query('getTask', { taskId: t2 })
      expect(!extDeniedBefore.ok && extDeniedBefore.error.code).toBe('NOT_FOUND')

      const futureExp = toIsoTimestamp(Date.now() + 3600_000)
      const delegated = unwrapOk(
        await lead.command('delegate', {
          requestId: asRequestId('e03-t2-delegate'),
          taskId: t2,
          participantId: pExt,
          grantExpiresAt: futureExp,
          grantCapabilities: [
            COORDINATION_ACTIONS.taskRead,
            COORDINATION_ACTIONS.taskClaim,
            COORDINATION_ACTIONS.runStart,
            COORDINATION_ACTIONS.runRetry,
            COORDINATION_ACTIONS.reportSubmit,
          ],
        }),
      ).data
      expect(delegated.grantId).toBeTruthy()
      const extGrantsBeforeDrain = unwrapOk(
        await owner.organization.query('grants', { principalId: pExt, scopeId: scopeA }),
      ).items
      expect(extGrantsBeforeDrain.length).toBeGreaterThan(0)
      const extReadGranted = await ext.query('getTask', { taskId: t2 })
      expect(extReadGranted.ok).toBe(true)
      // Negative control: another task in the same scope remains hidden from the task-scoped grant.
      const extOtherTaskDenied = await ext.query('getTask', { taskId: t1.id })
      expect(!extOtherTaskDenied.ok && extOtherTaskDenied.error.code).toBe('NOT_FOUND')

      const extClaim = unwrapOk(
        await ext.command('claimAssignment', {
          requestId: asRequestId('e03-t2-claim'),
          taskId: t2,
          assignmentId: delegated.id,
        }),
      ).data
      const extRun = unwrapOk(
        await ext.command('startRun', {
          requestId: asRequestId('e03-t2-run'),
          assignmentId: extClaim.id,
          sessionRef: codexRef,
          maxAttempts: 2,
          reason: 'cross-team attempt 1',
        }),
      ).data
      unwrapOk(
        await ext.command('recordAttemptOutcome', {
          requestId: asRequestId('e03-t2-fail1'),
          attemptId: extRun.attempt.id,
          state: 'failed',
          reason: 'transient failure',
        }),
      )
      const extRetry = unwrapOk(
        await ext.command('retryAttempt', {
          requestId: asRequestId('e03-t2-retry2'),
          runId: extRun.run.id,
          reason: 'bounded retry',
          evidence: { kind: 'log', summary: 'attempt 1 failed' },
        }),
      ).data
      expect(extRetry.attempt.id).not.toBe(extRun.attempt.id)

      unwrapOk(
        await ext.command('recordAttemptOutcome', {
          requestId: asRequestId('e03-t2-indoubt2'),
          attemptId: extRetry.attempt.id,
          state: 'in-doubt',
          reason: 'provider disconnected',
        }),
      )
      const blindRetry = await ext.command('retryAttempt', {
        requestId: asRequestId('e03-t2-retry3'),
        runId: extRun.run.id,
        reason: 'must fail',
        evidence: { kind: 'note', summary: 'blind retry' },
      })
      expect(!blindRetry.ok && blindRetry.error.code).toBe('IN_DOUBT')

      const report = unwrapOk(
        await ext.command('submitReport', {
          requestId: asRequestId('e03-t2-report'),
          taskId: t2,
          runId: extRun.run.id,
          summary: 'Independent report to director',
          evidence: { kind: 'summary', summary: 'attempt 2 in-doubt' },
        }),
      ).data
      expect(report.recipients).toContain(pDirector)
      // Director can read the report through its own coordination client while the task is active.
      const directorReportVisible = unwrapOk(await directorCoord.query('listReports', { taskId: t2 })).items.find(
        (r) => r.id === report.id && r.summary === 'Independent report to director',
      )
      expect(directorReportVisible).toBeDefined()

      // Complete task while outbox is PAUSED: real org grants are still active,
      // yet synchronous terminalFencePolicy MUST immediately deny ext's read!
      const t2BeforeComplete = unwrapOk(await lead.query('getTask', { taskId: t2 }))
      unwrapOk(
        await lead.command('completeTask', {
          requestId: asRequestId('e03-t2-complete'),
          taskId: t2,
          expectedRevision: t2BeforeComplete.revision,
          evidence: { kind: 'summary', summary: 'closed by lead' },
        }),
      )
      const extDeniedAfterComplete = await ext.query('getTask', { taskId: t2 })
      expect(!extDeniedAfterComplete.ok && extDeniedAfterComplete.error.code).toBe('NOT_FOUND')
      // Intermediate check: org grants are STILL active while outbox is paused, proving denial
      // came from the synchronous terminalFencePolicy rather than synchronous grant revocation.
      const extGrantsWhilePaused = unwrapOk(
        await owner.organization.query('grants', { principalId: pExt, scopeId: scopeA }),
      ).items
      expect(extGrantsWhilePaused).toHaveLength(extGrantsBeforeDrain.length)

      // Drain outbox -> delivers report via real @conductable/messaging and revokes real org grants.
      while ((await coordRuntime.processOutboxOnce()) === 'processed') {
        // drain all outbox rows
      }
      const directorInbox = unwrapOk(
        await directorBound.messaging.query('inbox', { scopeId: scopeA }),
      ).items
      const directorInboxMatch = directorInbox.find(
        (entry) =>
          entry.message.taskId === t2 &&
          entry.message.content.some(
            (part) =>
              part.kind === 'text' &&
              part.text.includes('Independent report to director') &&
              part.text.includes(report.id),
          ),
      )
      expect(directorInboxMatch).toBeDefined()

      const extActiveGrantsAfterDrain = unwrapOk(
        await owner.organization.query('grants', { principalId: pExt, scopeId: scopeA }),
      ).items
      expect(extActiveGrantsAfterDrain).toHaveLength(0)
      trace.push({
        phase: 'task03_fence_and_outbox',
        taskId: t2,
        grantsActiveWhilePaused: extGrantsWhilePaused.length,
        directorInboxMessageId: directorInboxMatch?.message.id ?? null,
        directorReportId: directorReportVisible?.id ?? null,
        revokedGrantCount: extGrantsBeforeDrain.length,
      })

      // --- Phase 3: Restart lease fencing on reopened file-backed SQLite ---
      const t3 = unwrapOk(
        await lead.command('createTask', {
          requestId: asRequestId('e03-t3-create'),
          scopeId: scopeA,
          title: 'Restart fence task',
          goal: 'Verify stale lease fenced on restart',
          mode: 'exclusive',
          completionCriteria: { summary: 'Done', requiresReviewer: false },
        }),
      ).data
      const a3 = unwrapOk(
        await worker1.command('claimAssignment', {
          requestId: asRequestId('e03-t3-claim'),
          taskId: t3.id,
        }),
      ).data
      const r3 = unwrapOk(
        await worker1.command('startRun', {
          requestId: asRequestId('e03-t3-run'),
          assignmentId: a3.id,
          sessionRef: claudeRef,
          maxAttempts: 2,
          reason: 'active before restart',
        }),
      ).data

      coordRuntime.dispose()
      coordRuntime = undefined
      coordDb.close()

      const reopenedDb = openCoordinationDb(coordDbPath)
      try {
        const reopenedRepo = new CoordinationRepository(reopenedDb)
        const reconciled = reopenedRepo.reconcileAfterRestart({
          activeProviderGenerations: { [claude.providerId]: 2 },
        })
        expect(reconciled.fencedLeaseIds).toContain(r3.lease.leaseId)
        expect(reconciled.inDoubtRunIds).toContain(r3.run.id)
        expect(reconciled.inDoubtAttemptIds).toContain(r3.attempt.id)
        expect(reopenedRepo.getSessionLease(claudeRef)).toBeNull()
        trace.push({ phase: 'restart_lease_fence', fencedLeaseIds: reconciled.fencedLeaseIds })
      } finally {
        reopenedDb.close()
      }

      logs.push('E03 fake scenario passed: TASK-01, TASK-02, TASK-03, independent reporting, terminal fence, restart fence')

      // Emit & validate E03 evidence manifest through tools/evidence-index.
      const written = writeProbeEvidence({
        requirement: 'R04',
        testId: 'E03',
        status: 'PASS',
        mode: 'fake',
        command: E03_COMMAND,
        versions: { node: process.version, conductable: '0.0.0', providers: 'fake-contract-v1' },
        expected: {
          casSingleWinner: true,
          turnDoesNotCompleteTask: true,
          terminalFenceBeforeDrain: true,
          independentReportDelivered: true,
          restartLeaseFenced: true,
        },
        actual: {
          casSingleWinner: true,
          turnDoesNotCompleteTask: stillActive.state === 'active',
          terminalFenceBeforeDrain:
            !extDeniedAfterComplete.ok && extGrantsWhilePaused.length === extGrantsBeforeDrain.length,
          independentReportDelivered: Boolean(directorInboxMatch && directorReportVisible),
          restartLeaseFenced: true,
        },
        sideEffects: { revokedOrgGrants: extGrantsBeforeDrain.length, deliveredReports: deliveredReports.length },
        logs,
        trace,
        notes: 'Deterministic fake-tier E03 scenario across real organization, messaging, session, and coordination packages.',
        rootDir: evidenceRoot,
        caseSlug: 'e03-coordination',
      })
      expect(existsSync(written.manifestPath)).toBe(true)
      const manifest = JSON.parse(readFileSync(written.manifestPath, 'utf8')) as ProbeEvidenceManifest
      expect(manifest.test).toBe('E03')
      expect(manifest.status).toBe('PASS')

      const indexMod = (await import('../../../tools/evidence-index/index.mjs')) as unknown as {
        generateEvidenceIndex(opts: { readonly evidenceDir: string; readonly checkOnly?: boolean }): {
          readonly markdown: string
          readonly entries: ReadonlyArray<Record<string, string>>
        }
      }
      const idx = indexMod.generateEvidenceIndex({ evidenceDir: evidenceRoot, checkOnly: true })
      expect(idx.entries).toHaveLength(1)
      expect(idx.entries[0]?.['testId']).toBe('E03')
      expect(idx.markdown).toContain('| E03 |')
    } finally {
      unregView?.()
      unregPolicy?.()
      coordRuntime?.dispose()
      try {
        coordDb.close()
      } catch {
        // already closed before reopen phase
      }
      await boot.dispose()
      rmSync(coordDbDir, { recursive: true, force: true })
      rmSync(evidenceRoot, { recursive: true, force: true })
    }
  })
})
