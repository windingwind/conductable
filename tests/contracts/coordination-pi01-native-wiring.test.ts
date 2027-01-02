/**
 * Regression & integration tests for D326 PI-01 (`@conductable/coordination` native `ctx.inject`
 * production wiring with ZERO injected JS callbacks):
 * 1. Full zero-callback composition (`session` + `organization` + `messaging` + `coordination`):
 *    - `verifyNativeRequest`, `resolveSessionClient`, `subscribeSessionEvents` via `conductableSessionV1`
 *    - `issueTaskGrant` / `revokeTaskGrant` via `conductableOrganizationV1`
 *    - `deliverTaskReport` via `conductableMessagingV1`
 * 2. Missing dependency reports `UNAVAILABLE` loudly (warning log + `degraded` health status) and
 *    recovers automatically when the missing service mounts later.
 * 3. Service reload (`organization`, `messaging`) cleanly tears down and re-wires via `ctx.inject`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { ACCESS_SERVICE_KEY, type AccessServiceV1 } from '../../packages/api-v1/src/access/index.js'
import { asRequestId, type IsoTimestamp, type Revision } from '../../packages/api-v1/src/common/index.js'
import {
  asEscalationPolicyId,
  COORDINATION_ACTIONS,
  COORDINATION_SERVICE_KEY,
  taskResourceRef,
  type CoordinationRegistryV1,
} from '../../packages/api-v1/src/coordination/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  SESSION_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type SessionRegistryV1,
} from '../../packages/api-v1/src/session/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import * as organizationPlugin from '../../packages/organization/src/index.js'
import * as messagingPlugin from '../../packages/messaging/src/index.js'
import * as coordinationPlugin from '../../packages/coordination/src/index.js'
import { getCoordinationHealthStatus } from '../../packages/coordination/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

const SCOPE = 'scope-pi01' as ScopeId
const OTHER_SCOPE = 'scope-pi01-other' as ScopeId
const EXP = '2029-01-01T00:00:00.000Z' as IsoTimestamp

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise((r) => setTimeout(r, 15))
  }
}

describe('D326 PI-01: @conductable/coordination native ctx.inject wiring (zero callbacks)', () => {
  it('runs end-to-end with NO injected JS callbacks across session, organization, messaging, and coordination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi01-coord-native-'))
    const ctx = new Context()
    const sFork = ctx.plugin(sessionPlugin, { dbPath: join(dir, 'session.sqlite') })
    const oFork = ctx.plugin(organizationPlugin, { dbPath: join(dir, 'org.sqlite') })
    const mFork = ctx.plugin(messagingPlugin, { dbPath: join(dir, 'msg.sqlite'), pollIntervalMs: 15 })
    const cFork = ctx.plugin(coordinationPlugin, { dbPath: join(dir, 'coord.sqlite'), pollIntervalMs: 15 })

    try {
      await sFork.await()
      const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      expect((await gate.waitFor('outbox')).status).toBe('ready')

      const coordReg = ctx.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1
      expect(getCoordinationHealthStatus(coordReg)).toEqual({
        status: 'healthy',
        unavailableDependencies: [],
        stuckReportDeliverCount: 0,
      })

      const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 & { getOwnerSecret(): string }
      const sessionReg = ctx.get(SESSION_SERVICE_KEY) as SessionRegistryV1
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) return
      const owner = ownerAuth.value
      const ownerOrg = owner.organization!
      const ownerCoord = owner.coordination!
      const ownerSession = owner.session

      // Set up org participants and scopes.
      const setup = await ownerOrg.command('commit', {
        requestId: asRequestId('pi01-org-setup'),
        changes: [
          { kind: 'createScope', id: SCOPE, name: 'PI01 Scope', parentUnitId: 'personal' },
          { kind: 'createScope', id: OTHER_SCOPE, name: 'Other Scope', parentUnitId: 'personal' },
          { kind: 'createParticipant', id: 'p_lead' as ParticipantId, participantKind: 'agent', name: 'Lead' },
          { kind: 'createParticipant', id: 'p_ext' as ParticipantId, participantKind: 'agent', name: 'External' },
          { kind: 'addMember', memberId: 'p_lead' as ParticipantId, scopeId: SCOPE },
          { kind: 'addMember', memberId: 'p_ext' as ParticipantId, scopeId: OTHER_SCOPE },
          { kind: 'grantCapability', principalId: 'p_lead' as ParticipantId, capability: 'messaging.read', scopeId: SCOPE },
        ],
      })
      expect(setup.ok).toBe(true)

      // 1. Native verifyNativeRequest + resolveSessionClient + subscribeSessionEvents via conductableSessionV1.
      const harness = createFakeProviderHarness({ id: 'fake:pi01' })
      const disposeProv = sessionReg.register('provider', {
        id: harness.provider.describe().id,
        apiRange: '^1.0.0',
        capabilities: harness.provider.describe().supportedCapabilities,
        implementation: harness.provider,
      })
      try {
        const createdSess = await ownerSession.command('create', {
          providerInstanceId: harness.provider.describe().id,
          requestId: asRequestId('pi01-sess-create'),
        })
        expect(createdSess.ok).toBe(true)
        if (!createdSess.ok) return
        const sessionId = createdSess.value.sessionId!
        const sessObs = await ownerSession.query('get', { sessionId })
        expect(sessObs.ok).toBe(true)
        if (!sessObs.ok) return
        const target = sessObs.value.ref

        coordReg.register('escalationPolicy', {
          id: asEscalationPolicyId('pol-pi01'),
          evaluate: () => ({
            route: [{ stageIndex: 0, approverId: 'p_lead' as ParticipantId, kind: 'human' }],
            reason: 'lead approves',
          }),
        })

        // Fabricated native request fails closed with NOT_FOUND via native verifyNativeRequest.
        const bogus = await ownerCoord.command('requestDecision', {
          requestId: asRequestId('pi01-dec-bogus'),
          target,
          nativeRequestId: 'nr-does-not-exist',
          actionDigest: 'sha256:bogus',
          sessionGeneration: 1,
          scopeId: SCOPE,
          expiresAt: EXP,
        })
        expect(bogus.ok).toBe(false)
        if (!bogus.ok) expect(bogus.error.code).toBe('NOT_FOUND')

        // Open a real pending native request on the fake provider -> verifyNativeRequest succeeds!
        const pendingReq = await harness.triggerPendingRequest(target)
        await waitUntil(async () => {
          const cur = await ownerSession.query('get', { sessionId })
          return cur.ok && cur.value.pendingRequests.some((r) => r.nativeRequestId === pendingReq.nativeRequestId)
        })

        const opened = await ownerCoord.command('requestDecision', {
          requestId: asRequestId('pi01-dec-open'),
          target,
          nativeRequestId: pendingReq.nativeRequestId,
          actionDigest: pendingReq.actionDigest,
          sessionGeneration: pendingReq.generation,
          scopeId: SCOPE,
          expiresAt: EXP,
        })
        expect(opened.ok).toBe(true)
        if (!opened.ok) return

        // Respond -> native resolveSessionClient dispatches resolveRequest to provider -> request closes!
        const decided = await ownerCoord.command('respondDecision', {
          requestId: asRequestId('pi01-dec-resp'),
          decisionId: opened.value.decision.id,
          revision: 0 as Revision,
          expectedActionDigest: pendingReq.actionDigest,
          decision: { action: 'approve' },
        })
        expect(decided.ok).toBe(true)
        await waitUntil(async () => {
          const cur = await ownerSession.query('get', { sessionId })
          return cur.ok && cur.value.pendingRequests.length === 0
        })
      } finally {
        disposeProv()
      }

      // 2. Native issueTaskGrant + revokeTaskGrant via conductableOrganizationV1.
      const taskRes = await ownerCoord.command('createTask', {
        requestId: asRequestId('pi01-task-1'),
        scopeId: SCOPE,
        title: 'PI01 Native Task',
        goal: 'Verify native grant & report wiring',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(taskRes.ok).toBe(true)
      if (!taskRes.ok) return
      const taskId = taskRes.value.data.id

      const delegated = await ownerCoord.command('delegate', {
        requestId: asRequestId('pi01-delegate-1'),
        taskId,
        participantId: 'p_ext' as ParticipantId,
        grantExpiresAt: EXP,
        grantCapabilities: [COORDINATION_ACTIONS.taskRead],
      })
      expect(delegated.ok).toBe(true)
      const grantsAfterDelegate = await ownerOrg.query('grants', {
        principalId: 'p_ext' as ParticipantId,
      })
      expect(
        grantsAfterDelegate.ok &&
          grantsAfterDelegate.value.items.filter((g) => g.resourceRef === taskResourceRef(taskId)).length,
      ).toBe(1)

      // 3. Native deliverTaskReport via conductableMessagingV1.
      const bLead = await ownerOrg.command('bindEndpoint', {
        requestId: asRequestId('pi01-bind-lead'),
        participantId: 'p_lead' as ParticipantId,
        endpointRef: 'dsh:pi01-lead' as never,
      })
      expect(bLead.ok).toBe(true)
      if (!bLead.ok) return
      const disposeIngress = access.register('ingress', {
        id: 'pi01-ingress' as never,
        accepts: ['endpointBinding'],
        async verify(cred) {
          if (cred.kind === 'endpointBinding' && cred.token === 'tok-lead') {
            return { endpointRef: 'dsh:pi01-lead' as never, epoch: bLead.value.epoch }
          }
          return undefined
        },
      })
      try {
        const rep = await ownerCoord.command('submitReport', {
          requestId: asRequestId('pi01-report-1'),
          taskId,
          summary: 'Native report delivery check',
          recipients: ['p_lead' as ParticipantId],
        })
        expect(rep.ok).toBe(true)

        const leadClient = await access.authenticate({
          kind: 'endpointBinding',
          ingressId: 'pi01-ingress' as never,
          token: 'tok-lead',
        })
        expect(leadClient.ok).toBe(true)
        if (!leadClient.ok) return
        await waitUntil(async () => {
          const inbox = await leadClient.value.messaging.query('inbox', {})
          return inbox.ok && inbox.value.items.some((i) => i.message.kind === 'report')
        })
      } finally {
        disposeIngress()
      }

      // Complete task -> native revokeTaskGrant revokes the issued org grant.
      const completed = await ownerCoord.command('completeTask', {
        requestId: asRequestId('pi01-complete-1'),
        taskId,
        expectedRevision: taskRes.value.data.revision,
        evidence: { kind: 'summary', summary: 'done' },
      })
      expect(completed.ok).toBe(true)
      await waitUntil(async () => {
        const g = await ownerOrg.query('grants', {
          principalId: 'p_ext' as ParticipantId,
        })
        return g.ok && g.value.items.filter((item) => item.resourceRef === taskResourceRef(taskId)).length === 0
      })
    } finally {
      cFork.dispose()
      mFork.dispose()
      oFork.dispose()
      sFork.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('warns loudly, marks degraded on missing messaging / stuck report.deliver, and recovers when messaging mounts and reloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi01-coord-degraded-'))
    const ctx = new Context()
    const warnings: string[] = []
    ;(ctx as unknown as { logger: { warn(msg: string): void } }).logger = {
      warn: (msg) => warnings.push(msg),
    }
    const sFork = ctx.plugin(sessionPlugin, { dbPath: join(dir, 'session.sqlite') })
    const oFork = ctx.plugin(organizationPlugin, { dbPath: join(dir, 'org.sqlite') })
    const cFork = ctx.plugin(coordinationPlugin, { dbPath: join(dir, 'coord.sqlite'), pollIntervalMs: 15 })
    let mFork1: { dispose(): void } | undefined
    let mFork2: { dispose(): void } | undefined

    try {
      await sFork.await()
      const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      expect((await gate.waitFor('outbox')).status).toBe('ready')

      const coordReg = ctx.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1
      const initialHealth = getCoordinationHealthStatus(coordReg)
      expect(initialHealth?.status).toBe('degraded')
      expect(initialHealth?.unavailableDependencies).toContain('messaging')

      const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 & { getOwnerSecret(): string }
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) return
      const ownerOrg = ownerAuth.value.organization!
      const ownerCoord = ownerAuth.value.coordination!

      await ownerOrg.command('commit', {
        requestId: asRequestId('deg-org'),
        changes: [
          { kind: 'createScope', id: SCOPE, name: 'Deg Scope', parentUnitId: 'personal' },
          { kind: 'createParticipant', id: 'p_lead' as ParticipantId, participantKind: 'agent', name: 'Lead' },
          { kind: 'addMember', memberId: 'p_lead' as ParticipantId, scopeId: SCOPE },
        ],
      })
      const t = await ownerCoord.command('createTask', {
        requestId: asRequestId('deg-t1'),
        scopeId: SCOPE,
        title: 'Degraded Report Task',
        goal: 'Test stuck report.deliver recovery',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(t.ok).toBe(true)
      if (!t.ok) return

      // Submit report while messaging is absent -> outbox fails UNAVAILABLE, warns loudly, marks degraded.
      const rep = await ownerCoord.command('submitReport', {
        requestId: asRequestId('deg-rep-1'),
        taskId: t.value.data.id,
        summary: 'stuck while messaging absent',
        recipients: ['p_lead' as ParticipantId],
      })
      expect(rep.ok).toBe(true)
      await waitUntil(() => (getCoordinationHealthStatus(coordReg)?.stuckReportDeliverCount ?? 0) >= 1)
      expect(warnings.some((w) => w.includes('messaging') || w.includes('report.deliver'))).toBe(true)

      // Mount messaging later -> ctx.inject binds it, drains the stuck report, and clears degraded status!
      mFork1 = ctx.plugin(messagingPlugin, { dbPath: join(dir, 'msg.sqlite'), pollIntervalMs: 15 })
      await waitUntil(() => getCoordinationHealthStatus(coordReg)?.status === 'healthy')
      expect(getCoordinationHealthStatus(coordReg)?.stuckReportDeliverCount).toBe(0)

      // Reload messaging (dispose + re-mount) -> ctx.inject cleans up and re-wires cleanly.
      mFork1.dispose()
      mFork1 = undefined
      await waitUntil(() => getCoordinationHealthStatus(coordReg)?.unavailableDependencies.includes('messaging') === true)
      mFork2 = ctx.plugin(messagingPlugin, { dbPath: join(dir, 'msg.sqlite'), pollIntervalMs: 15 })
      await waitUntil(() => getCoordinationHealthStatus(coordReg)?.status === 'healthy')

      // Reload organization (dispose + re-mount) -> ctx.inject cleans up and re-wires cleanly.
      oFork.dispose()
      await waitUntil(() => getCoordinationHealthStatus(coordReg)?.unavailableDependencies.includes('organization') === true)
      const oFork2 = ctx.plugin(organizationPlugin, { dbPath: join(dir, 'org.sqlite') })
      try {
        await waitUntil(() => getCoordinationHealthStatus(coordReg)?.status === 'healthy')
        const delAfterReload = await ownerCoord.command('delegate', {
          requestId: asRequestId('deg-del-after-org-reload'),
          taskId: t.value.data.id,
          participantId: 'p_lead' as ParticipantId,
          grantExpiresAt: EXP,
        })
        expect(delAfterReload.ok).toBe(true)
      } finally {
        oFork2.dispose()
      }
    } finally {
      mFork2?.dispose()
      mFork1?.dispose()
      cFork.dispose()
      oFork.dispose()
      sFork.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports UNAVAILABLE loudly on delegate with grantExpiresAt when organization is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi01-coord-no-org-'))
    const ctx = new Context()
    const warnings: string[] = []
    ;(ctx as unknown as { logger: { warn(msg: string): void } }).logger = {
      warn: (msg) => warnings.push(msg),
    }
    const sFork = ctx.plugin(sessionPlugin, { dbPath: join(dir, 'session.sqlite'), allowStandaloneRecovery: true })
    const cFork = ctx.plugin(coordinationPlugin, { dbPath: join(dir, 'coord.sqlite'), pollIntervalMs: 15 })
    try {
      await sFork.await()
      const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      expect((await gate.waitFor('outbox')).status).toBe('ready')
      const coordReg = ctx.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1
      expect(getCoordinationHealthStatus(coordReg)?.unavailableDependencies).toContain('organization')

      const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 & { getOwnerSecret(): string }
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) return
      const ownerCoord = ownerAuth.value.coordination!

      const t = await ownerCoord.command('createTask', {
        requestId: asRequestId('noorg-t1'),
        scopeId: SCOPE,
        title: 'No Org Task',
        goal: 'Fail loudly on missing org',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(t.ok).toBe(true)
      if (!t.ok) return

      const del = await ownerCoord.command('delegate', {
        requestId: asRequestId('noorg-del-1'),
        taskId: t.value.data.id,
        participantId: 'p_ext' as ParticipantId,
        grantExpiresAt: EXP,
      })
      expect(del.ok).toBe(false)
      if (!del.ok) expect(del.error.code).toBe('UNAVAILABLE')
      expect(warnings.some((w) => w.includes('organization'))).toBe(true)
    } finally {
      cFork.dispose()
      sFork.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
