/**
 * Spec p.32 restart-reconciliation tests for `@conductable/provider-dsh` (R01, R08).
 *
 * Exercises crash/dispose during in-flight send and pending approval, provider re-registration
 * with `restoreOwnership` (managed, adopted, reserved, reserved-already-persisted, and vanished
 * sessions), `discover()` reconciliation, stale approval expiry, and non-duplicating resume.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, isConductableErrorV1 } from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type RuntimeEventV1,
} from '@conductable/api-v1/session'
import type {
  DshAgent,
  DshAgentHandle,
  DshApprovalOutcome,
  DshApprovalRequest,
  DshHostPort,
  DshPersistedSnapshot,
  DshSessionEvent,
} from '../infra/dsh-host-port.js'
import { createDshRuntimeProvider } from './dsh-runtime-provider.js'

interface ReconcileFakeAgent {
  readonly id: string
  status: 'idle' | 'running'
  events: DshSessionEvent[]
  disposedCount: number
  whenIdleGate?: Promise<void>
}

function makeView(rec: ReconcileFakeAgent): DshAgent {
  return {
    id: rec.id,
    get status() { return rec.status },
    session: {
      id: rec.id,
      get seq() { return rec.events.length },
      snapshotEvents: () => [...rec.events],
    },
    followup(msg) {
      rec.status = 'running'
      rec.events.push({ seq: rec.events.length + 1, type: 'user/message', data: msg })
    },
    steer() {},
    cancel() { rec.status = 'idle' },
    whenIdle: () => rec.whenIdleGate ?? Promise.resolve(),
  }
}

function makeReconcilePort() {
  let nextId = 0
  let createCalls = 0
  let resumeCalls = 0
  const live = new Map<string, ReconcileFakeAgent>()
  const persisted = new Map<string, DshPersistedSnapshot>()
  const persistedEvents = new Map<string, DshSessionEvent[]>()
  const approvalHandlers = new Set<(req: DshApprovalRequest) => Promise<DshApprovalOutcome> | undefined>()

  const makeHandle = (rec: ReconcileFakeAgent): DshAgentHandle => ({
    agent: makeView(rec),
    async dispose() {
      rec.disposedCount += 1
      live.delete(rec.id)
    },
  })

  const port: DshHostPort = {
    async createAgent(opts) {
      createCalls += 1
      const id = opts?.sessionId ?? `dsh-rec-${++nextId}`
      const rec: ReconcileFakeAgent = { id, status: 'idle', events: [], disposedCount: 0 }
      live.set(id, rec)
      persisted.set(id, { id, eventCount: 0 })
      persistedEvents.set(id, [])
      return makeHandle(rec)
    },
    async resumeAgent(sessionId) {
      resumeCalls += 1
      if (live.has(sessionId)) throw new RangeError(`agent "${sessionId}" is already registered`)
      if (!persisted.has(sessionId)) throw new RangeError(`session "${sessionId}" not found`)
      const rec: ReconcileFakeAgent = {
        id: sessionId,
        status: 'idle',
        events: [...(persistedEvents.get(sessionId) ?? [])],
        disposedCount: 0,
      }
      live.set(sessionId, rec)
      return makeHandle(rec)
    },
    getLiveAgent: (id) => {
      const rec = live.get(id)
      return rec ? makeView(rec) : undefined
    },
    listLiveAgents: () => Array.from(live.values(), makeView),
    listPersistedSessions: async () => Array.from(persisted.values()),
    statPersistedSession: async (id) => persisted.get(id),
    readPersistedEvents: async (id) => [...(persistedEvents.get(id) ?? [])],
    async flushSession(session) {
      persistedEvents.set(session.id, [...session.snapshotEvents()])
      persisted.set(session.id, { id: session.id, eventCount: session.seq })
    },
    onAgentStatus: () => () => {},
    onApprovalRequest: (h) => {
      approvalHandlers.add(h)
      return () => { approvalHandlers.delete(h) }
    },
    onUserQuestionRequest: () => () => {},
  }

  return {
    port,
    live,
    persisted,
    persistedEvents,
    getCreateCalls: () => createCalls,
    getResumeCalls: () => resumeCalls,
    seedPersisted(id: string) {
      persisted.set(id, { id, eventCount: 0 })
      persistedEvents.set(id, [])
    },
    seedExternalLive(id: string) {
      const rec: ReconcileFakeAgent = { id, status: 'idle', events: [], disposedCount: 0 }
      live.set(id, rec)
      persisted.set(id, { id, eventCount: 0 })
      persistedEvents.set(id, [])
      return rec
    },
    triggerApproval(sessionId: string, toolName: string): Promise<DshApprovalOutcome> {
      const rec = live.get(sessionId)
      if (!rec) throw new RangeError(`No live agent ${sessionId}`)
      for (const h of approvalHandlers) {
        const res = h({ agent: makeView(rec), toolName, callId: `call-${toolName}` })
        if (res) return res
      }
      return Promise.resolve('unavailable')
    },
  }
}

describe('DshRuntimeProvider restart reconcile (spec p.32)', () => {
  it('settles in-flight sends as IN_DOUBT and expires pending approvals on provider dispose and mid-turn detach', async () => {
    const fake = makeReconcilePort()
    const providerId = asProviderInstanceId('dsh:reconcile-dispose')
    const p1 = createDshRuntimeProvider(fake.port, { providerInstanceId: providerId })
    const events: RuntimeEventV1[] = []
    p1.subscribe((ev) => events.push(ev))

    const c1 = await p1.create({ requestId: asRequestId('cr-1') })
    const c2 = await p1.create({ requestId: asRequestId('cr-2') })
    const ref1 = c1.data?.sessionRef
    const ref2 = c2.data?.sessionRef
    if (!ref1 || !ref2) return

    let releaseTurn1!: () => void
    let releaseTurn2!: () => void
    const rec1 = fake.live.get(ref1.nativeId)
    const rec2 = fake.live.get(ref2.nativeId)
    if (!rec1 || !rec2) return
    rec1.whenIdleGate = new Promise<void>((r) => { releaseTurn1 = r })
    rec2.whenIdleGate = new Promise<void>((r) => { releaseTurn2 = r })

    await p1.execute(ref1, { kind: 'send', requestId: asRequestId('send-mid-detach'), content: 'detach me' })
    await p1.execute(ref2, { kind: 'send', requestId: asRequestId('send-mid-dispose'), content: 'dispose me' })
    const apprPromise = fake.triggerApproval(ref2.nativeId, 'bash')
    const oldPending = (await p1.snapshot(ref2)).pendingRequests[0]
    expect(oldPending).toBeDefined()

    // Mid-turn detach must settle the unsettled send as in-doubt rather than hanging.
    await p1.execute(ref1, { kind: 'detach', requestId: asRequestId('det-1') })
    const detachSettled = events.find((e) => e.kind === 'command.settled' && e.requestId === 'send-mid-detach')
    expect(detachSettled?.kind === 'command.settled' ? detachSettled.outcome : null).toBe('in-doubt')

    // Provider dispose must settle remaining in-flight sends as in-doubt and expire pending approvals.
    await p1.dispose()
    expect(await apprPromise).toBe('cancelled')
    const disposeSettled = events.find((e) => e.kind === 'command.settled' && e.requestId === 'send-mid-dispose')
    expect(disposeSettled?.kind === 'command.settled' ? disposeSettled.outcome : null).toBe('in-doubt')
    const closedReq = events.find(
      (e) => e.kind === 'request.closed' && e.nativeRequestId === oldPending?.nativeRequestId,
    )
    expect(closedReq?.kind === 'request.closed' ? closedReq.status : null).toBe('expired')

    releaseTurn1()
    releaseTurn2()
  })

  it('reconciles managed, adopted, reserved, reserved-already-persisted, and vanished sessions across restart without replaying stale approvals', async () => {
    const fake = makeReconcilePort()
    const providerId = asProviderInstanceId('dsh:reconcile-restart')
    const p1 = createDshRuntimeProvider(fake.port, { providerInstanceId: providerId })

    const created = await p1.create({ requestId: asRequestId('r-c1') })
    const managedRef = created.data?.sessionRef
    if (!managedRef) return
    const extRec = fake.seedExternalLive('ext-adopted-1')
    const extRef = makeSessionRef(providerId, asNativeSessionId('ext-adopted-1'))
    await p1.execute(extRef, { kind: 'resume', requestId: asRequestId('r-adopt'), adopt: true })

    // Simulate a reserved session that already flushed to native storage before crash, plus one still uncreated.
    fake.seedPersisted('reserved-flushed-1')
    const apprBeforeRestart = fake.triggerApproval(managedRef.nativeId, 'write')
    const stalePending = (await p1.snapshot(managedRef)).pendingRequests[0]
    expect(stalePending).toBeDefined()

    await p1.dispose()
    expect(await apprBeforeRestart).toBe('cancelled')
    // External adopted agent remains alive across provider restart.
    expect(extRec.disposedCount).toBe(0)

    // Restarted provider instance: restoreOwnership -> discover() -> verify truth.
    const p2 = createDshRuntimeProvider(fake.port, { providerInstanceId: providerId })
    await p2.restoreOwnership([
      { nativeId: managedRef.nativeId, ownership: 'managed', nativeState: 'created' },
      { nativeId: asNativeSessionId('ext-adopted-1'), ownership: 'adopted', nativeState: 'created' },
      { nativeId: asNativeSessionId('reserved-flushed-1'), ownership: 'managed', nativeState: 'reserved' },
      { nativeId: asNativeSessionId('reserved-unflushed-1'), ownership: 'managed', nativeState: 'reserved' },
      { nativeId: asNativeSessionId('vanished-created-1'), ownership: 'managed', nativeState: 'created' },
    ])

    const discovered = await p2.discover()
    const byNative = new Map<string, (typeof discovered.items)[number]>(
      discovered.items.map((item) => [item.ref.nativeId, item]),
    )

    expect(byNative.get(managedRef.nativeId)?.ownership).toBe('managed')
    expect(byNative.get(managedRef.nativeId)?.lifecycle).toBe('cold')
    expect(byNative.get('ext-adopted-1')?.ownership).toBe('adopted')
    expect(byNative.get('ext-adopted-1')?.lifecycle).toBe('live')

    // Native persistence already exists for reserved-flushed-1 -> projected as 'created' and resumed via resumeAgent.
    expect(byNative.get('reserved-flushed-1')?.ownership).toBe('managed')
    expect(byNative.get('reserved-flushed-1')?.nativeState).toBe('created')
    const createsBefore = fake.getCreateCalls()
    const resumesBefore = fake.getResumeCalls()
    const resFlushed = await p2.execute(
      makeSessionRef(providerId, asNativeSessionId('reserved-flushed-1')),
      { kind: 'resume', requestId: asRequestId('r-flushed') },
    )
    expect(resFlushed.status).toBe('accepted')
    expect(fake.getCreateCalls()).toBe(createsBefore)
    expect(fake.getResumeCalls()).toBe(resumesBefore + 1)

    // Unflushed reserved session stays 'reserved' until materialized under its pre-allocated nativeId.
    expect(byNative.get('reserved-unflushed-1')?.nativeState).toBe('reserved')

    // Vanished created session is absent from discover() and rejects snapshot() with NOT_FOUND.
    expect(byNative.has('vanished-created-1')).toBe(false)
    let missingErr: unknown
    try {
      await p2.snapshot(makeSessionRef(providerId, asNativeSessionId('vanished-created-1')))
    } catch (err) {
      missingErr = err
    }
    expect(isConductableErrorV1(missingErr) && missingErr.code === 'NOT_FOUND').toBe(true)

    // Stale pre-restart approval decision cannot replay after restart.
    await p2.execute(managedRef, { kind: 'resume', requestId: asRequestId('r-m-after') })
    if (stalePending) {
      const replay = await p2.execute(managedRef, {
        kind: 'resolveRequest',
        requestId: asRequestId('r-stale-replay'),
        nativeRequestId: stalePending.nativeRequestId,
        actionDigest: stalePending.actionDigest,
        generation: stalePending.generation,
        decision: { action: 'approve' },
      })
      expect(replay.status).toBe('rejected')
      expect(replay.error?.code).toBe('EXPIRED')
    }

    await p2.dispose()
  })
})
