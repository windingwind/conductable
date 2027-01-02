/**
 * Real-Cordis composition tests for `@conductable/coordination` Stage 1 (`migration-backup`)
 * recovery gate participation alongside real `@conductable/session` and `@conductable/organization`
 * plugins (R08 `REC-01`, ADR-0012 §1 row 1 & §3).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY, type AccessServiceV1 } from '../../packages/api-v1/src/access/index.js'
import { asRequestId } from '../../packages/api-v1/src/common/index.js'
import { COORDINATION_ACTIONS, taskResourceRef } from '../../packages/api-v1/src/coordination/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  type RecoveryGateObserverV1,
} from '../../packages/api-v1/src/session/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import * as organizationPlugin from '../../packages/organization/src/index.js'
import * as coordinationPlugin from '../../packages/coordination/src/index.js'

type MountOrder = 'session-org-coord' | 'session-coord-org' | 'coord-org-session'

function mountRealPlugins(
  ctx: Context,
  order: MountOrder,
  paths: {
    readonly sessionDb: string
    readonly orgDb: string
    readonly coordDb: string
    readonly coordDecisionDb?: string
  },
): { forks: Array<{ dispose(): void; await(): Promise<unknown> }>; sessionFork: { await(): Promise<unknown> } } {
  const mountSession = () => ctx.plugin(sessionPlugin, { dbPath: paths.sessionDb })
  const mountOrg = () => ctx.plugin(organizationPlugin, { dbPath: paths.orgDb })
  const mountCoord = () =>
    ctx.plugin(coordinationPlugin, {
      dbPath: paths.coordDb,
      ...(paths.coordDecisionDb !== undefined ? { decisionDbPath: paths.coordDecisionDb } : {}),
    })

  if (order === 'session-org-coord') {
    const s = mountSession()
    return { forks: [s, mountOrg(), mountCoord()], sessionFork: s }
  }
  if (order === 'session-coord-org') {
    const s = mountSession()
    return { forks: [s, mountCoord(), mountOrg()], sessionFork: s }
  }
  const c = mountCoord()
  const o = mountOrg()
  const s = mountSession()
  return { forks: [c, o, s], sessionFork: s }
}

describe('Real-Cordis Stage 1 (migration-backup) gating across session + organization + coordination (REC-01)', () => {
  for (const order of ['session-org-coord', 'session-coord-org', 'coord-org-session'] as const) {
    it(`corrupt coordination.sqlite fails Stage 1 and blocks Stages 2–6 (${order})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `rec01-coord-s1-corrupt-${order}-`))
      const corruptCoordDb = join(dir, 'corrupt-coordination.sqlite')
      writeFileSync(corruptCoordDb, 'not a valid sqlite database header!!!', 'utf8')
      const ctx = new Context()
      // Swallow expected Cordis plugin-apply error logs from the intentionally corrupt DB.
      ;(ctx as unknown as { on(event: string, fn: () => void): void }).on('internal/error', () => {})
      const { forks, sessionFork } = mountRealPlugins(ctx, order, {
        sessionDb: join(dir, 'session.sqlite'),
        orgDb: join(dir, 'organization.sqlite'),
        coordDb: corruptCoordDb,
      })
      try {
        await sessionFork.await()
        const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
        expect(gate).toBeDefined()
        const stage1 = await gate!.waitFor('migration-backup')
        expect(stage1.status).toBe('failed')

        // Give microtasks / timers a chance to advance if anything wrongly proceeded.
        await new Promise((r) => setTimeout(r, 40))
        const snap = gate!.snapshot()
        const byStage = new Map(snap.stages.map((s) => [s.stage, s.status]))
        expect(byStage.get('migration-backup')).toBe('failed')
        expect(byStage.get('identity-grants')).toBe('pending')
        expect(byStage.get('provider-register-fence')).toBe('pending')
        expect(byStage.get('native-snapshot-reconcile')).toBe('pending')
        expect(byStage.get('outbox')).toBe('pending')
        expect(byStage.get('automation')).toBe('pending')
      } finally {
        for (const fork of forks.toReversed()) fork.dispose()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }

  it('corrupt coordination-decisions.sqlite fails Stage 1 and blocks Stages 2–6', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rec01-coord-s1-dec-corrupt-'))
    const corruptDecisionDb = join(dir, 'corrupt-decisions.sqlite')
    writeFileSync(corruptDecisionDb, 'not a valid sqlite database header!!!', 'utf8')
    const ctx = new Context()
    ;(ctx as unknown as { on(event: string, fn: () => void): void }).on('internal/error', () => {})
    const { forks, sessionFork } = mountRealPlugins(ctx, 'session-org-coord', {
      sessionDb: join(dir, 'session.sqlite'),
      orgDb: join(dir, 'organization.sqlite'),
      coordDb: join(dir, 'coordination.sqlite'),
      coordDecisionDb: corruptDecisionDb,
    })
    try {
      await sessionFork.await()
      const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
      expect(gate).toBeDefined()
      const stage1 = await gate!.waitFor('migration-backup')
      expect(stage1.status).toBe('failed')

      await new Promise((r) => setTimeout(r, 40))
      const byStage = new Map(gate!.snapshot().stages.map((s) => [s.stage, s.status]))
      expect(byStage.get('identity-grants')).toBe('pending')
      expect(byStage.get('provider-register-fence')).toBe('pending')
      expect(byStage.get('native-snapshot-reconcile')).toBe('pending')
      expect(byStage.get('outbox')).toBe('pending')
    } finally {
      for (const fork of forks.toReversed()) fork.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails Stage 1 closed on timeout when a declared expectedStage1Owner never registers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rec01-coord-s1-timeout-'))
    const ctx = new Context()
    const sessionFork = ctx.plugin(sessionPlugin, {
      dbPath: join(dir, 'session.sqlite'),
      expectedStage1Owners: ['conductable-coordination'],
      stage1RegistrationTimeoutMs: 40,
    })
    try {
      await sessionFork.await()
      const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
      expect(gate).toBeDefined()
      const stage1 = await gate!.waitFor('migration-backup')
      expect(stage1.status).toBe('failed')
      expect((stage1.detail?.['recovery-gate'] as { missingOwners?: string[] } | undefined)?.missingOwners).toEqual([
        'conductable-coordination',
      ])
      const byStage = new Map(gate!.snapshot().stages.map((s) => [s.stage, s.status]))
      expect(byStage.get('identity-grants')).toBe('pending')
      expect(byStage.get('provider-register-fence')).toBe('pending')
      expect(byStage.get('native-snapshot-reconcile')).toBe('pending')
      expect(byStage.get('outbox')).toBe('pending')
    } finally {
      sessionFork.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const order of ['session-org-coord', 'session-coord-org'] as const) {
    it(`healthy composition reaches Stage 5 ready and wires terminalFencePolicy onto organization (${order})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), `rec01-coord-s1-ok-${order}-`))
      const ctx = new Context()
      const { forks, sessionFork } = mountRealPlugins(ctx, order, {
        sessionDb: join(dir, 'session.sqlite'),
        orgDb: join(dir, 'organization.sqlite'),
        coordDb: join(dir, 'coordination.sqlite'),
      })
      try {
        await sessionFork.await()
        const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1 | undefined
        expect(gate).toBeDefined()
        const stage5 = await gate!.waitFor('outbox')
        expect(stage5.status).toBe('ready')

        // Verify terminalFencePolicy was registered on conductableOrganizationV1 regardless of mount order.
        const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 & { getOwnerSecret(): string }
        const ownerRes = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
        expect(ownerRes.ok).toBe(true)
        if (!ownerRes.ok || !ownerRes.value.organization || !ownerRes.value.coordination) return
        const ownerOrg = ownerRes.value.organization
        const ownerCoord = ownerRes.value.coordination

        const setup = await ownerOrg.command('commit', {
          requestId: asRequestId('s1-org-setup'),
          changes: [
            { kind: 'createScope', id: 's_fence' as ScopeId, name: 'Fence Scope', parentUnitId: 'personal' },
            { kind: 'createScope', id: 's_other' as ScopeId, name: 'Other Scope', parentUnitId: 'personal' },
            { kind: 'createParticipant', id: 'p_lead' as ParticipantId, participantKind: 'agent', name: 'Lead' },
            { kind: 'createParticipant', id: 'p_ext' as ParticipantId, participantKind: 'agent', name: 'Ext' },
            { kind: 'addMember', memberId: 'p_lead' as ParticipantId, scopeId: 's_fence' as ScopeId },
            { kind: 'addMember', memberId: 'p_ext' as ParticipantId, scopeId: 's_other' as ScopeId },
            ...Object.values(COORDINATION_ACTIONS).map((capability) => ({
              kind: 'grantCapability' as const,
              principalId: 'p_lead' as ParticipantId,
              capability,
              scopeId: 's_fence' as ScopeId,
            })),
          ],
        })
        expect(setup.ok).toBe(true)

        const bExt = await ownerOrg.command('bindEndpoint', {
          requestId: asRequestId('s1-bind-ext'),
          participantId: 'p_ext' as ParticipantId,
          endpointRef: 'dsh:s1-ext' as never,
        })
        expect(bExt.ok).toBe(true)
        if (!bExt.ok) return
        const disposeIngress = access.register('ingress', {
          id: 's1-test-ingress' as never,
          accepts: ['endpointBinding'],
          async verify(cred) {
            if (cred.kind === 'endpointBinding' && cred.token === 'tok-ext') {
              return { endpointRef: 'dsh:s1-ext' as never, epoch: bExt.value.epoch }
            }
            return undefined
          },
        })
        try {
          const t = await ownerCoord.command('createTask', {
            requestId: asRequestId('s1-t1'),
            scopeId: 's_fence' as ScopeId,
            title: 'Fence Check',
            goal: 'Verify terminal fence policy registered',
            mode: 'exclusive',
            completionCriteria: { summary: 'Done', requiresReviewer: false },
          })
          expect(t.ok).toBe(true)
          if (!t.ok) return

          await ownerOrg.command('commit', {
            requestId: asRequestId('s1-grant-ext'),
            changes: [
              {
                kind: 'grantCapability',
                principalId: 'p_ext' as ParticipantId,
                capability: COORDINATION_ACTIONS.taskRead,
                scopeId: 's_fence' as ScopeId,
                resourceRef: taskResourceRef(t.value.data.id),
                expiresAt: new Date(Date.now() + 3_600_000).toISOString() as never,
              },
            ],
          })

          const extAuth = await access.authenticate({
            kind: 'endpointBinding',
            ingressId: 's1-test-ingress' as never,
            token: 'tok-ext',
          })
          expect(extAuth.ok).toBe(true)
          if (!extAuth.ok || !extAuth.value.coordination) return

          expect((await extAuth.value.coordination.query('getTask', { taskId: t.value.data.id })).ok).toBe(true)
          const completed = await ownerCoord.command('completeTask', {
            requestId: asRequestId('s1-complete'),
            taskId: t.value.data.id,
            expectedRevision: t.value.data.revision,
            evidence: { kind: 'summary', summary: 'done' },
          })
          expect(completed.ok).toBe(true)
          const after = await extAuth.value.coordination.query('getTask', { taskId: t.value.data.id })
          expect(after.ok).toBe(false)
          if (!after.ok) expect(after.error.code).toBe('NOT_FOUND')
        } finally {
          disposeIngress()
        }
      } finally {
        for (const fork of forks.toReversed()) fork.dispose()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})
