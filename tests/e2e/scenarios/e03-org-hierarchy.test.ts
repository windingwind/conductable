/**
 * Wave-2 scenario driver E03 (`R02`, `R04`, `R08`; spec pp.19, 27, 36–37; ADR-0008):
 * Exercises the 4-level acyclic hierarchy (`Root -> Lead -> Sublead -> Worker`), cross-group
 * membership, independent reporting route to a human auditor (and unroutable dead-letter),
 * bounded grant expiry and scoped revocation, and unauthorized org-mutation refusal over the
 * composed real M2/W2 packages (`organization`, `session`, `messaging`, `agent-tools`).
 *
 * Emits an honest `NOT_VERIFIED` manifest for full R1 `E03` (validated through
 * `tools/evidence-index`) until `@conductable/coordination` (R04 tasks, exclusive/collaborative
 * assignments, explicit completion) and native parent/child session lineage metadata land.
 */
import { rmSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { asIsoTimestamp, asRequestId } from '../../../packages/api-v1/src/common/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../packages/agent-tools/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/src/index.js'
import {
  composeM2Stack,
  createE2eFakeProvider,
  makeE2eTempDir,
  unwrapErr,
  unwrapOk,
} from '../support/compose.js'
import { emitAndValidateScenarioEvidence } from './scenario-evidence.js'

const E03_COMMAND = 'corepack pnpm@11.28.5 exec vitest run tests/e2e/scenarios/e03-org-hierarchy.test.ts'

describe('Wave-2 scenario E03 (fake tier): 4-level hierarchy, cross-group membership, independent reporting, and grant lifecycle', () => {
  it('enforces Root->Lead->Sublead->Worker hierarchy, cross-group membership, independent human report route, and bounded grant expiry/revoke', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'l8-w2-e03' })
    const evidenceRoot = makeE2eTempDir('l8-w2-e03-evidence')
    const trace: Record<string, unknown>[] = []
    const logs: string[] = []
    const dsh = createE2eFakeProvider({ id: 'dsh:e03', harness: 'dsh', clock: stack.clock })

    try {
      const disposeDsh = await stack.registerProvider(dsh.provider)
      await stack.session.reconcileProvider(dsh.providerId)
      const owner = await stack.authenticateOwner()

      // 1. Seed 4-level acyclic hierarchy (Root -> Lead -> Sublead -> Worker), two team scopes,
      // cross-group membership for Worker, and an independent human auditor reporting target.
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('e03-seed-hierarchy'),
          changes: [
            { kind: 'createScope', id: 'scope_alpha', name: 'Alpha Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createScope', id: 'scope_beta', name: 'Beta Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createScope', id: 'scope_unrouted', name: 'Unrouted Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createParticipant', id: 'p_root', participantKind: 'agent', name: 'Root' },
            { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead' },
            { kind: 'createParticipant', id: 'p_sublead', participantKind: 'agent', name: 'Sublead' },
            { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker' },
            { kind: 'createParticipant', id: 'p_human_audit', participantKind: 'human', name: 'Independent Auditor' },
            // Acyclic 4-level management chain in scope_alpha: Root -> Lead -> Sublead -> Worker.
            { kind: 'setManager', memberId: 'p_lead', managerId: 'p_root', scopeId: 'scope_alpha' },
            { kind: 'setManager', memberId: 'p_sublead', managerId: 'p_lead', scopeId: 'scope_alpha' },
            { kind: 'setManager', memberId: 'p_worker', managerId: 'p_sublead', scopeId: 'scope_alpha' },
            // Cross-group membership: Worker belongs to both scope_alpha and scope_beta.
            { kind: 'addMember', memberId: 'p_worker', scopeId: 'scope_alpha' },
            { kind: 'addMember', memberId: 'p_worker', scopeId: 'scope_beta' },
            // Independent reporting route: Worker reports directly to Independent Auditor (bypasses Sublead/Lead/Root).
            { kind: 'grantCapability', principalId: 'p_human_audit', capability: 'read', scopeId: 'scope_alpha' },
            { kind: 'addReportRoute', from: 'p_worker', to: 'p_human_audit', scopeId: 'scope_alpha' },
          ],
        }),
      )

      // 1b. Assert cross-group membership: p_worker is present in both scope_alpha and scope_beta.
      const alphaMembers = unwrapOk(await owner.organization.query('participants', { scopeId: 'scope_alpha' }))
      const betaMembers = unwrapOk(await owner.organization.query('participants', { scopeId: 'scope_beta' }))
      expect(alphaMembers.items.some(p => p.id === 'p_worker')).toBe(true)
      expect(betaMembers.items.some(p => p.id === 'p_worker')).toBe(true)
      trace.push({
        step: 'cross-group-membership',
        inAlpha: alphaMembers.items.some(p => p.id === 'p_worker'),
        inBeta: betaMembers.items.some(p => p.id === 'p_worker'),
      })

      // 2. Cycle attempt (Worker manages Root) MUST be rejected with CONFLICT.
      const cycleErr = unwrapErr(
        await owner.organization.command('commit', {
          requestId: asRequestId('e03-cycle-attempt'),
          changes: [{ kind: 'setManager', memberId: 'p_root', managerId: 'p_worker', scopeId: 'scope_alpha' }],
        }),
      )
      expect(cycleErr.code).toBe('CONFLICT')
      trace.push({ step: 'cycle-rejected', code: cycleErr.code })

      // 3. Independent reporting route resolves directly to p_human_audit (independent of management chain).
      const route = unwrapOk(
        await owner.organization.query('resolveReportRecipients', {
          subjectParticipantId: 'p_worker',
          scopeId: 'scope_alpha',
        }),
      )
      expect(route.deadLetter).toBe(false)
      expect(route.recipients).toContain('p_human_audit')
      expect(route.recipients).not.toContain('p_sublead')
      expect(route.recipients).not.toContain('p_lead')
      expect(route.recipients).not.toContain('p_root')

      // Unroutable scope returns deadLetter=true with empty recipients (never silently dropped or rerouted).
      const unrouted = unwrapOk(
        await owner.organization.query('resolveReportRecipients', {
          subjectParticipantId: 'p_worker',
          scopeId: 'scope_unrouted',
        }),
      )
      expect(unrouted.deadLetter).toBe(true)
      expect(unrouted.recipients).toEqual([])
      trace.push({
        step: 'reporting-route',
        alphaRecipients: route.recipients,
        unroutedDeadLetter: unrouted.deadLetter,
      })

      // 4. Temporary bounded grant expires cleanly and scoped grant revocation cuts off access immediately.
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('e03-bind-worker'),
          participantId: 'p_worker',
          endpointRef: 'dsh:e03-worker',
          primary: true,
        }),
      )
      const expiresAt = asIsoTimestamp(new Date(stack.clock.nowMs() + 60_000).toISOString())
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('e03-temp-grant'),
          changes: [
            {
              kind: 'grantCapability',
              id: 'g_worker_temp_read',
              principalId: 'p_worker',
              capability: 'organization.read',
              scopeId: 'scope_alpha',
              expiresAt,
            },
            {
              kind: 'grantCapability',
              id: 'g_worker_beta_read',
              principalId: 'p_worker',
              capability: 'organization.read',
              scopeId: 'scope_beta',
            },
          ],
        }),
      )

      const worker = unwrapOk(
        await stack.access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'e03-worker' },
        }),
      )
      // Before expiry: worker is allowed in scope_alpha.
      const beforeExpiry = unwrapOk(
        await worker.organization.query('explainAuthority', {
          action: 'organization.read',
          scopeId: 'scope_alpha',
        }),
      )
      expect(beforeExpiry.allowed).toBe(true)

      // Advance clock past expiry: temporary grant denied automatically.
      stack.clock.advance(61_000)
      const afterExpiry = unwrapOk(
        await worker.organization.query('explainAuthority', {
          action: 'organization.read',
          scopeId: 'scope_alpha',
        }),
      )
      expect(afterExpiry.allowed).toBe(false)

      // Verify scope_beta grant is active BEFORE revokeGrant, then cut off immediately AFTER.
      const beforeRevoke = unwrapOk(
        await worker.organization.query('explainAuthority', {
          action: 'organization.read',
          scopeId: 'scope_beta',
        }),
      )
      expect(beforeRevoke.allowed).toBe(true)

      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('e03-revoke-beta'),
          changes: [{ kind: 'revokeGrant', grantId: 'g_worker_beta_read' }],
        }),
      )
      const afterRevoke = unwrapOk(
        await worker.organization.query('explainAuthority', {
          action: 'organization.read',
          scopeId: 'scope_beta',
        }),
      )
      expect(afterRevoke.allowed).toBe(false)
      trace.push({
        step: 'grant-lifecycle',
        beforeExpiry: beforeExpiry.allowed,
        afterExpiry: afterExpiry.allowed,
        beforeRevoke: beforeRevoke.allowed,
        afterRevoke: afterRevoke.allowed,
      })

      // 5. Ordinary unauthorized organization mutation by Worker is refused (FORBIDDEN).
      const workerMutateErr = unwrapErr(
        await worker.organization.command('commit', {
          requestId: asRequestId('e03-worker-unauthorized-commit'),
          changes: [{ kind: 'createParticipant', id: 'p_rogue', participantKind: 'agent', name: 'Rogue' }],
        }),
      )
      expect(workerMutateErr.code).toBe('FORBIDDEN')
      trace.push({ step: 'unauthorized-commit-refused', workerMutateCode: workerMutateErr.code })
      logs.push('[E03] 4-level hierarchy, cross-group membership, independent reporting, grant expiry/revocation, and unauthorized commit refusal verified')

      disposeDsh()

      // Emit honest NOT_VERIFIED manifest for full R1 E03 (R04 @conductable/coordination + native lineage check pending).
      const evidence = await emitAndValidateScenarioEvidence({
        requirement: 'R02',
        testId: 'E03',
        status: 'NOT_VERIFIED',
        command: E03_COMMAND,
        expected: {
          r02HierarchyAndReporting: true,
          fullR1RequiresCoordinationTasks: true,
        },
        actual: {
          r02LayerPassed: true,
          crossGroupMembershipVerified: true,
          cycleRejectedCode: cycleErr.code,
          independentReportRecipients: route.recipients,
          unroutedDeadLetter: unrouted.deadLetter,
          grantExpiredDenied: !afterExpiry.allowed,
          grantRevokedDenied: beforeRevoke.allowed && !afterRevoke.allowed,
          unauthorizedCommitCode: workerMutateErr.code,
          missingWave2Domains: [
            '@conductable/coordination (R04 tasks, exclusive/collaborative assignments, explicit completion)',
            'native runtime parent/child session lineage non-escalation fixture',
          ],
        },
        sideEffects: { hierarchyDepth: 4, independentReportsResolved: 1, deniedCommits: 1 },
        logs,
        trace,
        notes: 'R02 hierarchy, cross-group membership, independent reporting, grant expiry/revocation, and unauthorized commit refusal passed in fake mode; full R1 E03 remains NOT_VERIFIED pending @conductable/coordination (R04) and native session-lineage fixture.',
        evidenceRoot,
        caseSlug: 'e03-r02-fake',
      })
      expect(evidence.manifest.status).toBe('NOT_VERIFIED')
    } finally {
      rmSync(evidenceRoot, { recursive: true, force: true })
      await stack.dispose({ removeDataDir: true })
    }
  })
})
