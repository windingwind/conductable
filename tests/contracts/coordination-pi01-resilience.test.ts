import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ACCESS_SERVICE_KEY, type AccessServiceV1 } from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
  type IsoTimestamp,
} from '../../packages/api-v1/src/common/index.js'
import {
  COORDINATION_SERVICE_KEY,
  taskResourceRef,
  type CoordinationRegistryV1,
  type TaskId,
} from '../../packages/api-v1/src/coordination/index.js'
import { MESSAGING_SERVICE_KEY } from '../../packages/api-v1/src/messaging/index.js'
import {
  ORGANIZATION_SERVICE_KEY,
  type GrantId,
  type ParticipantId,
  type ScopeId,
} from '../../packages/api-v1/src/organization/index.js'
import {
  RECOVERY_GATE_SERVICE_KEY,
  SESSION_SERVICE_KEY,
  type RecoveryGateObserverV1,
  type RuntimeEventV1,
} from '../../packages/api-v1/src/session/index.js'
import * as sessionPlugin from '../../packages/session/src/index.js'
import * as organizationPlugin from '../../packages/organization/src/index.js'
import * as messagingPlugin from '../../packages/messaging/src/index.js'
import * as coordinationPlugin from '../../packages/coordination/src/index.js'
import {
  createCoordinationNativeWiring,
  getCoordinationHealthStatus,
} from '../../packages/coordination/src/public/native-wiring.js'

const SCOPE = 'scope_pi01_res' as ScopeId
const EXP = '2029-01-01T00:00:00.000Z' as IsoTimestamp
const asParticipantId = (id: string): ParticipantId => id as ParticipantId

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await pred()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

describe('PI-01 coordination native wiring resilience regressions', () => {
  it('preserves request.closed forwarding exactly once across messaging and organization reloads', async () => {
    const ctx = new Context()
    let sessionSubCount = 0
    const emitListeners = new Set<(ev: RuntimeEventV1) => void>()

    const fakeAccess = {
      getOwnerSecret: () => 'sec',
      authenticate: async () =>
        ok({
          session: {
            subscribe: (_filter: unknown, listener: (ev: RuntimeEventV1) => void) => {
              sessionSubCount += 1
              emitListeners.add(listener)
              return () => {
                sessionSubCount -= 1
                emitListeners.delete(listener)
              }
            },
          },
        }),
    }
    const fakeSession = { openView: () => ({}) }

    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(ACCESS_SERVICE_KEY, fakeAccess)
    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(SESSION_SERVICE_KEY, fakeSession)

    const orgPlugin1 = {
      name: 'fake-org-1',
      apply(c: Context) {
        ;(c as unknown as { provide(k: string, v: unknown): void }).provide(ORGANIZATION_SERVICE_KEY, {
          register: () => () => {},
        })
      },
    }
    const msgPlugin1 = {
      name: 'fake-msg-1',
      apply(c: Context) {
        ;(c as unknown as { provide(k: string, v: unknown): void }).provide(MESSAGING_SERVICE_KEY, {})
      },
    }

    const wiring = createCoordinationNativeWiring(ctx)
    const received: RuntimeEventV1[] = []
    const unsub = wiring.subscribeSessionEvents((ev) => received.push(ev))
    const orgFork1 = ctx.plugin(orgPlugin1)
    const msgFork1 = ctx.plugin(msgPlugin1)
    try {
      await waitUntil(() => sessionSubCount === 1)
      const ev = { kind: 'request.closed', sessionId: 's1', nativeRequestId: 'nr1' } as unknown as RuntimeEventV1
      for (const l of emitListeners) l(ev)
      expect(received).toHaveLength(1)

      // Dispose and re-mount messaging -> subscription count stays 1 and forwarding fires once.
      msgFork1.dispose()
      const msgFork2 = ctx.plugin(msgPlugin1)
      try {
        await new Promise((r) => setTimeout(r, 30))
        expect(sessionSubCount).toBe(1)
        for (const l of emitListeners) l(ev)
        expect(received).toHaveLength(2)

        // Dispose and re-mount organization -> subscription count stays 1 and forwarding fires once.
        orgFork1.dispose()
        const orgFork2 = ctx.plugin(orgPlugin1)
        try {
          await new Promise((r) => setTimeout(r, 30))
          expect(sessionSubCount).toBe(1)
          for (const l of emitListeners) l(ev)
          expect(received).toHaveLength(3)
        } finally {
          orgFork2.dispose()
        }
      } finally {
        msgFork2.dispose()
      }
    } finally {
      unsub()
      wiring.dispose()
    }
  })

  it('fails revokeTaskGrant before committing when grants lookup fails, then revokes all 5 siblings on retry', async () => {
    const ctx = new Context()
    let failNextGrantsQuery = true
    const storedGrants = new Map<string, { id: GrantId; resourceRef: string }>()
    const committedRevokes: GrantId[][] = []

    const fakeAccess = {
      getOwnerSecret: () => 'sec',
      authenticate: async () =>
        ok({
          organization: {
            command: async (_cmd: string, payload: { changes: Array<{ kind: string; id?: GrantId; grantId?: GrantId; resourceRef?: string }> }) => {
              const revokedBatch: GrantId[] = []
              for (const ch of payload.changes) {
                if (ch.kind === 'grantCapability' && ch.id && ch.resourceRef) {
                  storedGrants.set(ch.id, { id: ch.id, resourceRef: ch.resourceRef })
                } else if (ch.kind === 'revokeGrant' && ch.grantId) {
                  storedGrants.delete(ch.grantId)
                  revokedBatch.push(ch.grantId)
                }
              }
              if (revokedBatch.length > 0) committedRevokes.push(revokedBatch)
              return ok({ revision: 1 })
            },
            query: async (_q: string) => {
              if (failNextGrantsQuery) {
                failNextGrantsQuery = false
                return fail(conductableError('UNAVAILABLE', 'org grants query temporarily unavailable'))
              }
              return ok({ items: Array.from(storedGrants.values()), nextCursor: undefined })
            },
          },
        }),
    }

    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(ACCESS_SERVICE_KEY, fakeAccess)
    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(ORGANIZATION_SERVICE_KEY, {
      register: () => () => {},
    })

    const wiring = createCoordinationNativeWiring(ctx)
    try {
      await waitUntil(() => !wiring.getHealthStatus().unavailableDependencies.includes('organization'))
      const taskId = 'task_revoke_retry' as TaskId
      const primaryGrantId = await wiring.issueTaskGrant({
        delegator: {} as never,
        taskId,
        idempotencyKey: 'revoke-retry-key',
        participantId: asParticipantId('p_ext'),
        scopeId: SCOPE,
        resourceRef: taskResourceRef(taskId),
        capabilities: [
          'coordination.task.read',
          'coordination.task.update',
          'coordination.task.comment',
          'coordination.report.submit',
          'coordination.task.complete',
        ],
        expiresAt: EXP,
      })
      expect(storedGrants.size).toBe(5)

      // First revoke attempt fails during grants query -> must throw BEFORE committing any revoke!
      await expect(wiring.revokeTaskGrant({ grantId: primaryGrantId, taskId })).rejects.toMatchObject({
        code: 'UNAVAILABLE',
      })
      expect(committedRevokes).toHaveLength(0)
      expect(storedGrants.size).toBe(5)

      // Second revoke attempt succeeds -> all 5 sibling grants are revoked together.
      await wiring.revokeTaskGrant({ grantId: primaryGrantId, taskId })
      expect(committedRevokes).toHaveLength(1)
      expect(committedRevokes[0]).toHaveLength(5)
      expect(storedGrants.size).toBe(0)
    } finally {
      wiring.dispose()
    }
  })

  it('does not let a stuck report.deliver starve grant.revoke cleanup, and recovers when messaging returns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi01-starve-'))
    const ctx = new Context()
    const warnings: string[] = []
    ;(ctx as unknown as { logger: { warn(msg: string): void } }).logger = {
      warn: (msg) => warnings.push(msg),
    }

    const sFork = ctx.plugin(sessionPlugin, { dbPath: join(dir, 'session.sqlite'), allowStandaloneRecovery: true })
    const oFork = ctx.plugin(organizationPlugin, { dbPath: join(dir, 'org.sqlite') })
    const cFork = ctx.plugin(coordinationPlugin, { dbPath: join(dir, 'coord.sqlite'), pollIntervalMs: 15 })
    let mFork: ReturnType<Context['plugin']> | undefined
    try {
      await Promise.all([sFork.await(), oFork.await()])
      const gate = ctx.get(RECOVERY_GATE_SERVICE_KEY) as RecoveryGateObserverV1
      expect((await gate.waitFor('outbox')).status).toBe('ready')

      const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 & { getOwnerSecret(): string }
      const ownerAuth = await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() })
      expect(ownerAuth.ok).toBe(true)
      if (!ownerAuth.ok) return
      const owner = ownerAuth.value
      const coordReg = ctx.get(COORDINATION_SERVICE_KEY) as CoordinationRegistryV1

      const orgCommit = await owner.organization!.command('commit', {
        requestId: asRequestId('starve-org-1'),
        changes: [
          { kind: 'createScope', id: SCOPE, name: 'Starve', parentUnitId: 'personal' },
          { kind: 'createParticipant', id: asParticipantId('p_ext'), participantKind: 'agent', name: 'Ext' },
          { kind: 'createParticipant', id: asParticipantId('p_lead'), participantKind: 'human', name: 'Lead' },
          { kind: 'addMember', memberId: asParticipantId('p_lead'), scopeId: SCOPE },
        ],
      })
      expect(orgCommit.ok).toBe(true)

      // 1. Queue a report while messaging is absent (stays pending & marks degraded).
      const t1 = await owner.coordination!.command('createTask', {
        requestId: asRequestId('starve-t1'),
        scopeId: SCOPE,
        title: 'Report Task',
        goal: 'Stuck report',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(t1.ok).toBe(true)
      if (!t1.ok) return
      const rep = await owner.coordination!.command('submitReport', {
        requestId: asRequestId('starve-rep-1'),
        taskId: t1.value.data.id,
        summary: 'stuck while messaging absent',
        recipients: ['p_lead' as ParticipantId],
      })
      expect(rep.ok).toBe(true)
      await waitUntil(() => (getCoordinationHealthStatus(coordReg)?.stuckReportDeliverCount ?? 0) >= 1)

      // 2. Delegate with grantExpiresAt on a second task, then cancel it -> queues grant.revoke.
      const t2 = await owner.coordination!.command('createTask', {
        requestId: asRequestId('starve-t2'),
        scopeId: SCOPE,
        title: 'Revoke Task',
        goal: 'Must revoke even while report is stuck',
        mode: 'exclusive',
        completionCriteria: { summary: 'Done', requiresReviewer: false },
      })
      expect(t2.ok).toBe(true)
      if (!t2.ok) return
      const del = await owner.coordination!.command('delegate', {
        requestId: asRequestId('starve-del-1'),
        taskId: t2.value.data.id,
        participantId: asParticipantId('p_ext'),
        grantExpiresAt: EXP,
      })
      expect(del.ok).toBe(true)
      const beforeGrants = await owner.organization!.query('grants', { limit: 50 })
      expect(beforeGrants.ok && beforeGrants.value.items.some((g) => g.resourceRef === taskResourceRef(t2.value.data.id))).toBe(true)

      const cancel = await owner.coordination!.command('cancelTask', {
        requestId: asRequestId('starve-cancel-1'),
        taskId: t2.value.data.id,
        expectedRevision: t2.value.data.revision,
        reason: 'cleanup while messaging is down',
      })
      expect(cancel.ok).toBe(true)

      // grant.revoke MUST succeed even while report.deliver stays pending and degraded!
      await waitUntil(async () => {
        const g = await owner.organization!.query('grants', { limit: 50 })
        return g.ok && g.value.items.filter((x) => x.resourceRef === taskResourceRef(t2.value.data.id)).length === 0
      })
      expect(getCoordinationHealthStatus(coordReg)?.status).toBe('degraded')
      expect(getCoordinationHealthStatus(coordReg)?.stuckReportDeliverCount).toBeGreaterThanOrEqual(1)

      // 3. Restore messaging -> stuck report drains and health recovers to healthy.
      mFork = ctx.plugin(messagingPlugin, { dbPath: join(dir, 'msg.sqlite'), pollIntervalMs: 15 })
      await waitUntil(() => getCoordinationHealthStatus(coordReg)?.status === 'healthy')
      expect(getCoordinationHealthStatus(coordReg)?.stuckReportDeliverCount).toBe(0)
    } finally {
      mFork?.dispose()
      cFork.dispose()
      oFork.dispose()
      sFork.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('never leaks Error.name into health/logs and survives throwing name getter + throwing logger', async () => {
    const ctx = new Context()
    const warnings: string[] = []
    let throwOnWarn = false
    ;(ctx as unknown as { logger: { warn(msg: string): void } }).logger = {
      warn: (msg) => {
        warnings.push(msg)
        if (throwOnWarn) throw new Error('logger boom')
      },
    }
    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(ACCESS_SERVICE_KEY, { getOwnerSecret: () => 's' })
    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(SESSION_SERVICE_KEY, {})
    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(ORGANIZATION_SERVICE_KEY, { register: () => () => {} })
    ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide(MESSAGING_SERVICE_KEY, {})

    const wiring = createCoordinationNativeWiring(ctx)
    try {
      await waitUntil(() => wiring.getHealthStatus().unavailableDependencies.length === 0)
      const row = {
        id: 'ob_canary_1',
        kind: 'report.deliver' as const,
        taskId: 'task_1' as TaskId,
        payload: {},
        status: 'pending' as const,
        attempts: 1,
        createdAt: EXP,
      }
      // 1. Canary Error.name must never appear in health or warnings.
      const canaryErr = new Error('secret detail')
      canaryErr.name = 'CANARY_SECRET_ERR_NAME'
      wiring.onOutboxFailure(row, canaryErr, 1)
      const h1 = wiring.getHealthStatus()
      expect(h1.status).toBe('degraded')
      expect(h1.stuckReportDeliverCount).toBe(1)
      expect(h1.lastOutboxError).toBe('report.deliver:INTERNAL')
      expect(warnings.some((w) => w.includes('CANARY_SECRET_ERR_NAME'))).toBe(false)

      // 2. Throwing name getter + throwing logger must not throw or prevent degraded tracking.
      throwOnWarn = true
      const hostileErr = {}
      Object.defineProperty(hostileErr, 'name', {
        get() {
          throw new Error('hostile getter')
        },
      })
      const row2 = { ...row, id: 'ob_canary_2' }
      expect(() => wiring.onOutboxFailure(row2, hostileErr, 2)).not.toThrow()
      const h2 = wiring.getHealthStatus()
      expect(h2.status).toBe('degraded')
      expect(h2.stuckReportDeliverCount).toBe(2)
      expect(h2.lastOutboxError).toBe('report.deliver:INTERNAL')

      // 3. Recovery clears degraded state cleanly.
      wiring.onOutboxRecovered(0)
      const h3 = wiring.getHealthStatus()
      expect(h3.status).toBe('healthy')
      expect(h3.stuckReportDeliverCount).toBe(0)
      expect(h3.lastOutboxError).toBeUndefined()
    } finally {
      wiring.dispose()
    }
  })
})
