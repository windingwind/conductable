/**
 * R08 startup/restart ordering and recovery re-check tests (spec p.32):
 * - Enforces `identity -> providers -> reconcile -> outbox` phase ordering and rejects every out-of-order transition.
 * - Aborts later phases (including `outbox`) whenever an earlier phase fails.
 * - Verifies revocation, binding epoch change, expiry, and `in-doubt` re-checks before any recovery side effect,
 *   including a binding revoked during recovery and mid-dispatch after `resolver.resolve`.
 */
import { describe, expect, it } from 'vitest'
import type { AccessPrincipalV1, AuthorityAdapterV1, IngressId } from '@conductable/api-v1/access'
import {
  asRequestId,
  commandPayloadDigest,
  conductableError,
  ok,
  toIsoTimestamp,
  type CommandReceiptV1,
  type Disposer,
} from '@conductable/api-v1/common'
import type { BindingId, EndpointRef, ParticipantId } from '@conductable/api-v1/organization'
import {
  SESSION_CAPABILITIES,
  asNativeSessionId,
  asProviderInstanceId,
  createResolvedToolAttachment,
  makeSessionRef,
  type CapabilityProfileRef,
  type CreateSessionReceiptDataV1,
  type RuntimeProviderV1,
  type SessionObservation,
  type SessionToolBindingV1,
  type ToolAttachmentRef,
  type ToolAttachmentResolverV1,
  type ToolsetRef,
} from '@conductable/api-v1/session'
import { createAccessService } from '../access/access-service.js'
import { InMemorySessionRepository } from '../infra/repository.js'
import { createSessionRegistry } from '../public/service.js'
import { CommandLedger } from './ledger.js'
import { createProjectionState } from './reducer.js'
import { ProviderRegistry } from './registry.js'
import {
  SESSION_STARTUP_PHASES,
  SessionStartupGate,
  checkRecoverySideEffect,
  runSessionStartup,
} from './startup.js'

const INGRESS = 'agent-tools' as IngressId
const BIND_A = 'bind-a' as BindingId
const PART_A = 'part-a' as ParticipantId
const EP_A = 'ep-a' as EndpointRef
const PID = asProviderInstanceId('fake:r08')

function noop(): void {}

function makeStubProvider(
  obs: SessionObservation,
  spies: { createCalls: number; executeCalls: number; restoreCalls: number; discoverCalls: number },
): RuntimeProviderV1 {
  return {
    describe: () => ({
      id: PID,
      harness: 'fake',
      displayName: 'R08 Stub',
      version: '1.0.0',
      runtimeVersion: '1.0.0',
      supportedCapabilities: [...SESSION_CAPABILITIES],
    }),
    restoreOwnership: async () => { spies.restoreCalls += 1 },
    discover: async () => {
      spies.discoverCalls += 1
      return { items: [obs] }
    },
    snapshot: async () => obs,
    capabilities: async () => ({ providerInstanceId: PID, capabilities: {}, observedAt: toIsoTimestamp(1_700_000_000_000) }),
    create: async (): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> => {
      spies.createCalls += 1
      return { status: 'accepted', requestId: asRequestId('c'), data: { sessionRef: obs.ref, nativeState: 'created' } }
    },
    execute: async () => {
      spies.executeCalls += 1
      return { status: 'accepted', requestId: asRequestId('e') }
    },
    subscribe: (): Disposer => () => undefined,
  }
}

describe('R08 session startup order and recovery re-checks (spec p.32)', () => {
  it('enforces every ordering constraint on SessionStartupGate and rejects out-of-order phase execution', () => {
    const gate = new SessionStartupGate()
    expect(SESSION_STARTUP_PHASES).toEqual(['identity', 'providers', 'reconcile', 'outbox'])

    // Cannot skip identity to run providers, reconcile, or outbox.
    expect(() => gate.assertReadyFor('providers')).toThrowError(/identity/)
    expect(() => gate.assertReadyFor('reconcile')).toThrowError(/identity/)
    expect(() => gate.assertReadyFor('outbox')).toThrowError(/identity/)

    gate.markCompleted('identity')
    expect(() => gate.assertReadyFor('identity')).toThrowError(/providers/)
    expect(() => gate.assertReadyFor('reconcile')).toThrowError(/providers/)
    expect(() => gate.assertReadyFor('outbox')).toThrowError(/providers/)

    gate.markCompleted('providers')
    expect(() => gate.assertReadyFor('outbox')).toThrowError(/reconcile/)

    gate.markCompleted('reconcile')
    gate.markCompleted('outbox')
    expect(gate.completedPhases()).toEqual(['identity', 'providers', 'reconcile', 'outbox'])
    expect(() => gate.assertReadyFor('outbox')).toThrowError(/done/)
  })

  it('runs identity -> providers -> reconcile -> outbox strictly in order and halts before outbox on any failure', async () => {
    const order: string[] = []
    const okReport = await runSessionStartup({
      restoreIdentity: async () => { order.push('identity') },
      registerProviders: async () => { order.push('providers') },
      reconcileSnapshots: async () => { order.push('reconcile') },
      drainOutbox: async () => { order.push('outbox') },
    })
    expect(okReport.completed).toEqual(['identity', 'providers', 'reconcile', 'outbox'])
    expect(okReport.failedPhase).toBeUndefined()
    expect(order).toEqual(['identity', 'providers', 'reconcile', 'outbox'])

    // Failure during reconcile maps raw non-v1 database errors through toConductableError -> safe UNAVAILABLE and skips outbox.
    let outboxRan = false
    const rawDbErr = Object.assign(new Error('raw database diagnostic'), {
      code: 'ERR_SQLITE_ERROR',
      detail: { raw: 'sentinel' },
    })
    const failReport = await runSessionStartup({
      restoreIdentity: () => undefined,
      registerProviders: () => undefined,
      reconcileSnapshots: async () => { throw rawDbErr },
      drainOutbox: () => { outboxRan = true },
    })
    expect(failReport.completed).toEqual(['identity', 'providers'])
    expect(failReport.failedPhase).toBe('reconcile')
    expect(failReport.error?.code).toBe('UNAVAILABLE')
    expect(JSON.stringify(failReport.error)).not.toContain('sentinel')
    expect(JSON.stringify(failReport.error)).not.toContain('ERR_SQLITE_ERROR')
    expect(outboxRan).toBe(false)
  })

  it('re-checks expiry, IN_DOUBT after deferred authorize() and enforces session-only confirmation without providerInstanceId', async () => {
    let nowMs = 1_700_000_000_000
    const clock = () => toIsoTimestamp(nowMs)
    const repo = new InMemorySessionRepository()
    const obs: SessionObservation = {
      ref: makeSessionRef(PID, asNativeSessionId('s-deferred')),
      ownership: 'managed',
      nativeState: 'created',
      lifecycle: 'live',
      activity: 'idle',
      connectivity: 'connected',
      pendingRequests: [],
      observedAt: clock(),
      source: 'snapshot',
      confidence: 'authoritative',
      generation: 1,
    }
    repo.putSession(obs)

    let releaseAuth: (() => void) | null = null
    let onAuthEntered: (() => void) | null = null
    const authority: AuthorityAdapterV1 = {
      resolveBinding: async () => ok({ bindingId: BIND_A, participantId: PART_A, epoch: 1 }),
      isBindingActive: () => true,
      ownerParticipant: () => undefined,
      authorize: async () => {
        onAuthEntered?.()
        await new Promise<void>(r => { releaseAuth = r })
        return ok(undefined)
      },
      onBindingInvalidated: () => () => undefined,
    }

    const access = createAccessService()
    const dAuth = access.register('authority', authority)
    const dIng = access.register('ingress', {
      id: INGRESS,
      accepts: ['endpointBinding'],
      verify: async () => ({ endpointRef: EP_A, epoch: 1 }),
    })
    let capturedPrincipal: AccessPrincipalV1 | null = null
    const dView = access.register('view', {
      kind: 'session',
      open: p => {
        capturedPrincipal = p
        return {} as never
      },
    })

    const ledger = new CommandLedger(repo, clock)
    const registry = new ProviderRegistry('1.0.0', repo)
    const spies = { createCalls: 0, executeCalls: 0, restoreCalls: 0, discoverCalls: 0 }
    const dProv = registry.register(
      { id: PID, apiRange: '^1.0.0', capabilities: [...SESSION_CAPABILITIES], implementation: makeStubProvider(obs, spies) },
      () => undefined,
    )
    const gate = new SessionStartupGate()
    gate.markCompleted('identity')
    gate.markCompleted('providers')
    gate.markCompleted('reconcile')

    let state = createProjectionState([obs])
    state = { ...state, confirmedEpochs: new Map([[obs.ref.id, registry.getEpoch(PID)]]) }
    const guardCtx = {
      gate,
      ledger,
      registry,
      getState: () => state,
      isProviderReconciled: () => true,
      clock,
    }

    try {
      const auth = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token: 'tok' })
      const principal = capturedPrincipal as AccessPrincipalV1 | null
      if (!auth.ok || !principal) throw new TypeError('expected principal')

      // 1. Deferred authorize(): clock advances past expiresAt before authorize resolves -> EXPIRED.
      const authEntered1 = new Promise<void>(r => { onAuthEntered = r })
      const pExp = checkRecoverySideEffect(guardCtx, {
        principal,
        authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
        requestId: asRequestId('def-exp'),
        expiresAt: toIsoTimestamp(nowMs + 1000),
        sessionId: obs.ref.id,
      })
      await authEntered1
      nowMs += 2000
      const wake1 = releaseAuth as (() => void) | null
      wake1?.()
      const expRes = await pExp
      expect(!expRes.ok && expRes.error.code === 'EXPIRED').toBe(true)

      // 2. Deferred authorize(): ledger transitions to in-doubt during authorize wait -> IN_DOUBT.
      const digest = await commandPayloadDigest('send', { requestId: 'def-indoubt', content: 'hi' })
      const authEntered2 = new Promise<void>(r => { onAuthEntered = r })
      const pInDoubt = checkRecoverySideEffect(guardCtx, {
        principal,
        authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
        requestId: asRequestId('def-indoubt'),
        sessionId: obs.ref.id,
      })
      await authEntered2
      const claim = ledger.reserve({
        namespace: principal.namespace,
        requestId: asRequestId('def-indoubt'),
        operation: 'send',
        providerInstanceId: PID,
        dispatchEpoch: registry.getEpoch(PID),
        payloadDigest: digest,
        sessionId: obs.ref.id,
      })
      if (claim.kind === 'reserved') claim.handle.finishInDoubt(conductableError('IN_DOUBT', 'lost'))
      const wake2 = releaseAuth as (() => void) | null
      wake2?.()
      const inDoubtRes = await pInDoubt
      expect(!inDoubtRes.ok && inDoubtRes.error.code === 'IN_DOUBT').toBe(true)

      // 3. Session-only input (no providerInstanceId) for a missing/unconfirmed session -> UNAVAILABLE.
      state = createProjectionState([])
      const authEntered3 = new Promise<void>(r => { onAuthEntered = r })
      const pMissing = checkRecoverySideEffect(guardCtx, {
        principal,
        authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
        requestId: asRequestId('sess-only-missing'),
        sessionId: obs.ref.id,
      })
      await authEntered3
      const wake3 = releaseAuth as (() => void) | null
      wake3?.()
      const missingRes = await pMissing
      expect(!missingRes.ok && missingRes.error.code === 'UNAVAILABLE').toBe(true)
    } finally {
      dProv()
      dView()
      dIng()
      dAuth()
      access.dispose()
    }
  })

  it('re-checks reconcile gate, revocation, binding epoch, expiry, and IN_DOUBT before any recovery side effect', async () => {
    let nowMs = 1_700_000_000_000
    const clock = () => toIsoTimestamp(nowMs)
    const repo = new InMemorySessionRepository()
    const obs: SessionObservation = {
      ref: makeSessionRef(PID, asNativeSessionId('s-rec-1')),
      ownership: 'managed',
      nativeState: 'created',
      lifecycle: 'live',
      activity: 'idle',
      connectivity: 'connected',
      pendingRequests: [],
      observedAt: clock(),
      source: 'snapshot',
      confidence: 'authoritative',
      generation: 1,
    }
    repo.putSession(obs)

    // Fresh restarted runtime sharing the persisted repository.
    let activeEpoch = 1
    let revoked = false
    let invalidateCb: ((id: BindingId) => void) | null = null
    const authority: AuthorityAdapterV1 = {
      resolveBinding: async () => ok({ bindingId: BIND_A, participantId: PART_A, epoch: activeEpoch }),
      isBindingActive: (id, epoch) => !revoked && id === BIND_A && epoch === activeEpoch,
      ownerParticipant: () => undefined,
      authorize: async () => ok(undefined),
      onBindingInvalidated: l => {
        invalidateCb = l
        return () => { invalidateCb = null }
      },
    }

    const access = createAccessService()
    const dAuth = access.register('authority', authority)
    const dIng = access.register('ingress', {
      id: INGRESS,
      accepts: ['endpointBinding'],
      verify: async () => ({ endpointRef: EP_A, epoch: 1 }),
    })

    let capturedPrincipal: AccessPrincipalV1 | null = null
    const dView = access.register('view', {
      kind: 'session',
      open: p => {
        capturedPrincipal = p
        return {} as never
      },
    })

    const registry = new ProviderRegistry('1.0.0', repo)
    const spies = { createCalls: 0, executeCalls: 0, restoreCalls: 0, discoverCalls: 0 }
    const prov = makeStubProvider(obs, spies)
    const gate = new SessionStartupGate()
    let reconciled = false
    let state = createProjectionState(repo.listSessions())

    try {
      const auth = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token: 'tok' })
      const principal = capturedPrincipal as AccessPrincipalV1 | null
      if (!auth.ok || !principal) throw new TypeError('expected auth principal')

      // Pre-crash unresolved reservation under this principal's real namespace -> recovered as IN_DOUBT on restart.
      const preCrashLedger = new CommandLedger(repo, clock)
      const digest = await commandPayloadDigest('send', { requestId: 'in-doubt-req', content: 'x' })
      preCrashLedger.reserve({
        namespace: principal.namespace,
        requestId: asRequestId('in-doubt-req'),
        operation: 'send',
        providerInstanceId: PID,
        dispatchEpoch: 1,
        payloadDigest: digest,
        sessionId: obs.ref.id,
      })
      const ledger = new CommandLedger(repo, clock)

      const guardCtx = {
        gate,
        ledger,
        registry,
        getState: () => state,
        isProviderReconciled: () => reconciled,
        clock,
      }

      // Before reconcile completes -> CONFLICT (outbox cannot run side effects early).
      const beforeReconcile = await checkRecoverySideEffect(guardCtx, {
        principal,
        authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
        requestId: asRequestId('fresh-req'),
        providerInstanceId: PID,
        sessionId: obs.ref.id,
      })
      expect(!beforeReconcile.ok && beforeReconcile.error.code === 'CONFLICT').toBe(true)

      // Run strict startup sequence: identity -> providers -> reconcile -> outbox.
      let dProv: Disposer = noop
      const report = await runSessionStartup(
        {
          restoreIdentity: () => undefined,
          registerProviders: () => {
            dProv = registry.register(
              { id: PID, apiRange: '^1.0.0', capabilities: [...SESSION_CAPABILITIES], implementation: prov },
              () => undefined,
            )
          },
          reconcileSnapshots: async () => {
            const epoch = registry.getEpoch(PID)
            state = { ...state, confirmedEpochs: new Map([[obs.ref.id, epoch]]) }
            reconciled = true
          },
          drainOutbox: async () => {
            // 1. Healthy restored command passes.
            const good = await checkRecoverySideEffect(guardCtx, {
              principal,
              authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
              requestId: asRequestId('fresh-req'),
              expiresAt: toIsoTimestamp(nowMs + 5000),
              providerInstanceId: PID,
              sessionId: obs.ref.id,
            })
            expect(good.ok).toBe(true)

            // 2. Recovered IN_DOUBT command refuses blind side-effect retry.
            const inDoubt = await checkRecoverySideEffect(guardCtx, {
              principal,
              authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
              requestId: asRequestId('in-doubt-req'),
              providerInstanceId: PID,
              sessionId: obs.ref.id,
            })
            expect(!inDoubt.ok && inDoubt.error.code === 'IN_DOUBT').toBe(true)

            // 3. Expired restored command rejected with EXPIRED.
            const expired = await checkRecoverySideEffect(guardCtx, {
              principal,
              authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
              requestId: asRequestId('exp-req'),
              expiresAt: toIsoTimestamp(nowMs - 1),
              providerInstanceId: PID,
              sessionId: obs.ref.id,
            })
            expect(!expired.ok && expired.error.code === 'EXPIRED').toBe(true)

            // 4. Binding epoch change discovered during recovery -> FORBIDDEN.
            activeEpoch = 2
            const epochMismatch = await checkRecoverySideEffect(guardCtx, {
              principal,
              authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
              requestId: asRequestId('epoch-req'),
              providerInstanceId: PID,
              sessionId: obs.ref.id,
            })
            expect(!epochMismatch.ok && epochMismatch.error.code === 'FORBIDDEN').toBe(true)

            // 5. Revoked binding discovered during recovery -> FORBIDDEN.
            activeEpoch = 1
            revoked = true
            const trigger = invalidateCb as ((id: BindingId) => void) | null
            trigger?.(BIND_A)
            const revokedRes = await checkRecoverySideEffect(guardCtx, {
              principal,
              authorityRequest: { action: 'session.send', resourceRef: obs.ref.id },
              requestId: asRequestId('rev-req'),
              providerInstanceId: PID,
              sessionId: obs.ref.id,
            })
            expect(!revokedRes.ok && revokedRes.error.code === 'FORBIDDEN').toBe(true)
          },
        },
        gate,
      )
      expect(report.completed).toEqual(['identity', 'providers', 'reconcile', 'outbox'])
      dProv()
    } finally {
      dView()
      dIng()
      dAuth()
      access.dispose()
    }
  })

  it('re-checks revocation immediately before provider I/O after resolver.resolve and releases unconfirmed attachment', async () => {
    let revoked = false
    let invalidateCb: ((id: BindingId) => void) | null = null
    const authority: AuthorityAdapterV1 = {
      resolveBinding: async () => ok({ bindingId: BIND_A, participantId: PART_A, epoch: 1 }),
      isBindingActive: (id, epoch) => !revoked && id === BIND_A && epoch === 1,
      ownerParticipant: () => undefined,
      authorize: async () => ok(undefined),
      onBindingInvalidated: l => {
        invalidateCb = l
        return () => { invalidateCb = null }
      },
    }

    const access = createAccessService()
    const registry = createSessionRegistry()
    const dView = access.register('view', { kind: 'session', open: p => registry.openView(p) })
    const dAuth = access.register('authority', authority)
    const dIng = access.register('ingress', {
      id: INGRESS,
      accepts: ['endpointBinding'],
      verify: async () => ({ endpointRef: EP_A, epoch: 1 }),
    })

    const obs: SessionObservation = {
      ref: makeSessionRef(PID, asNativeSessionId('s-rev-io')),
      ownership: 'managed',
      nativeState: 'created',
      lifecycle: 'live',
      activity: 'idle',
      connectivity: 'connected',
      pendingRequests: [],
      observedAt: toIsoTimestamp(1_700_000_000_000),
      source: 'snapshot',
      confidence: 'authoritative',
      generation: 1,
    }
    const spies = { createCalls: 0, executeCalls: 0, restoreCalls: 0, discoverCalls: 0 }
    const prov = makeStubProvider(obs, spies)
    const binding: SessionToolBindingV1 = {
      bindingId: BIND_A,
      participantId: PART_A,
      toolsetRef: 'conductable-core' as ToolsetRef,
      capabilityProfileRef: 'default' as CapabilityProfileRef,
      epoch: 1,
    }
    const resolved = createResolvedToolAttachment(binding, {
      kind: 'mcp-stdio',
      serverName: 'conductable',
      command: 'node',
      args: ['bridge.js'],
      env: {},
    })

    let releaseResolve: (() => void) | null = null
    let onResolveEntered: (() => void) | null = null
    const resolveEntered = new Promise<void>(r => { onResolveEntered = r })
    const releasedRefs: string[] = []
    const resolver: ToolAttachmentResolverV1 = {
      resolve: async () => {
        onResolveEntered?.()
        await new Promise<void>(r => { releaseResolve = r })
        return resolved
      },
      confirm: async () => binding,
      release: async ref => { releasedRefs.push(ref) },
    }

    const dRes = registry.register('toolAttachmentResolver', resolver)
    const dProv = registry.register('provider', {
      id: PID,
      apiRange: '^1.0.0',
      capabilities: [...SESSION_CAPABILITIES],
      implementation: prov,
    })

    try {
      const auth = await access.authenticate({ kind: 'endpointBinding', ingressId: INGRESS, token: 'tok' })
      if (!auth.ok) throw new TypeError('expected auth ok')
      const client = auth.value.session

      const pendingCreate = client.command('create', {
        providerInstanceId: PID,
        requestId: asRequestId('rev-mid-resolve'),
        toolAttachmentRef: 'tref-rev' as ToolAttachmentRef,
      })
      await resolveEntered

      // Revoke participant binding while resolver.resolve is held, then let resolve finish.
      revoked = true
      const triggerInv = invalidateCb as ((id: BindingId) => void) | null
      triggerInv?.(BIND_A)
      const triggerRes = releaseResolve as (() => void) | null
      triggerRes?.()

      const res = await pendingCreate
      expect(spies.createCalls).toBe(0)
      expect(releasedRefs).toEqual(['tref-rev'])
      expect(res.ok && res.value.state === 'failed' && res.value.error?.code === 'FORBIDDEN').toBe(true)
    } finally {
      dProv()
      dRes()
      dIng()
      dAuth()
      dView()
      registry.dispose()
      access.dispose()
    }
  })
})
