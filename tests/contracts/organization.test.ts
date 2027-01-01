/**
 * Public v1 contract tests for `@conductable/organization` (ORG-01, ORG-02, ORG-03).
 *
 * Exercises the ADR-0007 bound client (`AccessServiceV1.authenticate`), `AuthorityAdapterV1`,
 * ISO timestamps, cursor pagination, RFC 8785 canonical JSON idempotency, SQLite error
 * mapping, and pre-PR `user_version=1 -> 2` migration with verified backup.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IngressId } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, isIsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import type { OrganizationEditV1 } from '../../packages/api-v1/src/organization/index.js'
import { describe, expect, it } from 'vitest'
import { writeProbeEvidence } from '../probes/support/index.js'
import {
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { createTestAccessService, unwrapOk } from './access-fixture.js'

const OWNER_CRED = { kind: 'localOwner' as const, secret: 'test-local-owner-secret' }
const TEST_INGRESS = 'ingress:test' as IngressId
const SQLITE_VERSION = process.versions['sqlite'] ?? 'unknown'

async function withOrgEvidence(
  spec: { readonly testId: string; readonly expected: string; readonly notes: string },
  run: () => Promise<Record<string, unknown>>,
): Promise<void> {
  let actual: Record<string, unknown> = {}
  let errorName: string | null = null
  try {
    actual = await run()
  } catch (err) {
    errorName = err instanceof Error ? err.name : 'Error'
    throw err
  } finally {
    writeProbeEvidence({
      requirement: 'R02',
      testId: spec.testId,
      status: errorName === null ? 'PASS' : 'FAIL',
      mode: 'deterministic',
      command: 'corepack pnpm@11.28.5 test:contract',
      versions: { node: process.version, sqlite: SQLITE_VERSION },
      expected: spec.expected,
      actual: errorName === null ? actual : { failed: true, errorName },
      notes: spec.notes,
    })
  }
}

function setupOrg(clock: () => number = () => 10_000) {
  const db = openOrganizationDb(':memory:')
  const repo = new OrganizationRepository(db, clock)
  repo.ensureDefaultPersonalOrg()
  const runtime = createOrganizationRuntime({ repository: repo, clock })
  const access = createTestAccessService()
  access.register('authority', runtime.authority)
  access.register('view', runtime.viewProvider)
  return { db, repo, runtime, access }
}

describe('ORG-01..03: @conductable/organization public v1 contract', () => {
  it('ORG-03: creates default personal org, pages with cursors, uses ISO timestamps, canonicalizes JSON idempotency, and creates 0600 DBs', async () => {
    await withOrgEvidence(
      {
        testId: 'ORG-03',
        expected: 'default personal org, cursor paging, ISO timestamps, canonical JSON idempotency, 0600 DBs, typed v1 storage error mapping',
        notes: 'Deterministic contract suite for @conductable/organization (ORG-03).',
      },
      async () => {
        const dir = mkdtempSync(join(tmpdir(), 'conductable-org-mode-'))
    const filePath = join(dir, 'org.sqlite')
    const fileDb = openOrganizationDb(filePath)
    try {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    } finally {
      fileDb.close()
      rmSync(dir, { recursive: true, force: true })
    }

    const { db, access } = setupOrg()
    try {
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization

      const scopesPage = unwrapOk(await owner.query('scopes', {}))
      expect(scopesPage.items.map(s => s.id)).toContain(DEFAULT_PERSONAL_SCOPE_ID)
      expect(isIsoTimestamp(scopesPage.items[0]?.createdAt)).toBe(true)

      const participantsPage = unwrapOk(await owner.query('participants', {}))
      expect(participantsPage.items.some(p => p.id === DEFAULT_OWNER_PARTICIPANT_ID && p.kind === 'human')).toBe(true)

      // Unknown edit variant rejected with INVALID before mutation
      const badEdit = await owner.command('commit', {
        requestId: asRequestId('org-03-bogus'),
        expectedRevision: 1,
        changes: [{ kind: 'bogus' } as unknown as OrganizationEditV1],
      })
      expect(badEdit.ok).toBe(false)
      if (!badEdit.ok) expect(badEdit.error.code).toBe('INVALID')

      const changes: OrganizationEditV1[] = [
        { kind: 'createParticipant', ref: 'lead', participantKind: 'agent', name: 'Research Lead' },
        { kind: 'createScope', ref: 'proj', name: 'Project Alpha', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        { kind: 'addMember', memberId: 'lead', scopeId: 'proj' },
      ]
      const receipt = unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('org-03-commit-1'),
          expectedRevision: 1,
          changes,
        }),
      )
      expect(receipt.appliedCount).toBe(3)
      expect(receipt.replayed).toBe(false)
      expect(receipt.createdIds['lead']).toBeDefined()
      expect(receipt.createdIds['proj']).toBeDefined()

      // Cursor pagination (M18)
      const page1 = unwrapOk(await owner.query('participants', { limit: 1 }))
      expect(page1.items).toHaveLength(1)
      if (!page1.nextCursor) throw new Error('expected nextCursor on page 1')
      const page2 = unwrapOk(await owner.query('participants', { limit: 1, cursor: page1.nextCursor }))
      expect(page2.items).toHaveLength(1)
      expect(page2.items[0]?.id).not.toBe(page1.items[0]?.id)

      // m5: canonical nested JSON deduplicates reordered keys; reordered array conflicts
      const nestedChangesA: OrganizationEditV1[] = [
        { kind: 'createParticipant', id: 'p_canon', participantKind: 'agent', name: 'Canon' },
        { kind: 'addReportRoute', from: 'p_canon', to: DEFAULT_OWNER_PARTICIPANT_ID, scopeId: DEFAULT_PERSONAL_SCOPE_ID, eventCategory: 'sec' },
      ]
      const nestedChangesReorderedKeys: OrganizationEditV1[] = [
        { participantKind: 'agent', name: 'Canon', id: 'p_canon', kind: 'createParticipant' },
        { eventCategory: 'sec', scopeId: DEFAULT_PERSONAL_SCOPE_ID, to: DEFAULT_OWNER_PARTICIPANT_ID, from: 'p_canon', kind: 'addReportRoute' },
      ]
      const cA = unwrapOk(await owner.command('commit', { requestId: asRequestId('org-03-canon'), changes: nestedChangesA }))
      expect(cA.replayed).toBe(false)
      const cReordered = unwrapOk(
        await owner.command('commit', { requestId: asRequestId('org-03-canon'), changes: nestedChangesReorderedKeys }),
      )
      expect(cReordered.replayed).toBe(true)
      const cDiffArray = await owner.command('commit', {
        requestId: asRequestId('org-03-canon'),
        changes: nestedChangesA.toReversed(),
      })
      expect(cDiffArray.ok).toBe(false)
      if (!cDiffArray.ok) expect(cDiffArray.error.code).toBe('CONFLICT')

      const dup = unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('org-03-commit-1'),
          expectedRevision: 1,
          changes,
        }),
      )
      expect(dup.replayed).toBe(true)

      const conflict = await owner.command('commit', {
        requestId: asRequestId('org-03-commit-1'),
        expectedRevision: 1,
        changes: [],
      })
      expect(conflict.ok).toBe(false)
      if (!conflict.ok) expect(conflict.error.code).toBe('CONFLICT')

      // m4: SQLite foreign-key error maps to stable v1 NOT_FOUND ResultV1
      const fkErr = await owner.command('commit', {
        requestId: asRequestId('org-03-fk'),
        changes: [{ kind: 'addMember', memberId: 'nonexistent_participant', scopeId: DEFAULT_PERSONAL_SCOPE_ID }],
      })
      expect(fkErr.ok).toBe(false)
      if (!fkErr.ok) expect(fkErr.error.code).toBe('NOT_FOUND')

      const auditPage = unwrapOk(await owner.query('audit', {}))
      expect(auditPage.items.length).toBeGreaterThanOrEqual(1)
      expect(isIsoTimestamp(auditPage.items[0]?.at)).toBe(true)

      return { auditEntries: auditPage.items.length, defaultPersonalOrg: true, dbMode: '0600' }
    } finally {
      db.close()
    }
      },
    )
  })

  it('ORG-01: keeps stable participant across session replacement while invalidating old binding epoch and ending subscriptions', async () => {
    await withOrgEvidence(
      {
        testId: 'ORG-01',
        expected: 'stable participant across session replacement, old epoch invalidated, subscriptions ended, new epoch authorized',
        notes: 'Deterministic contract suite for @conductable/organization (ORG-01).',
      },
      async () => {
        const { db, access, runtime } = setupOrg()
    try {
      const tokens = new Map<string, { endpointRef: string; epoch: number }>()
      access.register('ingress', {
        id: TEST_INGRESS,
        accepts: ['endpointBinding'],
        async verify(cred) {
          return cred.kind === 'endpointBinding' ? tokens.get(cred.token) : undefined
        },
      })

      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('org-01-setup'),
          changes: [
            { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead' },
            { kind: 'createScope', id: 's_proj', name: 'Project', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'addMember', memberId: 'p_lead', scopeId: 's_proj' },
            { kind: 'grantCapability', principalId: 'p_lead', capability: 'messaging.send', scopeId: 's_proj' },
          ],
        }),
      )

      const b1 = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('bind-1'),
          participantId: 'p_lead',
          endpointRef: 'dsh:session-A',
        }),
      )
      expect(b1.epoch).toBe(1)
      tokens.set('tok-1', { endpointRef: 'dsh:session-A', epoch: 1 })

      const leadClient1 = unwrapOk(
        await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-1' }),
      )
      let invalidated = false
      let eventsReceived = 0
      leadClient1.onInvalidated(() => { invalidated = true })
      leadClient1.organization.subscribe(() => { eventsReceived++ })
      expect(
        unwrapOk(await leadClient1.organization.query('explainAuthority', { action: 'messaging.send', scopeId: 's_proj' })).allowed,
      ).toBe(true)

      // Replace binding -> epoch 2 invalidates client 1 immediately and ends its subscription
      const b2 = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('bind-2'),
          participantId: 'p_lead',
          endpointRef: 'dsh:session-B',
        }),
      )
      expect(b2.epoch).toBe(2)
      expect(invalidated).toBe(true)
      expect(leadClient1.check().ok).toBe(false)
      const staleRes = await leadClient1.organization.query('explainAuthority', { action: 'messaging.send', scopeId: 's_proj' })
      expect(staleRes.ok).toBe(false)
      if (!staleRes.ok) expect(staleRes.error.code).toBe('FORBIDDEN')

      const eventsBefore = eventsReceived
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('org-01-after-replace'),
          changes: [{ kind: 'createParticipant', id: 'p_after', participantKind: 'agent', name: 'After' }],
        }),
      )
      expect(eventsReceived).toBe(eventsBefore)

      // Re-authenticating with old token fails closed; resolveBinding distinguishes never-bound (NOT_FOUND) vs revoked/replaced (FORBIDDEN)
      const reauthOld = await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-1' })
      expect(reauthOld.ok).toBe(false)
      const neverBound = await runtime.authority.resolveBinding({ endpointRef: 'codex:never-bound' })
      expect(neverBound.ok).toBe(false)
      if (!neverBound.ok) expect(neverBound.error.code).toBe('NOT_FOUND')
      const replacedBound = await runtime.authority.resolveBinding({ endpointRef: 'dsh:session-A' })
      expect(replacedBound.ok).toBe(false)
      if (!replacedBound.ok) expect(replacedBound.error.code).toBe('FORBIDDEN')
      tokens.set('tok-2', { endpointRef: 'dsh:session-B', epoch: 2 })
      const leadClient2 = unwrapOk(
        await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-2' }),
      )
      expect(
        unwrapOk(await leadClient2.organization.query('explainAuthority', { action: 'messaging.send', scopeId: 's_proj' })).allowed,
      ).toBe(true)

      return { neverBoundCode: 'NOT_FOUND', replacedCode: 'FORBIDDEN', newEpochAuthorized: true }
    } finally {
      db.close()
    }
      },
    )
  })

  it('ORG-02: supports N-level acyclic management (>= 5 depth), rejects cycles, allows cross-group membership, and filters report recipients', async () => {
    await withOrgEvidence(
      {
        testId: 'ORG-02',
        expected: 'N-level acyclic management (>=5 depth), cycle rejection, cross-group membership, report recipient filtering',
        notes: 'Deterministic contract suite for @conductable/organization (ORG-02).',
      },
      async () => {
        const { db, access } = setupOrg()
    try {
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      const depth = 5
      const setupChanges: OrganizationEditV1[] = [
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
      unwrapOk(await owner.command('commit', { requestId: asRequestId('org-02-tree'), changes: setupChanges }))

      const cycleRes = await owner.command('commit', {
        requestId: asRequestId('org-02-cycle'),
        changes: [{ kind: 'setManager', memberId: 'p_0', managerId: 'p_4', scopeId: 's_eng' }],
      })
      expect(cycleRes.ok).toBe(false)
      if (!cycleRes.ok) expect(cycleRes.error.code).toBe('CONFLICT')

      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('org-02-reassign'),
          changes: [{ kind: 'setManager', memberId: 'p_4', managerId: 'p_1', scopeId: 's_eng', expectedRevision: 1 }],
        }),
      )
      const mgrEdges = unwrapOk(await owner.query('relations', { scopeId: 's_eng', kind: 'manages', to: 'p_4' })).items
      expect(mgrEdges).toHaveLength(1)
      expect(mgrEdges[0]?.from).toBe('p_1')

      const missingRes = unwrapOk(
        await owner.query('resolveReportRecipients', {
          scopeId: 's_sec',
          subjectParticipantId: 'p_4',
          taskExplicitRecipients: ['missing'],
        }),
      )
      expect(missingRes.deadLetter).toBe(true)
      expect(missingRes.recipients).toEqual([])

      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('org-02-res-only'),
          changes: [
            { kind: 'createParticipant', id: 'p_res_only', participantKind: 'agent', name: 'Resource Only' },
            { kind: 'grantCapability', principalId: 'p_res_only', capability: 'read', scopeId: 's_sec', resourceRef: 'one' },
          ],
        }),
      )
      const resOnlyReport = unwrapOk(
        await owner.query('resolveReportRecipients', {
          scopeId: 's_sec',
          subjectParticipantId: 'p_4',
          taskExplicitRecipients: ['p_res_only'],
        }),
      )
      expect(resOnlyReport.deadLetter).toBe(true)
      expect(resOnlyReport.recipients).toEqual([])

      const secRoute = unwrapOk(
        await owner.query('resolveReportRecipients', {
          scopeId: 's_eng',
          subjectParticipantId: 'p_4',
          eventCategory: 'security',
        }),
      )
      expect(secRoute.recipients).toEqual([DEFAULT_OWNER_PARTICIPANT_ID])

      return { managementDepthTested: 5, cycleRejected: true, securityRouteRecipients: secRoute.recipients }
    } finally {
      db.close()
    }
      },
    )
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
        const runtime = createOrganizationRuntime({ repository: repo, clock: () => 1_000 })
        const access = createTestAccessService()
        access.register('authority', runtime.authority)
        access.register('view', runtime.viewProvider)
        const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization

        const res = unwrapOk(
          await owner.command('commit', {
            requestId: asRequestId('after-org-mig'),
            changes: [{ kind: 'createParticipant', id: 'p_after', participantKind: 'agent', name: 'After' }],
          }),
        )
        expect(res.appliedCount).toBe(1)

        // m4: BEGIN IMMEDIATE write-lock failure maps to UNAVAILABLE ResultV1
        migrated.exec('PRAGMA busy_timeout = 10')
        const locker = new DatabaseSync(filePath)
        try {
          locker.exec('BEGIN IMMEDIATE')
          locker.exec("INSERT INTO outbox (id, event_kind, payload_json, created_at) VALUES ('lock_1', 'test', '{}', 1)")
          const lockedRes = await owner.command('commit', {
            requestId: asRequestId('locked-commit'),
            changes: [{ kind: 'createParticipant', id: 'p_locked', participantKind: 'agent', name: 'Locked' }],
          })
          expect(lockedRes.ok).toBe(false)
          if (!lockedRes.ok) expect(lockedRes.error.code).toBe('UNAVAILABLE')
          locker.exec('ROLLBACK')
        } finally {
          locker.close()
        }

        // m4: public read SQLite error maps to UNAVAILABLE ResultV1
        migrated.exec('DROP TABLE audit_records')
        const readRes = await owner.query('audit', {})
        expect(readRes.ok).toBe(false)
        if (!readRes.ok) expect(readRes.error.code).toBe('UNAVAILABLE')
      } finally {
        migrated.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
