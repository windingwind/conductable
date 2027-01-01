/**
 * Contract tests for `@conductable/organization` declarative templates
 * (`personal-default`, `team-two-level-conductor`; ADR-0015; R06, R07, E06).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { IngressId } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, toIsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import {
  PERSONAL_DEFAULT_TEMPLATE_ID,
  TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
  asTemplateId,
  type OrganizationTemplateV1,
} from '../../packages/api-v1/src/organization/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { createTestAccessService, unwrapOk } from './access-fixture.js'

const OWNER_CRED = { kind: 'localOwner' as const, secret: 'test-local-owner-secret' }
const TEST_INGRESS = 'test:tpl-ingress' as IngressId

describe('W2 (ADR-0015): @conductable/organization declarative templates (E06)', () => {
  it('lists built-in templates, previews and applies personal-default and team-two-level-conductor idempotently, and preserves user renames, additions, and revocations/removals', async () => {
    const db = openOrganizationDb(':memory:')
    try {
      const repo = new OrganizationRepository(db)
      repo.ensureDefaultPersonalOrg()
      const runtime = createOrganizationRuntime({ repository: repo })
      const access = createTestAccessService()
      access.register('authority', runtime.authority)
      access.register('view', runtime.viewProvider)
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization

      // 1. listTemplates returns exactly the two R1 built-in templates
      const listed = unwrapOk(await owner.query('listTemplates', {}))
      expect(listed.builtin.map(t => t.id)).toEqual([
        PERSONAL_DEFAULT_TEMPLATE_ID,
        TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
      ])
      expect(listed.applied).toEqual([])

      // 2. Preview & apply personal-default
      const personalPreview = unwrapOk(
        await owner.query('previewTemplate', {
          templateId: PERSONAL_DEFAULT_TEMPLATE_ID,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(personalPreview.status).toBe('ready')
      expect(personalPreview.conflicts).toEqual([])
      expect(personalPreview.resolvedParticipants).toEqual({
        owner: 'owner',
        assistant: 'tpl:personal-default:assistant',
      })
      expect(personalPreview.resolvedProviders).toEqual({ assistant: 'provider-dsh:local' })

      const personalApplied = unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('tpl-personal-1'),
          templateId: PERSONAL_DEFAULT_TEMPLATE_ID,
          expectedRevision: personalPreview.baseOrganizationRevision,
          planDigest: personalPreview.planDigest,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(personalApplied.alreadyApplied).toBe(false)
      expect(personalApplied.replayed).toBe(false)
      expect(personalApplied.appliedCount).toBe(personalPreview.changes.length)

      // Same requestId replays idempotently
      const personalReplay = unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('tpl-personal-1'),
          templateId: PERSONAL_DEFAULT_TEMPLATE_ID,
          expectedRevision: personalPreview.baseOrganizationRevision,
          planDigest: personalPreview.planDigest,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(personalReplay.replayed).toBe(true)
      expect(personalReplay.organizationRevision).toBe(personalApplied.organizationRevision)

      // 3. Preview & apply team-two-level-conductor
      const teamPreview = unwrapOk(
        await owner.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(teamPreview.status).toBe('ready')
      expect(teamPreview.conflicts).toEqual([])
      expect(teamPreview.changes.every(c => c.kind !== 'grantCapability' || c.capability !== '*')).toBe(true)

      const teamApplied = unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('tpl-team-1'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: teamPreview.baseOrganizationRevision,
          planDigest: teamPreview.planDigest,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(teamApplied.alreadyApplied).toBe(false)
      expect(teamApplied.appliedCount).toBe(teamPreview.changes.length)

      // Newly created template agents start unbound (templates never emit bindEndpoint)
      const bindings = unwrapOk(await owner.query('bindings', { participantId: 'tpl:team-two-level-conductor:worker_a' }))
      expect(bindings.items).toEqual([])

      // 4. Re-applying immediately is an idempotent no-op
      const teamRePreview = unwrapOk(
        await owner.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(teamRePreview.status).toBe('already-applied')
      expect(teamRePreview.changes).toEqual([])
      const teamReApply = unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('tpl-team-reapply-1'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: teamRePreview.baseOrganizationRevision,
          planDigest: teamRePreview.planDigest,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(teamReApply.alreadyApplied).toBe(true)
      expect(teamReApply.appliedCount).toBe(0)
      expect(teamReApply.organizationRevision).toBe(teamApplied.organizationRevision)

      // 5. User edits (rename participant, revoke template grant, remove template member, add custom participant) are preserved on re-apply
      const workerA = unwrapOk(await owner.query('participants', {})).items.find(
        p => p.id === 'tpl:team-two-level-conductor:worker_a',
      )
      if (!workerA) throw new Error('expected worker_a participant')
      const workerAGrants = unwrapOk(
        await owner.query('grants', { principalId: workerA.id, scopeId: 'delivery' }),
      ).items
      const taskReadGrant = workerAGrants.find(g => g.capability === 'coordination.task.read')
      if (!taskReadGrant) throw new Error('expected worker_a coordination.task.read grant')

      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('user-custom-edits'),
          changes: [
            { kind: 'updateParticipant', id: workerA.id, name: 'Custom Worker Alpha', expectedRevision: workerA.rev },
            { kind: 'revokeGrant', grantId: taskReadGrant.id },
            { kind: 'removeMember', memberId: 'tpl:team-two-level-conductor:worker_b', scopeId: 'delivery' },
            { kind: 'createParticipant', id: 'p_user_extra', participantKind: 'agent', name: 'Extra User Agent' },
          ],
        }),
      )

      const afterEditsPreview = unwrapOk(
        await owner.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          availableProviders: ['provider-dsh:local'],
        }),
      )
      expect(afterEditsPreview.status).toBe('already-applied')
      expect(afterEditsPreview.changes).toEqual([])
      expect(afterEditsPreview.diff.some(d => d.action === 'keep-user-edit' && d.summary.includes('Custom Worker Alpha'))).toBe(true)
      expect(afterEditsPreview.diff.some(d => d.action === 'keep-user-edit' && d.summary.includes('coordination.task.read'))).toBe(true)
      expect(afterEditsPreview.diff.some(d => d.action === 'keep-user-edit' && d.summary.includes('worker_b'))).toBe(true)

      unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('tpl-team-reapply-after-edits'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: afterEditsPreview.baseOrganizationRevision,
          planDigest: afterEditsPreview.planDigest,
          availableProviders: ['provider-dsh:local'],
        }),
      )

      // Verify revoked grant was NOT re-granted, removed member was NOT re-added, rename & extra agent survived
      const workerAGrantsAfter = unwrapOk(
        await owner.query('grants', { principalId: workerA.id, scopeId: 'delivery' }),
      ).items
      expect(workerAGrantsAfter.some(g => g.capability === 'coordination.task.read')).toBe(false)
      const workerBMemberships = unwrapOk(
        await owner.query('relations', { kind: 'memberOf', from: 'tpl:team-two-level-conductor:worker_b', scopeId: 'delivery' }),
      ).items
      expect(workerBMemberships).toEqual([])
      const participantsAfter = unwrapOk(await owner.query('participants', {})).items
      expect(participantsAfter.find(p => p.id === workerA.id)?.name).toBe('Custom Worker Alpha')
      expect(participantsAfter.some(p => p.id === 'p_user_extra')).toBe(true)
    } finally {
      db.close()
    }
  })

  it('reports explicit non-overwritable conflicts (manager, grant deny, parent scope, kind, unresolved provider) and enforces transactional expectedRevision + planDigest TOCTOU guard', async () => {
    const db = openOrganizationDb(':memory:')
    try {
      const repo = new OrganizationRepository(db)
      repo.ensureDefaultPersonalOrg()
      const runtime = createOrganizationRuntime({ repository: repo })
      const access = createTestAccessService()
      access.register('authority', runtime.authority)
      access.register('view', runtime.viewProvider)
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization

      // Apply team template first
      const initPreview = unwrapOk(await owner.query('previewTemplate', { templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID }))
      unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('conf-init'),
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          expectedRevision: initPreview.baseOrganizationRevision,
          planDigest: initPreview.planDigest,
        }),
      )

      // 1. User changes worker_a's manager to top_conductor AND adds explicit deny grant on messaging.send
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('conf-user-override'),
          changes: [
            {
              kind: 'setManager',
              memberId: 'tpl:team-two-level-conductor:worker_a',
              managerId: 'tpl:team-two-level-conductor:top_conductor',
              scopeId: 'delivery',
            },
            {
              kind: 'grantCapability',
              principalId: 'tpl:team-two-level-conductor:worker_a',
              capability: 'messaging.send',
              scopeId: 'delivery',
              effect: 'deny',
            },
          ],
        }),
      )

      const conflictPreview = unwrapOk(
        await owner.query('previewTemplate', {
          templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
          availableProviders: ['provider-codex:local'], // missing provider-dsh:local
        }),
      )
      expect(conflictPreview.status).toBe('conflicts')
      expect(conflictPreview.conflicts.map(c => c.code)).toEqual(
        expect.arrayContaining(['manager-mismatch', 'grant-conflict', 'unresolved-provider']),
      )

      // applyTemplate refuses CONFLICT and never overwrites the user's manager
      const refused = await owner.command('applyTemplate', {
        requestId: asRequestId('conf-apply-refused'),
        templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
        expectedRevision: conflictPreview.baseOrganizationRevision,
        planDigest: conflictPreview.planDigest,
        availableProviders: ['provider-codex:local'],
      })
      expect(refused.ok).toBe(false)
      if (!refused.ok) expect(refused.error.code).toBe('CONFLICT')

      const managesAfter = unwrapOk(
        await owner.query('relations', {
          kind: 'manages',
          to: 'tpl:team-two-level-conductor:worker_a',
          scopeId: 'delivery',
        }),
      ).items
      expect(managesAfter[0]?.from).toBe('tpl:team-two-level-conductor:top_conductor')

      // 2. Inline template with forbidden credential/script key -> INVALID
      const badInline = await owner.query('previewTemplate', {
        template: {
          id: asTemplateId('bad-secret-tpl'),
          revision: 1,
          name: 'Bad',
          description: 'Bad',
          scopes: [],
          roles: [],
          memberships: [],
          managementEdges: [],
          reportRoutes: [],
          grants: [],
          token: 'leaked',
        } as unknown as OrganizationTemplateV1,
      })
      expect(badInline.ok).toBe(false)
      if (!badInline.ok) expect(badInline.error.code).toBe('INVALID')

      // 3. TOCTOU guard: preview at rev N, advance org rev, then applyTemplate with stale expectedRevision -> CONFLICT
      const customTpl: OrganizationTemplateV1 = {
        id: asTemplateId('custom-toctou'),
        revision: 1,
        name: 'Custom TOCTOU',
        description: 'Tests transactional CAS and planDigest guard',
        scopes: [{ scopeId: 's_custom', name: 'Custom', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID }],
        roles: [{ roleKey: 'helper', participantKind: 'agent', displayName: 'Helper' }],
        memberships: [{ roleKey: 'helper', scopeId: 's_custom' }],
        managementEdges: [],
        reportRoutes: [],
        grants: [],
      }
      const p1 = unwrapOk(await owner.query('previewTemplate', { template: customTpl }))
      expect(p1.status).toBe('ready')

      // Tampered planDigest -> CONFLICT
      const badDigest = await owner.command('applyTemplate', {
        requestId: asRequestId('toctou-bad-digest'),
        template: customTpl,
        expectedRevision: p1.baseOrganizationRevision,
        planDigest: '0000000000000000000000000000000000000000000000000000000000000000',
      })
      expect(badDigest.ok).toBe(false)
      if (!badDigest.ok) expect(badDigest.error.code).toBe('CONFLICT')

      // Advance org revision -> stale expectedRevision -> CONFLICT
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('toctou-intervening-commit'),
          changes: [{ kind: 'createParticipant', id: 'p_intervening', participantKind: 'agent', name: 'Intervening' }],
        }),
      )
      const staleApply = await owner.command('applyTemplate', {
        requestId: asRequestId('toctou-stale-rev'),
        template: customTpl,
        expectedRevision: p1.baseOrganizationRevision,
        planDigest: p1.planDigest,
      })
      expect(staleApply.ok).toBe(false)
      if (!staleApply.ok) expect(staleApply.error.code).toBe('CONFLICT')
    } finally {
      db.close()
    }
  })

  it('enforces preview read authority, collapses unreadable participant bindings to generic unresolved-participant, blocks non-owner grant escalation, and survives SQLite reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'org-tpl-restart-'))
    const dbPath = join(dir, 'organization.sqlite')
    try {
      const db1 = openOrganizationDb(dbPath)
      try {
        const repo1 = new OrganizationRepository(db1)
        repo1.ensureDefaultPersonalOrg()
        const runtime1 = createOrganizationRuntime({ repository: repo1 })
        const access1 = createTestAccessService()
        access1.register('authority', runtime1.authority)
        access1.register('view', runtime1.viewProvider)
        const tokens = new Map<string, { endpointRef: string; epoch: number }>()
        access1.register('ingress', {
          id: TEST_INGRESS,
          accepts: ['endpointBinding'],
          async verify(c) {
            return c.kind === 'endpointBinding' ? tokens.get(c.token) : undefined
          },
        })

        const owner = unwrapOk(await access1.authenticate(OWNER_CRED)).organization
        unwrapOk(
          await owner.command('commit', {
            requestId: asRequestId('sec-seed'),
            changes: [
              { kind: 'createScope', id: 's_secret', name: 'Secret', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
              { kind: 'createParticipant', id: 'p_low', participantKind: 'agent', name: 'Low Priv' },
              { kind: 'createParticipant', id: 'p_secret_human', participantKind: 'human', name: 'Secret Human' },
              { kind: 'addMember', memberId: 'p_secret_human', scopeId: 's_secret' },
              { kind: 'grantCapability', principalId: 'p_low', capability: 'organization.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
              { kind: 'grantCapability', principalId: 'p_low', capability: 'organization.read', scopeId: 's_secret', effect: 'deny' },
              { kind: 'grantCapability', principalId: 'p_low', capability: 'organization.commit', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            ],
          }),
        )
        const lowBind = unwrapOk(
          await owner.command('bindEndpoint', {
            requestId: asRequestId('sec-bind-low'),
            participantId: 'p_low',
            endpointRef: 'dsh:low-1',
          }),
        )
        tokens.set('tok-low', { endpointRef: 'dsh:low-1', epoch: lowBind.epoch })

        const lowClient = unwrapOk(
          await access1.authenticate({ kind: 'endpointBinding', ingressId: TEST_INGRESS, token: 'tok-low' }),
        ).organization

        // 1. Unreadable participant in s_secret collapses to generic unresolved-participant (both explicit binding and defaultParticipantId)
        const probePreview = unwrapOk(
          await lowClient.query('previewTemplate', {
            templateId: PERSONAL_DEFAULT_TEMPLATE_ID,
            participantBindings: { assistant: 'p_secret_human' },
          }),
        )
        expect(probePreview.status).toBe('conflicts')
        expect(probePreview.conflicts).toEqual([
          expect.objectContaining({ code: 'unresolved-participant', path: 'roles.assistant' }),
        ])

        const defaultIdProbe = unwrapOk(
          await lowClient.query('previewTemplate', {
            template: {
              id: asTemplateId('probe-default-id'),
              revision: 1,
              name: 'Probe',
              description: 'Probe unreadable defaultParticipantId',
              scopes: [],
              roles: [{ roleKey: 'secret', participantKind: 'human', displayName: 'Guess', defaultParticipantId: 'p_secret_human' }],
              memberships: [],
              managementEdges: [],
              reportRoutes: [],
              grants: [],
            },
          }),
        )
        expect(defaultIdProbe.status).toBe('conflicts')
        expect(defaultIdProbe.conflicts).toEqual([
          expect.objectContaining({ code: 'unresolved-participant', path: 'roles.secret' }),
        ])
        expect(JSON.stringify(defaultIdProbe)).not.toContain('Secret Human')

        // 2. Non-owner without messaging.send/read cannot self-escalate via applyTemplate -> FORBIDDEN + audit deny
        const lowPreview = unwrapOk(await lowClient.query('previewTemplate', { templateId: PERSONAL_DEFAULT_TEMPLATE_ID }))
        expect(lowPreview.status).toBe('ready')
        const lowApply = await lowClient.command('applyTemplate', {
          requestId: asRequestId('sec-low-escalate'),
          templateId: PERSONAL_DEFAULT_TEMPLATE_ID,
          expectedRevision: lowPreview.baseOrganizationRevision,
          planDigest: lowPreview.planDigest,
        })
        expect(lowApply.ok).toBe(false)
        if (!lowApply.ok) expect(lowApply.error.code).toBe('FORBIDDEN')

        // 3. Owner applies team template + customizes, then closes DB (restart simulation)
        const teamPrev = unwrapOk(await owner.query('previewTemplate', { templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID }))
        unwrapOk(
          await owner.command('applyTemplate', {
            requestId: asRequestId('restart-apply-team'),
            templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID,
            expectedRevision: teamPrev.baseOrganizationRevision,
            planDigest: teamPrev.planDigest,
          }),
        )
        const workerA = unwrapOk(await owner.query('participants', {})).items.find(
          p => p.id === 'tpl:team-two-level-conductor:worker_a',
        )
        if (!workerA) throw new Error('expected worker_a')
        const grantToRevoke = unwrapOk(
          await owner.query('grants', { principalId: workerA.id, scopeId: 'delivery' }),
        ).items.find(g => g.capability === 'coordination.report.submit')
        if (!grantToRevoke) throw new Error('expected coordination.report.submit grant')
        unwrapOk(
          await owner.command('commit', {
            requestId: asRequestId('restart-user-edit'),
            changes: [
              { kind: 'updateParticipant', id: workerA.id, name: 'Survived Restart Worker', expectedRevision: workerA.rev },
              { kind: 'revokeGrant', grantId: grantToRevoke.id },
            ],
          }),
        )
      } finally {
        db1.close()
      }

      // 4. Reopen DB after restart: verify applied history, rename, revocation, and idempotent re-apply
      const db2 = openOrganizationDb(dbPath)
      try {
        const repo2 = new OrganizationRepository(db2)
        const runtime2 = createOrganizationRuntime({ repository: repo2 })
        const access2 = createTestAccessService()
        access2.register('authority', runtime2.authority)
        access2.register('view', runtime2.viewProvider)
        const owner2 = unwrapOk(await access2.authenticate(OWNER_CRED)).organization

        const listedAfter = unwrapOk(await owner2.query('listTemplates', {}))
        expect(listedAfter.applied.some(a => a.templateId === TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID)).toBe(true)

        const rePreview = unwrapOk(await owner2.query('previewTemplate', { templateId: TEAM_TWO_LEVEL_CONDUCTOR_TEMPLATE_ID }))
        expect(rePreview.status).toBe('already-applied')
        expect(rePreview.changes).toEqual([])
        const workerAAfter = unwrapOk(await owner2.query('participants', {})).items.find(
          p => p.id === 'tpl:team-two-level-conductor:worker_a',
        )
        expect(workerAAfter?.name).toBe('Survived Restart Worker')
        const grantsAfter = unwrapOk(
          await owner2.query('grants', { principalId: 'tpl:team-two-level-conductor:worker_a', scopeId: 'delivery' }),
        ).items
        expect(grantsAfter.some(g => g.capability === 'coordination.report.submit')).toBe(false)
      } finally {
        db2.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('handles inline idempotency body changes, topological scope ordering / missing scopes, and planned grant conflicts/dedup (Codex3 Majors 2-4)', async () => {
    const db = openOrganizationDb(':memory:')
    try {
      const repo = new OrganizationRepository(db)
      repo.ensureDefaultPersonalOrg()
      const runtime = createOrganizationRuntime({ repository: repo })
      const access = createTestAccessService()
      access.register('authority', runtime.authority)
      access.register('view', runtime.viewProvider)
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization

      // Major 2: inline template idempotency includes validated inline body
      const inlineV1: OrganizationTemplateV1 = {
        id: asTemplateId('inline-idem'),
        revision: 1,
        name: 'Inline Idem',
        description: 'Single agent inline template',
        scopes: [],
        roles: [{ roleKey: 'solo', participantKind: 'agent', displayName: 'Solo' }],
        memberships: [{ roleKey: 'solo', scopeId: DEFAULT_PERSONAL_SCOPE_ID }],
        managementEdges: [],
        reportRoutes: [],
        grants: [],
      }
      const pV1 = unwrapOk(await owner.query('previewTemplate', { template: inlineV1 }))
      const appliedV1 = unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('inline-idem-req-1'),
          template: inlineV1,
          expectedRevision: pV1.baseOrganizationRevision,
          planDigest: pV1.planDigest,
        }),
      )
      expect(appliedV1.replayed).toBe(false)

      // Exact replay -> replayed: true
      const exactReplay = unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('inline-idem-req-1'),
          template: inlineV1,
          expectedRevision: pV1.baseOrganizationRevision,
          planDigest: pV1.planDigest,
        }),
      )
      expect(exactReplay.replayed).toBe(true)

      // Modified inline body with same requestId/id/revision/planDigest -> CONFLICT
      const modifiedInline: OrganizationTemplateV1 = {
        ...inlineV1,
        grants: [{ roleKey: 'solo', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' }],
      }
      const changedReplay = await owner.command('applyTemplate', {
        requestId: asRequestId('inline-idem-req-1'),
        template: modifiedInline,
        expectedRevision: pV1.baseOrganizationRevision,
        planDigest: pV1.planDigest,
      })
      expect(changedReplay.ok).toBe(false)
      if (!changedReplay.ok) expect(changedReplay.error.code).toBe('CONFLICT')

      // Major 3: child scope listed before parent scope is topologically ordered parents-first and applies cleanly
      const childBeforeParent: OrganizationTemplateV1 = {
        id: asTemplateId('topo-scopes'),
        revision: 1,
        name: 'Topo Scopes',
        description: 'Child scope declared before parent scope',
        scopes: [
          { scopeId: 's_child', name: 'Child', parentUnitId: 's_parent' },
          { scopeId: 's_parent', name: 'Parent', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
        roles: [{ roleKey: 'dev', participantKind: 'agent', displayName: 'Dev' }],
        memberships: [{ roleKey: 'dev', scopeId: 's_child' }],
        managementEdges: [],
        reportRoutes: [],
        grants: [
          { roleKey: 'dev', capability: 'session.read', scopeId: 's_child', effect: 'allow' },
          { roleKey: 'dev', capability: 'session.read', scopeId: 's_child', effect: 'allow' }, // duplicate collapsed
        ],
      }
      const pTopo = unwrapOk(await owner.query('previewTemplate', { template: childBeforeParent }))
      expect(pTopo.status).toBe('ready')
      const scopeEdits = pTopo.changes.filter(c => c.kind === 'createScope').map(c => c.id)
      expect(scopeEdits).toEqual(['s_parent', 's_child'])
      const grantEdits = pTopo.changes.filter(c => c.kind === 'grantCapability')
      expect(grantEdits).toHaveLength(1)
      const appliedTopo = unwrapOk(
        await owner.command('applyTemplate', {
          requestId: asRequestId('topo-apply-1'),
          template: childBeforeParent,
          expectedRevision: pTopo.baseOrganizationRevision,
          planDigest: pTopo.planDigest,
        }),
      )
      expect(appliedTopo.alreadyApplied).toBe(false)

      // Major 3 negative: membership referencing absent scope reports conflict at preview
      const absentScopeTpl: OrganizationTemplateV1 = {
        id: asTemplateId('absent-scope'),
        revision: 1,
        name: 'Absent Scope',
        description: 'Membership references undeclared scope',
        scopes: [],
        roles: [{ roleKey: 'orphan', participantKind: 'agent', displayName: 'Orphan' }],
        memberships: [{ roleKey: 'orphan', scopeId: 's_does_not_exist' }],
        managementEdges: [],
        reportRoutes: [],
        grants: [],
      }
      const pAbsent = unwrapOk(await owner.query('previewTemplate', { template: absentScopeTpl }))
      expect(pAbsent.status).toBe('conflicts')
      expect(pAbsent.conflicts.some(c => c.code === 'parent-scope-mismatch')).toBe(true)

      // Major 4: conflicting allow + deny planned grants report grant-conflict and reject apply with zero writes
      const conflictGrantsTpl: OrganizationTemplateV1 = {
        id: asTemplateId('conflict-planned-grants'),
        revision: 1,
        name: 'Conflicting Grants',
        description: 'Both allow and deny for same capability in same template',
        scopes: [],
        roles: [{ roleKey: 'conf_agent', participantKind: 'agent', displayName: 'Conf Agent' }],
        memberships: [],
        managementEdges: [],
        reportRoutes: [],
        grants: [
          { roleKey: 'conf_agent', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' },
          { roleKey: 'conf_agent', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'deny' },
        ],
      }
      const pConfGrants = unwrapOk(await owner.query('previewTemplate', { template: conflictGrantsTpl }))
      expect(pConfGrants.status).toBe('conflicts')
      expect(pConfGrants.conflicts.some(c => c.code === 'grant-conflict')).toBe(true)
      const applyConfGrants = await owner.command('applyTemplate', {
        requestId: asRequestId('conflict-planned-grants-apply'),
        template: conflictGrantsTpl,
        expectedRevision: pConfGrants.baseOrganizationRevision,
        planDigest: pConfGrants.planDigest,
      })
      expect(applyConfGrants.ok).toBe(false)
      if (!applyConfGrants.ok) expect(applyConfGrants.error.code).toBe('CONFLICT')
      const confParticipant = unwrapOk(await owner.query('participants', {})).items.find(
        p => p.id === 'tpl:conflict-planned-grants:conf_agent',
      )
      expect(confParticipant).toBeUndefined()

      // Round-2 Major 1: conflicting duplicate scope declarations fail with parent-scope-mismatch in BOTH orders with zero writes
      for (const [label, scopes] of [
        ['valid-then-missing', [
          { scopeId: 's_dup', name: 'Dup', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { scopeId: 's_dup', name: 'Dup', parentUnitId: 's_missing_parent' },
        ]],
        ['missing-then-valid', [
          { scopeId: 's_dup', name: 'Dup', parentUnitId: 's_missing_parent' },
          { scopeId: 's_dup', name: 'Dup', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
        ]],
      ] as const) {
        const dupScopeTpl: OrganizationTemplateV1 = {
          id: asTemplateId(`dup-scope-${label}`),
          revision: 1,
          name: 'Dup Scope',
          description: 'Conflicting duplicate scope declaration',
          scopes,
          roles: [],
          memberships: [],
          managementEdges: [],
          reportRoutes: [],
          grants: [],
        }
        const pDup = unwrapOk(await owner.query('previewTemplate', { template: dupScopeTpl }))
        expect(pDup.status).toBe('conflicts')
        expect(pDup.conflicts.some(c => c.code === 'parent-scope-mismatch')).toBe(true)
        const aDup = await owner.command('applyTemplate', {
          requestId: asRequestId(`dup-scope-apply-${label}`),
          template: dupScopeTpl,
          expectedRevision: pDup.baseOrganizationRevision,
          planDigest: pDup.planDigest,
        })
        expect(aDup.ok).toBe(false)
        if (!aDup.ok) expect(aDup.error.code).toBe('CONFLICT')
        expect(unwrapOk(await owner.query('scopes', {})).items.some(s => s.id === 's_dup')).toBe(false)
      }

      // Round-2 Major 2: inconsistent grant expiresAt (unbounded vs expiring) fails with grant-conflict in BOTH orders with zero writes
      const expTs = toIsoTimestamp(Date.parse('2031-01-01T00:00:00.000Z'))
      for (const [label, grants] of [
        ['unbounded-then-expiring', [
          { roleKey: 'exp_agent', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' as const },
          { roleKey: 'exp_agent', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' as const, expiresAt: expTs },
        ]],
        ['expiring-then-unbounded', [
          { roleKey: 'exp_agent', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' as const, expiresAt: expTs },
          { roleKey: 'exp_agent', capability: 'session.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID, effect: 'allow' as const },
        ]],
      ] as const) {
        const expTpl: OrganizationTemplateV1 = {
          id: asTemplateId(`exp-conflict-${label}`),
          revision: 1,
          name: 'Expiry Conflict',
          description: 'Inconsistent grant lifetimes in same template',
          scopes: [],
          roles: [{ roleKey: 'exp_agent', participantKind: 'agent', displayName: 'Exp Agent' }],
          memberships: [],
          managementEdges: [],
          reportRoutes: [],
          grants,
        }
        const pExp = unwrapOk(await owner.query('previewTemplate', { template: expTpl }))
        expect(pExp.status).toBe('conflicts')
        expect(pExp.conflicts.some(c => c.code === 'grant-conflict')).toBe(true)
        const aExp = await owner.command('applyTemplate', {
          requestId: asRequestId(`exp-conflict-apply-${label}`),
          template: expTpl,
          expectedRevision: pExp.baseOrganizationRevision,
          planDigest: pExp.planDigest,
        })
        expect(aExp.ok).toBe(false)
        if (!aExp.ok) expect(aExp.error.code).toBe('CONFLICT')
        expect(
          unwrapOk(await owner.query('participants', {})).items.some(p => p.id === `tpl:exp-conflict-${label}:exp_agent`),
        ).toBe(false)
      }
    } finally {
      db.close()
    }
  })
})
