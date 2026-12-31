/**
 * Public v1 contract tests for `@conductable/organization` (ORG-01, ORG-02, ORG-03).
 *
 * Verifies default personal org creation, stable participants with binding epochs,
 * generated N-level hierarchies (>= 4 depth), per-scope cycle rejection, one primary
 * manager per scope, cross-group membership, report-recipient authorization filtering,
 * strict variant validation, 0600 DB permissions, and audit records.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { CallerBindingV1, OrganizationChangeV1 } from '../../packages/api-v1/src/organization/index.js'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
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
  it('ORG-03: creates default personal organization on first start, rejects invalid variants, and creates 0600 DB files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-org-mode-'))
    const filePath = join(dir, 'org.sqlite')
    const fileDb = openOrganizationDb(filePath)
    try {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    } finally {
      fileDb.close()
      rmSync(dir, { recursive: true, force: true })
    }

    const { db, service } = setupOrg()
    try {
      const scopes = await service.query('scopes')
      expect(scopes.map(s => s.id)).toContain(DEFAULT_PERSONAL_SCOPE_ID)
      const participants = await service.query('participants')
      expect(participants.some(p => p.id === DEFAULT_OWNER_PARTICIPANT_ID && p.kind === 'human')).toBe(true)

      // Unknown change variant rejected with INVALID before mutation
      await expect(
        service.command('commit', {
          requestId: 'org-03-bogus',
          caller: OWNER,
          expectedRevision: 1,
          changes: [{ kind: 'bogus' } as unknown as OrganizationChangeV1],
        }),
      ).rejects.toMatchObject({ code: 'INVALID' })

      const changes: OrganizationChangeV1[] = [
        { kind: 'createParticipant', ref: 'lead', participantKind: 'agent', name: 'Research Lead' },
        { kind: 'createScope', ref: 'proj', name: 'Project Alpha', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'addMember', memberId: 'lead', scopeId: 'proj' },
      ]
      const receipt = await service.command('commit', {
        requestId: 'org-03-commit-1',
        caller: OWNER,
        expectedRevision: 1,
        changes,
      })
      expect(receipt.appliedCount).toBe(3)
      expect(receipt.deduplicated).toBe(false)
      expect(receipt.createdIds.lead).toBeDefined()
      expect(receipt.createdIds.proj).toBeDefined()

      // m5: same requestId + identical payload (even with reordered nested JSON keys) -> deduplicated;
      // different payload or array order -> CONFLICT
      const nestedChangesA: OrganizationChangeV1[] = [
        { kind: 'createParticipant', id: 'p_canon', participantKind: 'agent', name: 'Canon' },
        { kind: 'addReportRoute', from: 'p_canon', to: DEFAULT_OWNER_PARTICIPANT_ID, scopeId: DEFAULT_PERSONAL_SCOPE_ID, eventCategory: 'sec' },
      ]
      const nestedChangesReorderedKeys: OrganizationChangeV1[] = [
        { participantKind: 'agent', name: 'Canon', id: 'p_canon', kind: 'createParticipant' },
        { eventCategory: 'sec', scopeId: DEFAULT_PERSONAL_SCOPE_ID, to: DEFAULT_OWNER_PARTICIPANT_ID, from: 'p_canon', kind: 'addReportRoute' },
      ]
      const cA = await service.command('commit', {
        requestId: 'org-03-canon',
        caller: OWNER,
        changes: nestedChangesA,
      })
      expect(cA.deduplicated).toBe(false)
      const cReordered = await service.command('commit', {
        requestId: 'org-03-canon',
        caller: OWNER,
        changes: nestedChangesReorderedKeys,
      })
      expect(cReordered.deduplicated).toBe(true)
      await expect(
        service.command('commit', {
          requestId: 'org-03-canon',
          caller: OWNER,
          changes: [...nestedChangesA].reverse(),
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })

      const dup = await service.command('commit', {
        requestId: 'org-03-commit-1',
        caller: OWNER,
        expectedRevision: 1,
        changes,
      })
      expect(dup.deduplicated).toBe(true)

      await expect(
        service.command('commit', {
          requestId: 'org-03-commit-1',
          caller: OWNER,
          expectedRevision: 1,
          changes: [],
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })

      // m4: SQLite foreign-key error maps to stable v1 NOT_FOUND (never raw ERR_SQLITE_ERROR)
      await expect(
        service.command('commit', {
          requestId: 'org-03-fk',
          caller: OWNER,
          changes: [{ kind: 'addMember', memberId: 'nonexistent_participant', scopeId: DEFAULT_PERSONAL_SCOPE_ID }],
        }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect((await service.query('audit', { callerId: OWNER.participantId })).length).toBeGreaterThanOrEqual(1)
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

  it('ORG-02: supports N-level acyclic management (>= 5 depth), rejects cycles, allows cross-group membership, and filters report recipients', async () => {
    const { db, service } = setupOrg()
    try {
      const depth = 5
      const setupChanges: OrganizationChangeV1[] = [
        { kind: 'createScope', id: 's_eng', name: 'Engineering', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'createScope', id: 's_sec', name: 'Security', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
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
        { kind: 'addMember', memberId: 'p_4', scopeId: 's_eng' },
        { kind: 'addMember', memberId: 'p_4', scopeId: 's_sec' },
        {
          kind: 'addReportRoute',
          from: 'p_4',
          to: DEFAULT_OWNER_PARTICIPANT_ID,
          scopeId: 's_eng',
          eventCategory: 'security',
          mandatoryHumanReview: true,
        },
      ]
      await service.command('commit', { requestId: 'org-02-tree', caller: OWNER, changes: setupChanges })

      await expect(
        service.command('commit', {
          requestId: 'org-02-cycle',
          caller: OWNER,
          changes: [{ kind: 'setManager', memberId: 'p_0', managerId: 'p_4', scopeId: 's_eng' }],
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })

      await service.command('commit', {
        requestId: 'org-02-reassign',
        caller: OWNER,
        changes: [{ kind: 'setManager', memberId: 'p_4', managerId: 'p_1', scopeId: 's_eng', expectedRevision: 1 }],
      })
      const mgrEdges = await service.query('relations', { scopeId: 's_eng', kind: 'manages', to: 'p_4' })
      expect(mgrEdges).toHaveLength(1)
      expect(mgrEdges[0]?.from).toBe('p_1')

      // Nonexistent explicit recipient is filtered out -> dead-letter when no fallback matches
      const missingRes = await service.query('resolveReportRecipients', {
        scopeId: 's_sec',
        subjectParticipantId: 'p_4',
        taskExplicitRecipients: ['missing'],
      })
      expect(missingRes.deadLetter).toBe(true)
      expect(missingRes.recipients).toEqual([])

      // M4: participant with only resource-scoped read grant and no membership is NOT authorized for scope-wide report
      await service.command('commit', {
        requestId: 'org-02-res-only',
        caller: OWNER,
        changes: [
          { kind: 'createParticipant', id: 'p_res_only', participantKind: 'agent', name: 'Resource Only' },
          { kind: 'grantCapability', principalId: 'p_res_only', capability: 'read', scopeId: 's_sec', resourceRef: 'one' },
        ],
      })
      const resOnlyReport = await service.query('resolveReportRecipients', {
        scopeId: 's_sec',
        subjectParticipantId: 'p_4',
        taskExplicitRecipients: ['p_res_only'],
      })
      expect(resOnlyReport.deadLetter).toBe(true)
      expect(resOnlyReport.recipients).toEqual([])

      const secRoute = await service.query('resolveReportRecipients', {
        scopeId: 's_eng',
        subjectParticipantId: 'p_4',
        eventCategory: 'security',
      })
      expect(secRoute.recipients).toEqual([DEFAULT_OWNER_PARTICIPANT_ID])
    } finally {
      db.close()
    }
  })

  it('m4 & migration: maps BEGIN IMMEDIATE lock + public read errors, and migrates pre-PR user_version=1 DB with verified backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conductable-org-mig-'))
    const filePath = join(dir, 'legacy-org.sqlite')
    try {
      const legacy = new DatabaseSync(filePath)
      try {
        legacy.exec(`
          CREATE TABLE org_meta (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL) STRICT;
          INSERT INTO org_meta (id, rev) VALUES (1, 1);
          CREATE TABLE participants (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, rev INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
          CREATE TABLE scopes (id TEXT PRIMARY KEY, name TEXT NOT NULL, parent_unit_id TEXT REFERENCES scopes(id), workspace_ref TEXT, rev INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
          CREATE TABLE bindings (id TEXT PRIMARY KEY, participant_id TEXT NOT NULL REFERENCES participants(id), endpoint_ref TEXT NOT NULL, is_primary INTEGER NOT NULL, epoch INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, revoked_at INTEGER, UNIQUE(participant_id, endpoint_ref, epoch)) STRICT;
          CREATE TABLE relations (id TEXT PRIMARY KEY, from_id TEXT NOT NULL REFERENCES participants(id), kind TEXT NOT NULL, to_id TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES scopes(id), rev INTEGER NOT NULL, metadata_json TEXT, created_at INTEGER NOT NULL) STRICT;
          CREATE TABLE grants (id TEXT PRIMARY KEY, principal_id TEXT NOT NULL REFERENCES participants(id), capability TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES scopes(id), resource_ref TEXT, effect TEXT NOT NULL, expires_at INTEGER, granted_by TEXT NOT NULL, rev INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
          CREATE TABLE audit_records (id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, caller_id TEXT NOT NULL, caller_epoch INTEGER NOT NULL, action TEXT NOT NULL, scope_id TEXT NOT NULL, resource_ref TEXT, decision TEXT NOT NULL, reason TEXT NOT NULL, matched_rule_id TEXT) STRICT;
          CREATE TABLE outbox (id TEXT PRIMARY KEY, event_kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
          CREATE TABLE idempotency_keys (caller_id TEXT NOT NULL, operation TEXT NOT NULL, request_id TEXT NOT NULL, receipt_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (caller_id, operation, request_id)) STRICT;
          PRAGMA user_version = 1;
        `)
      } finally {
        legacy.close()
      }

      const migrated = openOrganizationDb(filePath)
      try {
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
        const backups = readdirSync(dir).filter(f => f.startsWith('legacy-org.sqlite.v1-') && f.endsWith('.bak'))
        expect(backups.length).toBe(1)

        const repo = new OrganizationRepository(migrated, () => 1_000)
        repo.ensureDefaultPersonalOrg()
        const service = createOrganizationService({ repository: repo, clock: () => 1_000 })
        const res = await service.command('commit', {
          requestId: 'after-org-mig',
          caller: OWNER,
          changes: [{ kind: 'createParticipant', id: 'p_after', participantKind: 'agent', name: 'After' }],
        })
        expect(res.appliedCount).toBe(1)

        // m4: BEGIN IMMEDIATE write-lock failure maps to OrganizationError UNAVAILABLE
        migrated.exec('PRAGMA busy_timeout = 10')
        const locker = new DatabaseSync(filePath)
        try {
          locker.exec('BEGIN IMMEDIATE')
          locker.exec("INSERT INTO outbox (id, event_kind, payload_json, created_at) VALUES ('lock_1', 'test', '{}', 1)")
          await expect(
            service.command('commit', {
              requestId: 'locked-commit',
              caller: OWNER,
              changes: [{ kind: 'createParticipant', id: 'p_locked', participantKind: 'agent', name: 'Locked' }],
            }),
          ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
          locker.exec('ROLLBACK')
        } finally {
          locker.close()
        }

        // m4: public read SQLite error maps to OrganizationError UNAVAILABLE
        migrated.exec('DROP TABLE audit_records')
        await expect(service.query('audit')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
