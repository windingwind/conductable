/**
 * Public v1 contract tests for `@conductable/organization` (ORG-01, ORG-02, ORG-03).
 *
 * Verifies default personal org creation, stable participants with binding epochs,
 * generated N-level hierarchies (>= 4 depth), per-scope cycle rejection, one primary
 * manager per scope, cross-group membership, deterministic report routing, and audit.
 */
import type { CallerBindingV1 } from '../../packages/api-v1/src/organization/index.js'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationError,
  OrganizationRepository,
  createOrganizationService,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'

const OWNER: CallerBindingV1 = {
  participantId: DEFAULT_OWNER_PARTICIPANT_ID,
  endpointRef: DEFAULT_OWNER_ENDPOINT_REF,
  epoch: 1,
}

function setupOrg(clock: () => number = () => 10_000) {
  const db = openOrganizationDb(':memory:')
  const repo = new OrganizationRepository(db, clock)
  repo.ensureDefaultPersonalOrg()
  const service = createOrganizationService({ repository: repo, clock })
  return { db, repo, service }
}

describe('ORG-01..03: @conductable/organization public v1 contract', () => {
  it('ORG-03: creates default personal organization on first start and commits idempotently with audit', async () => {
    const { db, service } = setupOrg()
    try {
      const scopes = await service.query('scopes')
      expect(scopes.map(s => s.id)).toContain(DEFAULT_PERSONAL_SCOPE_ID)
      const participants = await service.query('participants')
      expect(participants.some(p => p.id === DEFAULT_OWNER_PARTICIPANT_ID && p.kind === 'human')).toBe(true)

      const receipt = await service.command('commit', {
        requestId: 'org-03-commit-1',
        caller: OWNER,
        expectedRevision: 1,
        changes: [
          { kind: 'createParticipant', ref: 'lead', participantKind: 'agent', name: 'Research Lead' },
          { kind: 'createScope', ref: 'proj', name: 'Project Alpha', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'addMember', memberId: 'lead', scopeId: 'proj' },
        ],
      })
      expect(receipt.appliedCount).toBe(3)
      expect(receipt.deduplicated).toBe(false)
      expect(receipt.createdIds.lead).toBeDefined()
      expect(receipt.createdIds.proj).toBeDefined()

      const dup = await service.command('commit', {
        requestId: 'org-03-commit-1',
        caller: OWNER,
        expectedRevision: 1,
        changes: [],
      })
      expect(dup.deduplicated).toBe(true)

      const audits = await service.query('audit', { callerId: OWNER.participantId })
      expect(audits.length).toBeGreaterThanOrEqual(1)
    } finally {
      db.close()
    }
  })

  it('ORG-01: keeps stable participant and relations across session replacement while rejecting old binding epoch', async () => {
    const { db, service } = setupOrg()
    try {
      await service.command('commit', {
        requestId: 'org-01-setup',
        caller: OWNER,
        changes: [
          { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead' },
          { kind: 'createScope', id: 's_proj', name: 'Project', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'addMember', memberId: 'p_lead', scopeId: 's_proj' },
          { kind: 'grantCapability', principalId: 'p_lead', capability: 'message', scopeId: 's_proj' },
        ],
      })

      const b1 = await service.command('bindEndpoint', {
        requestId: 'bind-1',
        caller: OWNER,
        participantId: 'p_lead',
        endpointRef: 'dsh:session-A',
      })
      expect(b1.epoch).toBe(1)
      expect(await service.query('verifyCallerBinding', { participantId: 'p_lead', endpointRef: 'dsh:session-A', epoch: 1 })).toBe(true)

      // Replace session A with session B: participant ID and relations stay intact, epoch advances to 2
      const b2 = await service.command('bindEndpoint', {
        requestId: 'bind-2',
        caller: OWNER,
        participantId: 'p_lead',
        endpointRef: 'dsh:session-B',
      })
      expect(b2.epoch).toBe(2)
      expect(await service.query('verifyCallerBinding', { participantId: 'p_lead', endpointRef: 'dsh:session-A', epoch: 1 })).toBe(false)
      expect(await service.query('verifyCallerBinding', { participantId: 'p_lead', endpointRef: 'dsh:session-B', epoch: 2 })).toBe(true)

      const oldAuth = await service.query('explainAuthority', {
        caller: { participantId: 'p_lead', endpointRef: 'dsh:session-A', epoch: 1 },
        action: 'message',
        scopeId: 's_proj',
      })
      expect(oldAuth.allowed).toBe(false)

      const newAuth = await service.query('explainAuthority', {
        caller: { participantId: 'p_lead', endpointRef: 'dsh:session-B', epoch: 2 },
        action: 'message',
        scopeId: 's_proj',
      })
      expect(newAuth.allowed).toBe(true)
    } finally {
      db.close()
    }
  })

  it('ORG-02: supports N-level acyclic management (>= 5 depth), rejects cycles, allows cross-group membership, and routes reports independently', async () => {
    const { db, service } = setupOrg()
    try {
      const depth = 5
      const setupChanges = [
        { kind: 'createScope' as const, id: 's_eng', name: 'Engineering', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'createScope' as const, id: 's_sec', name: 'Security', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        ...Array.from({ length: depth }, (_, i) => ({
          kind: 'createParticipant' as const,
          id: `p_${i}`,
          participantKind: 'agent' as const,
          name: `Agent L${i}`,
        })),
        ...Array.from({ length: depth - 1 }, (_, i) => ({
          kind: 'setManager' as const,
          memberId: `p_${i + 1}`,
          managerId: `p_${i}`,
          scopeId: 's_eng',
        })),
        // Cross-group membership: p_4 belongs to both s_eng and s_sec
        { kind: 'addMember' as const, memberId: 'p_4', scopeId: 's_eng' },
        { kind: 'addMember' as const, memberId: 'p_4', scopeId: 's_sec' },
        // Independent report route: p_4 reports security events directly to owner (bypassing managers)
        {
          kind: 'addReportRoute' as const,
          from: 'p_4',
          to: DEFAULT_OWNER_PARTICIPANT_ID,
          scopeId: 's_eng',
          eventCategory: 'security',
          mandatoryHumanReview: true,
        },
      ]
      await service.command('commit', { requestId: 'org-02-tree', caller: OWNER, changes: setupChanges })

      // Cycle across 5 levels rejected in s_eng
      await expect(
        service.command('commit', {
          requestId: 'org-02-cycle',
          caller: OWNER,
          changes: [{ kind: 'setManager', memberId: 'p_0', managerId: 'p_4', scopeId: 's_eng' }],
        }),
      ).rejects.toThrowError(OrganizationError)

      // One primary manager per scope: changing p_4's manager in s_eng replaces the existing edge
      await service.command('commit', {
        requestId: 'org-02-reassign',
        caller: OWNER,
        changes: [{ kind: 'setManager', memberId: 'p_4', managerId: 'p_1', scopeId: 's_eng', expectedRevision: 1 }],
      })
      const mgrEdges = await service.query('relations', { scopeId: 's_eng', kind: 'manages', to: 'p_4' })
      expect(mgrEdges).toHaveLength(1)
      expect(mgrEdges[0]?.from).toBe('p_1')

      // Independent report route resolves to owner for security, falls back to primary manager p_1 for status
      const secRoute = await service.query('resolveReportRecipients', {
        scopeId: 's_eng',
        subjectParticipantId: 'p_4',
        eventCategory: 'security',
      })
      expect(secRoute.recipients).toEqual([DEFAULT_OWNER_PARTICIPANT_ID])

      const statusRoute = await service.query('resolveReportRecipients', {
        scopeId: 's_eng',
        subjectParticipantId: 'p_4',
        eventCategory: 'status',
      })
      expect(statusRoute.recipients).toEqual(['p_1'])
    } finally {
      db.close()
    }
  })
})
