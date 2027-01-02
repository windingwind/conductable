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
import { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY, type AccessServiceV1, type IngressId } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, isIsoTimestamp, toIsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import { ORGANIZATION_SERVICE_KEY, type OrganizationEditV1 } from '../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type RestartRecoveryStageV1,
} from '../../packages/api-v1/src/session/index.js'
import { describe, expect, it } from 'vitest'
import { writeProbeEvidence } from '../probes/support/index.js'
import {
  DEFAULT_OWNER_ENDPOINT_REF,
  DEFAULT_OWNER_PARTICIPANT_ID,
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  apply as applyOrganizationPlugin,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { apply as applySessionPlugin } from '../../packages/session/src/index.js'
import { createTestAccessService, unwrapOk } from './access-fixture.js'

const OWNER_CRED = { kind: 'localOwner' as const, secret: 'test-local-owner-secret' }
const TEST_INGRESS = 'ingress:test' as IngressId
const SQLITE_VERSION = process.versions['sqlite'] ?? 'unknown'

async function withOrgEvidence(
  spec: { readonly testId: string; readonly expected: string; readonly notes: string },
  run: () => Promise<Record<string, unknown>>,
): Promise<void> {
  let actual: Record<string, unknown> = {}
  let passed = false
  try {
    actual = await run()
    passed = true
  } finally {
    writeProbeEvidence({
      requirement: 'R02',
      testId: spec.testId,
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

function makeStage2FakeCtx() {
  const provided = new Map<string, unknown>()
  const disposers: Array<() => Promise<void> | void> = []
  const ctx = {
    get: (k: string) => provided.get(k),
    provide: (k: string, v: unknown) => {
      provided.set(k, v)
    },
    effect: (fn: () => () => Promise<void> | void) => {
      disposers.push(fn())
    },
    logger: { warn: () => {} },
  } as unknown as Context
  return { ctx, provided, disposers }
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
        expect((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(3)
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

  it('W2 (ADR-0010): supports bounded non-owner task-scoped grant delegation and scoped grant revocation without self-escalation', async () => {
    const now = 10_000
    const { db, access } = setupOrg(() => now)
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
          requestId: asRequestId('w2-del-setup'),
          changes: [
            { kind: 'createScope', id: 's_proj', name: 'Project', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createParticipant', id: 'p_lead', participantKind: 'agent', name: 'Lead' },
            { kind: 'createParticipant', id: 'p_worker', participantKind: 'agent', name: 'Worker' },
            { kind: 'createParticipant', id: 'p_cleaner', participantKind: 'service', name: 'Cleanup Worker' },
            { kind: 'grantCapability', principalId: 'p_lead', capability: 'organization.commit', scopeId: 's_proj' },
            { kind: 'grantCapability', principalId: 'p_lead', capability: 'organization.delegateGrant', scopeId: 's_proj' },
            { kind: 'grantCapability', principalId: 'p_lead', capability: 'coordination.task.read', scopeId: 's_proj' },
            { kind: 'grantCapability', principalId: 'p_cleaner', capability: 'organization.grant.revoke', scopeId: 's_proj' },
          ],
        }),
      )

      const leadBind = unwrapOk(await owner.command('bindEndpoint', { requestId: asRequestId('w2-bind-lead'), participantId: 'p_lead', endpointRef: 'dsh:lead-1' }))
      const workerBind = unwrapOk(await owner.command('bindEndpoint', { requestId: asRequestId('w2-bind-worker'), participantId: 'p_worker', endpointRef: 'dsh:worker-1' }))
      const cleanerBind = unwrapOk(await owner.command('bindEndpoint', { requestId: asRequestId('w2-bind-cleaner'), participantId: 'p_cleaner', endpointRef: 'service:coord-cleaner' }))
      tokens.set('tok-lead', { endpointRef: 'dsh:lead-1', epoch: leadBind.epoch })
      tokens.set('tok-worker', { endpointRef: 'dsh:worker-1', epoch: workerBind.epoch })
      tokens.set('tok-cleaner', { endpointRef: 'service:coord-cleaner', epoch: cleanerBind.epoch })

      const lead = unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-lead' })).organization
      const worker = unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-worker' })).organization
      const cleaner = unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-cleaner' })).organization

      // Bounded delegation succeeds: subset of caller rights, concrete resourceRef, future expiresAt
      const okGrant = unwrapOk(
        await lead.command('commit', {
          requestId: asRequestId('w2-del-ok'),
          changes: [{
            kind: 'grantCapability',
            id: 'g_task_1',
            principalId: 'p_worker',
            capability: 'coordination.task.read',
            scopeId: 's_proj',
            resourceRef: 'task:t_1',
            expiresAt: toIsoTimestamp(now + 60_000),
          }],
        }),
      )
      expect(okGrant.appliedCount).toBe(1)
      expect(
        unwrapOk(await worker.query('explainAuthority', { action: 'coordination.task.read', scopeId: 's_proj', resourceRef: 'task:t_1' })).allowed,
      ).toBe(true)

      // Self-escalation attempts MUST be refused with FORBIDDEN
      const unheldCap = await lead.command('commit', {
        requestId: asRequestId('w2-del-unheld'),
        changes: [{
          kind: 'grantCapability',
          principalId: 'p_worker',
          capability: 'coordination.task.complete',
          scopeId: 's_proj',
          resourceRef: 'task:t_1',
          expiresAt: toIsoTimestamp(now + 60_000),
        }],
      })
      expect(unheldCap.ok).toBe(false)
      if (!unheldCap.ok) expect(unheldCap.error.code).toBe('FORBIDDEN')

      const wildcardCap = await lead.command('commit', {
        requestId: asRequestId('w2-del-wildcard'),
        changes: [{
          kind: 'grantCapability',
          principalId: 'p_worker',
          capability: '*',
          scopeId: 's_proj',
          resourceRef: 'task:t_1',
          expiresAt: toIsoTimestamp(now + 60_000),
        }],
      })
      expect(wildcardCap.ok).toBe(false)
      if (!wildcardCap.ok) expect(wildcardCap.error.code).toBe('FORBIDDEN')

      const missingResource = await lead.command('commit', {
        requestId: asRequestId('w2-del-no-res'),
        changes: [{
          kind: 'grantCapability',
          principalId: 'p_worker',
          capability: 'coordination.task.read',
          scopeId: 's_proj',
          expiresAt: toIsoTimestamp(now + 60_000),
        }],
      })
      expect(missingResource.ok).toBe(false)
      if (!missingResource.ok) expect(missingResource.error.code).toBe('FORBIDDEN')

      const missingExpiry = await lead.command('commit', {
        requestId: asRequestId('w2-del-no-exp'),
        changes: [{
          kind: 'grantCapability',
          principalId: 'p_worker',
          capability: 'coordination.task.read',
          scopeId: 's_proj',
          resourceRef: 'task:t_1',
        }],
      })
      expect(missingExpiry.ok).toBe(false)
      if (!missingExpiry.ok) expect(missingExpiry.error.code).toBe('FORBIDDEN')

      // Unrelated worker cannot revoke the grant
      const workerRev = await worker.command('revoke', {
        requestId: asRequestId('w2-worker-rev'),
        target: { kind: 'grant', grantId: 'g_task_1' },
      })
      expect(workerRev.ok).toBe(false)
      if (!workerRev.ok) expect(workerRev.error.code).toBe('FORBIDDEN')

      // Scoped organization.grant.revoke holder (non-owner service client) CAN revoke the task grant,
      // and retrying the exact revoke request after deletion replays the receipt idempotently
      const cleanerRev = unwrapOk(
        await cleaner.command('revoke', {
          requestId: asRequestId('w2-cleaner-rev'),
          target: { kind: 'grant', grantId: 'g_task_1' },
        }),
      )
      expect(cleanerRev.revoked).toBe(true)
      expect(cleanerRev.replayed).toBe(false)
      const cleanerRevRetry = unwrapOk(
        await cleaner.command('revoke', {
          requestId: asRequestId('w2-cleaner-rev'),
          target: { kind: 'grant', grantId: 'g_task_1' },
        }),
      )
      expect(cleanerRevRetry.revoked).toBe(true)
      expect(cleanerRevRetry.replayed).toBe(true)
      expect(
        unwrapOk(await worker.query('explainAuthority', { action: 'coordination.task.read', scopeId: 's_proj', resourceRef: 'task:t_1' })).allowed,
      ).toBe(false)

      // Project-only committer (p_lead, no root commit grant) can revoke its own grant via commit/revokeGrant,
      // and retrying that commit replays the receipt after deletion
      unwrapOk(
        await lead.command('commit', {
          requestId: asRequestId('w2-del-ok-2'),
          changes: [{
            kind: 'grantCapability',
            id: 'g_task_2',
            principalId: 'p_worker',
            capability: 'coordination.task.read',
            scopeId: 's_proj',
            resourceRef: 'task:t_2',
            expiresAt: toIsoTimestamp(now + 60_000),
          }],
        }),
      )
      const leadCommitRev = unwrapOk(
        await lead.command('commit', {
          requestId: asRequestId('w2-lead-commit-rev'),
          changes: [{ kind: 'revokeGrant', grantId: 'g_task_2' }],
        }),
      )
      expect(leadCommitRev.appliedCount).toBe(1)
      expect(leadCommitRev.replayed).toBe(false)
      const leadCommitRevRetry = unwrapOk(
        await lead.command('commit', {
          requestId: asRequestId('w2-lead-commit-rev'),
          changes: [{ kind: 'revokeGrant', grantId: 'g_task_2' }],
        }),
      )
      expect(leadCommitRevRetry.appliedCount).toBe(1)
      expect(leadCommitRevRetry.replayed).toBe(true)

      // Non-owner CANNOT revoke an owner-issued deny grant
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('w2-owner-deny-grant'),
          changes: [{ kind: 'grantCapability', id: 'g_owner_deny', principalId: 'p_cleaner', capability: 'messaging.send', scopeId: 's_proj', effect: 'deny' }],
        }),
      )
      const revokeDeny = await cleaner.command('revoke', {
        requestId: asRequestId('w2-cleaner-rev-deny'),
        target: { kind: 'grant', grantId: 'g_owner_deny' },
      })
      expect(revokeDeny.ok).toBe(false)
      if (!revokeDeny.ok) expect(revokeDeny.error.code).toBe('FORBIDDEN')

      // Delegation expiry cap (ADR-0007 §6): cannot outlive delegator's covering capability or delegateGrant expiry
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('w2-temp-cap-setup'),
          changes: [
            { kind: 'createParticipant', id: 'p_temp_del', participantKind: 'agent', name: 'Temp Delegator' },
            { kind: 'grantCapability', principalId: 'p_temp_del', capability: 'organization.commit', scopeId: 's_proj' },
            { kind: 'grantCapability', principalId: 'p_temp_del', capability: 'organization.delegateGrant', scopeId: 's_proj', expiresAt: toIsoTimestamp(now + 20_000) },
            { kind: 'grantCapability', principalId: 'p_temp_del', capability: 'deploy', scopeId: 's_proj', resourceRef: 'repo:x', expiresAt: toIsoTimestamp(now + 30_000) },
          ],
        }),
      )
      const tempBind = unwrapOk(await owner.command('bindEndpoint', { requestId: asRequestId('w2-bind-temp'), participantId: 'p_temp_del', endpointRef: 'dsh:temp-del-1' }))
      tokens.set('tok-temp', { endpointRef: 'dsh:temp-del-1', epoch: tempBind.epoch })
      const tempDel = unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-temp' })).organization

      const exceedDelExp = await tempDel.command('commit', {
        requestId: asRequestId('w2-exceed-del-exp'),
        changes: [{
          kind: 'grantCapability',
          principalId: 'p_worker',
          capability: 'deploy',
          scopeId: 's_proj',
          resourceRef: 'repo:x',
          expiresAt: toIsoTimestamp(now + 25_000),
        }],
      })
      expect(exceedDelExp.ok).toBe(false)
      if (!exceedDelExp.ok) expect(exceedDelExp.error.code).toBe('FORBIDDEN')

      const withinBothExp = unwrapOk(
        await tempDel.command('commit', {
          requestId: asRequestId('w2-within-both-exp'),
          changes: [{
            kind: 'grantCapability',
            principalId: 'p_worker',
            capability: 'deploy',
            scopeId: 's_proj',
            resourceRef: 'repo:x',
            expiresAt: toIsoTimestamp(now + 20_000),
          }],
        }),
      )
      expect(withinBothExp.appliedCount).toBe(1)

      // Policy-only authority with no covering allow grant cannot delegate (fail closed)
      const { db: db2, access: access2, runtime: rt2 } = setupOrg(() => now)
      try {
        const toks2 = new Map<string, { endpointRef: string; epoch: number }>()
        access2.register('ingress', {
          id: TEST_INGRESS,
          accepts: ['endpointBinding'],
          async verify(cred) {
            return cred.kind === 'endpointBinding' ? toks2.get(cred.token) : undefined
          },
        })
        const owner2 = unwrapOk(await access2.authenticate(OWNER_CRED)).organization
        unwrapOk(
          await owner2.command('commit', {
            requestId: asRequestId('w2-pol-setup'),
            changes: [
              { kind: 'createParticipant', id: 'p_pol', participantKind: 'agent', name: 'Policy Only' },
              { kind: 'createParticipant', id: 'p_dst', participantKind: 'agent', name: 'Dest' },
              { kind: 'grantCapability', principalId: 'p_pol', capability: 'organization.commit', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
              { kind: 'grantCapability', principalId: 'p_pol', capability: 'organization.delegateGrant', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            ],
          }),
        )
        const polBind = unwrapOk(await owner2.command('bindEndpoint', { requestId: asRequestId('w2-bind-pol'), participantId: 'p_pol', endpointRef: 'dsh:pol-1' }))
        toks2.set('tok-pol', { endpointRef: 'dsh:pol-1', epoch: polBind.epoch })
        const disposePol = rt2.registry.register('policy', {
          id: 'allow-deploy-policy',
          name: 'Allow Deploy',
          evaluate(req) {
            return req.action === 'deploy' ? { effect: 'allow', reason: 'policy-allow' } : undefined
          },
        })
        try {
          const polClient = unwrapOk(await access2.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-pol' })).organization
          const polDel = await polClient.command('commit', {
            requestId: asRequestId('w2-pol-del'),
            changes: [{
              kind: 'grantCapability',
              principalId: 'p_dst',
              capability: 'deploy',
              scopeId: DEFAULT_PERSONAL_SCOPE_ID,
              resourceRef: 'repo:x',
              expiresAt: toIsoTimestamp(now + 10_000),
            }],
          })
          expect(polDel.ok).toBe(false)
          if (!polDel.ok) expect(polDel.error.code).toBe('FORBIDDEN')
        } finally {
          disposePol()
        }
      } finally {
        db2.close()
      }
    } finally {
      db.close()
    }
  })

  it('W2 (ADR-0013): validates canonical channel EndpointRefs on bindEndpoint and rejects group/chat/guild IDs', async () => {
    const { db, access } = setupOrg()
    try {
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('w2-ch-human'),
          changes: [{ kind: 'createParticipant', id: 'p_human', participantKind: 'human', name: 'Alice' }],
        }),
      )

      const tgOk = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('w2-bind-tg'),
          participantId: 'p_human',
          endpointRef: 'telegram:bot42:1001',
        }),
      )
      expect(tgOk.epoch).toBe(1)

      const dcOk = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('w2-bind-dc'),
          participantId: 'p_human',
          endpointRef: 'discord:app99:88776655',
        }),
      )
      expect(dcOk.epoch).toBeGreaterThanOrEqual(1)

      for (const badRef of ['telegram:bot42:-100123456', 'telegram:group:123', 'discord:guild:456', 'discord:channel:789', 'telegram:bot42']) {
        const res = await owner.command('bindEndpoint', {
          requestId: asRequestId(`w2-bind-bad-${badRef}`),
          participantId: 'p_human',
          endpointRef: badRef,
        })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('INVALID')
      }
    } finally {
      db.close()
    }
  })

  it('ADR-0012 §4: loads authority only in Stage 2 (identity-grants), fails closed without partial registration on Stage 2 error, and cleans up on dispose', async () => {
    interface StageHandle {
      start(stage: RestartRecoveryStageV1): void
      complete(stage: RestartRecoveryStageV1, outcome: 'ready' | 'degraded' | 'failed'): void
    }
    interface ReporterRegistry {
      registerOwner(ownerId: string, stages: readonly RestartRecoveryStageV1[]): StageHandle
    }

    // 1. Order: no authority is registered while Stage 1 (migration-backup) is still running;
    //    once Stage 1 completes ready, Stage 2 seeds personal org, registers authority/view, and completes ready.
    {
      const { ctx, provided, disposers } = makeStage2FakeCtx()
      applySessionPlugin(ctx, { dbPath: ':memory:' })
      const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      const registry = provided.get('__conductableRecoveryGateReporterRegistry') as ReporterRegistry
      const access = provided.get(ACCESS_SERVICE_KEY) as AccessServiceV1
      const blocker = registry.registerOwner('test-stage1-blocker', ['migration-backup'])
      blocker.start('migration-backup')

      access.register('ingress', {
        id: TEST_INGRESS,
        accepts: ['endpointBinding'],
        async verify() {
          return { endpointRef: DEFAULT_OWNER_ENDPOINT_REF, epoch: 1 }
        },
      })

      applyOrganizationPlugin(ctx, { dbPath: ':memory:' })
      try {
        await Promise.resolve()
        // Stage 1 still blocked -> OrganizationRegistryV1 is provided for Stage 1 peers,
        // while Stage 2 stays pending and authority is NOT yet registered (fails closed with UNAVAILABLE)
        expect(gate.snapshot().stages[0]?.status).toBe('running')
        expect(gate.snapshot().stages[1]?.status).toBe('pending')
        expect(provided.get(ORGANIZATION_SERVICE_KEY)).toBeDefined()
        const beforeStage2 = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: TEST_INGRESS,
          token: 'tok-before',
        })
        expect(beforeStage2.ok).toBe(false)
        if (!beforeStage2.ok) expect(beforeStage2.error.code).toBe('UNAVAILABLE')

        // Release Stage 1 -> Stage 2 runs ensureDefaultPersonalOrg + registers authority/view and becomes ready
        blocker.complete('migration-backup', 'ready')
        const stage2 = await gate.waitFor('identity-grants')
        expect(stage2.status).toBe('ready')
        const afterStage2 = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: TEST_INGRESS,
          token: 'tok-after',
        })
        expect(afterStage2.ok).toBe(true)

        // Dispose unregisters authority cleanly
        for (const d of disposers.splice(0)) await d()
        const afterDispose = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: TEST_INGRESS,
          token: 'tok-disposed',
        })
        expect(afterDispose.ok).toBe(false)
        if (!afterDispose.ok) expect(afterDispose.error.code).toBe('UNAVAILABLE')
      } finally {
        for (const d of disposers) await d()
      }
    }

    // 2. Stage 2 failure (e.g. view registration throws after authority registered, or DB write fails):
    //    rolls back any partial authority registration, marks Stage 2 failed, and keeps later stages pending.
    {
      const { ctx, provided, disposers } = makeStage2FakeCtx()
      applySessionPlugin(ctx, { dbPath: ':memory:' })
      const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      const realAccess = provided.get(ACCESS_SERVICE_KEY) as AccessServiceV1

      realAccess.register('ingress', {
        id: TEST_INGRESS,
        accepts: ['endpointBinding'],
        async verify() {
          return { endpointRef: DEFAULT_OWNER_ENDPOINT_REF, epoch: 1 }
        },
      })

      // Wrap access so 'authority' registers first and 'view' throws an Error whose `name` getter also throws,
      // proving both partial rollback and resilience against hostile error getters.
      const failingAccess: AccessServiceV1 = {
        apiVersion: realAccess.apiVersion,
        authenticate: realAccess.authenticate.bind(realAccess),
        register(kind: string, item: unknown) {
          if (kind === 'view') {
            const hostile = new Error('injected-stage2-view-failure')
            Object.defineProperty(hostile, 'name', {
              get() {
                throw new Error('hostile-name-getter')
              },
            })
            throw hostile
          }
          return (realAccess.register as (k: string, v: unknown) => () => void)(kind, item)
        },
      }
      provided.set(ACCESS_SERVICE_KEY, failingAccess)

      applyOrganizationPlugin(ctx, { dbPath: ':memory:' })
      try {
        const stage2 = await gate.waitFor('identity-grants')
        expect(stage2.status).toBe('failed')
        expect(gate.snapshot().stages.slice(2).map(s => s.status)).toEqual([
          'pending',
          'pending',
          'pending',
          'pending',
        ])
        // Partial authority registration was rolled back -> authenticate fails closed with UNAVAILABLE
        const authRes = await realAccess.authenticate({
          kind: 'endpointBinding',
          ingressId: TEST_INGRESS,
          token: 'tok-fail',
        })
        expect(authRes.ok).toBe(false)
        if (!authRes.ok) expect(authRes.error.code).toBe('UNAVAILABLE')
      } finally {
        for (const d of disposers) await d()
      }
    }

    // 3. Dispose before Stage 1 completes aborts Stage 2 cleanly without registering authority
    {
      const { ctx, provided, disposers } = makeStage2FakeCtx()
      applySessionPlugin(ctx, { dbPath: ':memory:' })
      const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      const registry = provided.get('__conductableRecoveryGateReporterRegistry') as ReporterRegistry
      const access = provided.get(ACCESS_SERVICE_KEY) as AccessServiceV1
      const blocker = registry.registerOwner('test-stage1-dispose-blocker', ['migration-backup'])
      blocker.start('migration-backup')

      access.register('ingress', {
        id: TEST_INGRESS,
        accepts: ['endpointBinding'],
        async verify() {
          return { endpointRef: DEFAULT_OWNER_ENDPOINT_REF, epoch: 1 }
        },
      })

      applyOrganizationPlugin(ctx, { dbPath: ':memory:' })
      // Dispose org plugin (last disposer) while Stage 1 is still blocked
      const orgDisposer = disposers.pop()
      await orgDisposer?.()
      blocker.complete('migration-backup', 'ready')
      await gate.waitFor('migration-backup')
      await Promise.resolve()
      try {
        expect(gate.snapshot().stages[0]?.status).toBe('ready')
        expect(gate.snapshot().stages[1]?.status).toBe('pending')
        const authRes = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: TEST_INGRESS,
          token: 'tok-aborted',
        })
        expect(authRes.ok).toBe(false)
        if (!authRes.ok) expect(authRes.error.code).toBe('UNAVAILABLE')
      } finally {
        for (const d of disposers) await d()
      }
    }

    // 4. Gated startup without conductableAccessV1 fails Stage 2 closed and keeps Stages 3–6 pending
    {
      const { ctx, provided, disposers } = makeStage2FakeCtx()
      applySessionPlugin(ctx, { dbPath: ':memory:' })
      const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      provided.delete(ACCESS_SERVICE_KEY)

      applyOrganizationPlugin(ctx, { dbPath: ':memory:' })
      try {
        const stage2 = await gate.waitFor('identity-grants')
        expect(stage2.status).toBe('failed')
        expect(gate.snapshot().stages.slice(2).map(s => s.status)).toEqual([
          'pending',
          'pending',
          'pending',
          'pending',
        ])
      } finally {
        for (const d of disposers) await d()
      }
    }

    // 5. Visible gate without internal reporter registry while Stage 1 is still running fails closed (no sync activation)
    {
      const { ctx, provided, disposers } = makeStage2FakeCtx()
      applySessionPlugin(ctx, { dbPath: ':memory:' })
      const gate = provided.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      const registry = provided.get('__conductableRecoveryGateReporterRegistry') as ReporterRegistry
      const access = provided.get(ACCESS_SERVICE_KEY) as AccessServiceV1
      const blocker = registry.registerOwner('test-stage1-no-reporter', ['migration-backup'])
      blocker.start('migration-backup')
      provided.delete('__conductableRecoveryGateReporterRegistry')

      access.register('ingress', {
        id: TEST_INGRESS,
        accepts: ['endpointBinding'],
        async verify() {
          return { endpointRef: DEFAULT_OWNER_ENDPOINT_REF, epoch: 1 }
        },
      })

      applyOrganizationPlugin(ctx, { dbPath: ':memory:' })
      try {
        await Promise.resolve()
        expect(gate.snapshot().stages[0]?.status).toBe('running')
        const authRes = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: TEST_INGRESS,
          token: 'tok-norep',
        })
        expect(authRes.ok).toBe(false)
        if (!authRes.ok) expect(authRes.error.code).toBe('UNAVAILABLE')
      } finally {
        for (const d of disposers) await d()
      }
    }

    // 6. Cordis peer declaring `[ORGANIZATION_SERVICE_KEY]: { required: false }` activates during Stage 1,
    //    joins `migration-backup`, and when it fails Stage 1, Stage 2 stays pending with zero authority registered.
    {
      const cordisCtx = new Context()
      let peerStage1Joined = false
      applySessionPlugin(cordisCtx, { dbPath: ':memory:' })
      const rootReg = (cordisCtx as unknown as { get(k: string): ReporterRegistry | undefined }).get(
        '__conductableRecoveryGateReporterRegistry',
      )
      const stage1Blocker = rootReg?.registerOwner('test-cordis-stage1-holder', ['migration-backup'])
      stage1Blocker?.start('migration-backup')
      const orgFork = cordisCtx.plugin({
        name: 'conductable-organization',
        inject: {
          [ACCESS_SERVICE_KEY]: { required: false },
          [RECOVERY_GATE_SERVICE_KEY]: { required: false },
        },
        apply: c => applyOrganizationPlugin(c, { dbPath: ':memory:' }),
      })
      // Mount a Stage 1 peer declaring `[ORGANIZATION_SERVICE_KEY]: { required: false }` (matching
      // @conductable/coordination's top-level inject): because organization provides
      // conductableOrganizationV1 synchronously in Stage 1, the peer activates while Stage 1 is
      // still open and joins `migration-backup` before Stage 2 runs.
      const peerFork = cordisCtx.plugin({
        name: 'test-stage1-org-peer',
        inject: {
          [ORGANIZATION_SERVICE_KEY]: { required: false },
          [RECOVERY_GATE_SERVICE_KEY]: { required: false },
        },
        apply(c) {
          const g = c.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
          const reg = (c as unknown as { get(k: string): ReporterRegistry | undefined }).get(
            '__conductableRecoveryGateReporterRegistry',
          )
          const s1 = g?.snapshot().stages.find(s => s.stage === 'migration-backup')?.status
          if (reg && (s1 === 'pending' || s1 === 'running')) {
            peerStage1Joined = true
            const h = reg.registerOwner('test-stage1-org-peer', ['migration-backup'])
            h.start('migration-backup')
            h.complete('migration-backup', 'failed')
          }
        },
      })
      try {
        await Promise.all([orgFork.await(), peerFork.await()])
        const gate = cordisCtx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
        const access = cordisCtx.get(ACCESS_SERVICE_KEY) as AccessServiceV1
        expect(gate).toBeDefined()
        const stage1 = await gate.waitFor('migration-backup')
        expect(peerStage1Joined).toBe(true)
        expect(stage1.status).toBe('failed')
        expect(gate.snapshot().stages.slice(1).map(s => s.status)).toEqual([
          'pending',
          'pending',
          'pending',
          'pending',
          'pending',
        ])
        access.register('ingress', {
          id: TEST_INGRESS,
          accepts: ['endpointBinding'],
          async verify() {
            return { endpointRef: DEFAULT_OWNER_ENDPOINT_REF, epoch: 1 }
          },
        })
        const authRes = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: TEST_INGRESS,
          token: 'tok-peer-s1',
        })
        expect(authRes.ok).toBe(false)
        if (!authRes.ok) expect(authRes.error.code).toBe('UNAVAILABLE')
      } finally {
        await peerFork.dispose()
        await orgFork.dispose()
      }
    }
  })
})
