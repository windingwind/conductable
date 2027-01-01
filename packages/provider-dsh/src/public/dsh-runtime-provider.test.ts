/**
 * Colocated regression tests for `DshRuntimeProvider` lifecycle, ownership, pagination,
 * in-flight deduplication, reload-safe approval IDs, and multi-question round trips.
 */
import { describe, expect, it, vi } from 'vitest'
import { asRequestId, isConductableErrorV1 } from '@conductable/api-v1/common'
import { asNativeSessionId, asProviderInstanceId, makeSessionRef, type RuntimeEventV1 } from '@conductable/api-v1/session'
import type {
  DshAgent,
  DshAgentHandle,
  DshApprovalOutcome,
  DshApprovalRequest,
  DshHostPort,
  DshPersistedSnapshot,
  DshSessionEvent,
  DshUserQuestionAnswer,
  DshUserQuestionRequest,
} from '../infra/dsh-host-port.js'
import { createDshRuntimeProvider } from './dsh-runtime-provider.js'

interface FakeAgent {
  id: string
  status: 'idle' | 'running'
  events: DshSessionEvent[]
  disposedCount: number
  followupCount: number
  nextTurnEndReason?: unknown
  rejectWhenIdle?: boolean
  suppressTurnEvents?: boolean
}

function makeView(rec: FakeAgent): DshAgent {
  return {
    id: rec.id,
    get status() { return rec.status },
    session: {
      id: rec.id,
      get seq() { return rec.events.length },
      snapshotEvents: () => [...rec.events],
    },
    followup(msg) {
      rec.followupCount += 1
      if (rec.suppressTurnEvents) {
        rec.suppressTurnEvents = false
        return
      }
      rec.events.push({ seq: rec.events.length + 1, type: 'user/message', data: msg })
      const reason = rec.nextTurnEndReason ?? { kind: 'completed' }
      rec.nextTurnEndReason = undefined
      if (typeof reason === 'object' && reason !== null && (reason as { kind?: string }).kind === 'completed') {
        rec.events.push({
          seq: rec.events.length + 1,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: `reply-${rec.followupCount}` }] } },
        })
      }
      rec.events.push({ seq: rec.events.length + 1, type: 'turn/end', data: { turn: rec.followupCount, reason } })
    },
    steer() {},
    cancel() { rec.status = 'idle' },
    whenIdle: () => {
      if (rec.rejectWhenIdle) {
        rec.rejectWhenIdle = false
        return Promise.reject(new RangeError('driver crashed'))
      }
      return Promise.resolve()
    },
  }
}

function makeTestPort(overrides?: {
  onCreateAgent?: () => Promise<void>
  onFlush?: () => Promise<void>
  onResumeAgent?: () => Promise<void>
  onResumeAfterPublish?: () => Promise<void>
  onResumeError?: () => Error | undefined
}) {
  let nextId = 0
  let createCalls = 0
  const live = new Map<string, FakeAgent>()
  const persisted = new Map<string, DshPersistedSnapshot>()
  const persistedEvents = new Map<string, DshSessionEvent[]>()
  const approvalHandlers = new Set<(req: DshApprovalRequest) => Promise<DshApprovalOutcome> | undefined>()
  const questionHandlers = new Set<(req: DshUserQuestionRequest) => Promise<DshUserQuestionAnswer> | undefined>()

  const makeHandle = (rec: FakeAgent): DshAgentHandle => ({
    agent: makeView(rec),
    async dispose() {
      rec.disposedCount += 1
      live.delete(rec.id)
    },
  })

  const port: DshHostPort = {
    async createAgent(opts) {
      createCalls += 1
      if (overrides?.onCreateAgent) await overrides.onCreateAgent()
      const id = opts?.sessionId ?? `sess-${++nextId}`
      const rec: FakeAgent = { id, status: 'idle', events: [], disposedCount: 0, followupCount: 0 }
      live.set(id, rec)
      persisted.set(id, { id, eventCount: 0 })
      return makeHandle(rec)
    },
    async resumeAgent(sessionId) {
      if (overrides?.onResumeAgent) await overrides.onResumeAgent()
      const injectedErr = overrides?.onResumeError?.()
      if (injectedErr) throw injectedErr
      if (live.has(sessionId)) {
        throw new RangeError(`agent "${sessionId}" is already registered`)
      }
      const rec: FakeAgent = {
        id: sessionId,
        status: 'idle',
        events: [...(persistedEvents.get(sessionId) ?? [])],
        disposedCount: 0,
        followupCount: 0,
      }
      live.set(sessionId, rec)
      if (overrides?.onResumeAfterPublish) await overrides.onResumeAfterPublish()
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
      if (overrides?.onFlush) await overrides.onFlush()
      persistedEvents.set(session.id, [...session.snapshotEvents()])
    },
    onAgentStatus: () => () => {},
    onApprovalRequest: (h) => {
      approvalHandlers.add(h)
      return () => { approvalHandlers.delete(h) }
    },
    onUserQuestionRequest: (h) => {
      questionHandlers.add(h)
      return () => { questionHandlers.delete(h) }
    },
  }

  return {
    port,
    live,
    persisted,
    persistedEvents,
    getCreateCalls: () => createCalls,
    seedColdExternal(id: string, events: DshSessionEvent[] = []) {
      persisted.set(id, { id, eventCount: events.length })
      persistedEvents.set(id, [...events])
    },
    seedLiveExternal(id: string, status: 'idle' | 'running' = 'running') {
      const rec: FakeAgent = { id, status, events: [], disposedCount: 0, followupCount: 0 }
      live.set(id, rec)
      persisted.set(id, { id, eventCount: 0 })
      persistedEvents.set(id, [])
      return rec
    },
    triggerApproval(sessionId: string, toolName: string): Promise<DshApprovalOutcome> {
      const rec = live.get(sessionId)
      if (!rec) throw new RangeError(`No live agent ${sessionId}`)
      for (const h of approvalHandlers) {
        const res = h({ agent: makeView(rec), toolName, reason: `run ${toolName}` })
        if (res) return res
      }
      return Promise.resolve('unavailable')
    },
    triggerQuestion(sessionId: string, questions: DshUserQuestionRequest['questions']): Promise<DshUserQuestionAnswer> {
      const rec = live.get(sessionId)
      if (!rec) throw new RangeError(`No live agent ${sessionId}`)
      for (const h of questionHandlers) {
        const res = h({ agent: makeView(rec), questions })
        if (res) return res
      }
      return Promise.resolve({ answers: [] })
    },
  }
}

describe('DshRuntimeProvider regressions', () => {
  it('prevents a stale decision from before reload from settling a recreated approval with same session and tool', async () => {
    const fake = makeTestPort()
    const providerId = asProviderInstanceId('dsh:reload-test')
    const p1 = createDshRuntimeProvider(fake.port, { providerInstanceId: providerId })
    const created = await p1.create({ requestId: asRequestId('c1') })
    const ref = created.data?.sessionRef
    expect(ref).toBeDefined()
    if (!ref) return

    const oldPromise = fake.triggerApproval(ref.nativeId, 'bash')
    const oldPending = (await p1.snapshot(ref)).pendingRequests[0]
    expect(oldPending).toBeDefined()
    if (!oldPending) return

    await p1.dispose()
    expect(await oldPromise).toBe('cancelled')

    const p2 = createDshRuntimeProvider(fake.port, { providerInstanceId: providerId })
    await p2.execute(ref, { kind: 'resume', requestId: asRequestId('r1'), adopt: true })
    let newSettled = false
    const newPromise = fake.triggerApproval(ref.nativeId, 'bash').then((o) => {
      newSettled = true
      return o
    })
    const newPending = (await p2.snapshot(ref)).pendingRequests[0]
    expect(newPending?.nativeRequestId).not.toBe(oldPending.nativeRequestId)

    const replay = await p2.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('replay-1'),
      nativeRequestId: oldPending.nativeRequestId,
      actionDigest: oldPending.actionDigest,
      generation: oldPending.generation,
      decision: { action: 'approve' },
    })
    expect(replay.status).toBe('rejected')
    expect(replay.error?.code).toBe('EXPIRED')
    expect(newSettled).toBe(false)

    await p2.dispose()
    expect(await newPromise).toBe('cancelled')
  })

  it('requires adopt=true for cold observed sessions while allowing plain resume for detached managed sessions', async () => {
    const fake = makeTestPort()
    fake.seedColdExternal('ext-cold-1')
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: asProviderInstanceId('dsh:own') })

    const discovered = await provider.discover()
    const extObs = discovered.items.find((i) => i.ref.nativeId === 'ext-cold-1')
    expect(extObs?.ownership).toBe('observed')
    expect(extObs?.lifecycle).toBe('cold')
    if (!extObs) return

    const plainResume = await provider.execute(extObs.ref, { kind: 'resume', requestId: asRequestId('res-plain') })
    expect(plainResume.status).toBe('rejected')
    expect(plainResume.error?.code).toBe('CONFLICT')
    expect((await provider.snapshot(extObs.ref)).ownership).toBe('observed')

    const adoptResume = await provider.execute(extObs.ref, {
      kind: 'resume',
      requestId: asRequestId('res-adopt'),
      adopt: true,
    })
    expect(adoptResume.status).toBe('accepted')
    expect((await provider.snapshot(extObs.ref)).ownership).toBe('adopted')

    // Detaching an adopted session returns it to observed; a later plain resume must still require adopt=true.
    await provider.execute(extObs.ref, { kind: 'detach', requestId: asRequestId('det-adopt') })
    expect((await provider.snapshot(extObs.ref)).ownership).toBe('observed')
    const plainAfterAdoptDetach = await provider.execute(extObs.ref, {
      kind: 'resume',
      requestId: asRequestId('res-plain-after-adopt-detach'),
    })
    expect(plainAfterAdoptDetach.status).toBe('rejected')
    expect(plainAfterAdoptDetach.error?.code).toBe('CONFLICT')
    expect((await provider.snapshot(extObs.ref)).ownership).toBe('observed')

    // Managed session detached by this provider may resume without adopt=true.
    const created = await provider.create({ requestId: asRequestId('cr-m1') })
    const managedRef = created.data?.sessionRef
    if (!managedRef) return
    await provider.execute(managedRef, { kind: 'detach', requestId: asRequestId('det-m1') })
    const resumedManaged = await provider.execute(managedRef, { kind: 'resume', requestId: asRequestId('res-m1') })
    expect(resumedManaged.status).toBe('accepted')
    expect((await provider.snapshot(managedRef)).ownership).toBe('managed')
    await provider.dispose()
  })

  it('reads cold history via persistence handle and paginates both discover and history with nextCursor', async () => {
    const fake = makeTestPort()
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: asProviderInstanceId('dsh:page') })

    const c1 = await provider.create({ requestId: asRequestId('p-c1') })
    const c2 = await provider.create({ requestId: asRequestId('p-c2') })
    const ref1 = c1.data?.sessionRef
    if (!ref1 || !c2.data?.sessionRef) return

    await provider.execute(ref1, { kind: 'send', requestId: asRequestId('p-s1'), content: 'one' })
    await provider.execute(ref1, { kind: 'send', requestId: asRequestId('p-s2'), content: 'two' })
    await provider.execute(ref1, { kind: 'detach', requestId: asRequestId('p-det1') })

    // Cold history preserves all 4 entries and paginates via cursor/nextCursor.
    const hPage1 = await provider.history(ref1, { limit: 2 })
    expect(hPage1.items).toHaveLength(2)
    expect(hPage1.nextCursor).toBeDefined()
    const hPage2 = await provider.history(ref1, { limit: 2, ...(hPage1.nextCursor ? { cursor: hPage1.nextCursor } : {}) })
    expect(hPage2.items).toHaveLength(2)
    expect(hPage2.nextCursor).toBeUndefined()

    // discover() paginates with cursor/nextCursor and rejects explicit nonpositive limits.
    const dPage1 = await provider.discover({ limit: 1 })
    expect(dPage1.items).toHaveLength(1)
    expect(dPage1.nextCursor).toBeDefined()
    const dPage2 = await provider.discover({ limit: 1, ...(dPage1.nextCursor ? { cursor: dPage1.nextCursor } : {}) })
    expect(dPage2.items).toHaveLength(1)
    expect(dPage2.nextCursor).toBeUndefined()
    await expect(provider.discover({ limit: 0 })).rejects.toMatchObject({ code: 'INVALID' })
    await expect(provider.discover({ limit: -1 })).rejects.toMatchObject({ code: 'INVALID' })
    await provider.dispose()
  })

  it('deduplicates concurrent identical create and execute commands before host I/O', async () => {
    let releaseCreate!: () => void
    const createGate = new Promise<void>((r) => { releaseCreate = r })
    const fake = makeTestPort({ onCreateAgent: () => createGate })
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: asProviderInstanceId('dsh:dedupe') })

    const pCreate1 = provider.create({ requestId: asRequestId('dup-create') })
    const pCreate2 = provider.create({ requestId: asRequestId('dup-create') })
    releaseCreate()
    const [r1, r2] = await Promise.all([pCreate1, pCreate2])
    expect(fake.getCreateCalls()).toBe(1)
    expect(r1.data?.sessionRef.id).toBe(r2.data?.sessionRef.id)
    const ref = r1.data?.sessionRef
    if (!ref) return

    const [s1, s2] = await Promise.all([
      provider.execute(ref, { kind: 'send', requestId: asRequestId('dup-send'), content: 'hi' }),
      provider.execute(ref, { kind: 'send', requestId: asRequestId('dup-send'), content: 'hi' }),
    ])
    expect(s1.status).toBe('accepted')
    expect(s2.status).toBe('accepted')
    expect(fake.live.get(ref.nativeId)?.followupCount).toBe(1)
    await provider.dispose()
  })

  it('closes late handles acquired during dispose and cleans up handles on flush failure', async () => {
    let releaseCreate!: () => void
    const createGate = new Promise<void>((r) => { releaseCreate = r })
    const fake = makeTestPort({ onCreateAgent: () => createGate })
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: asProviderInstanceId('dsh:late') })

    const createPromise = provider.create({ requestId: asRequestId('late-c1') })
    await provider.dispose()
    releaseCreate()
    const receipt = await createPromise
    expect(receipt.status).toBe('rejected')
    expect(receipt.error?.code).toBe('UNAVAILABLE')
    expect(fake.live.size).toBe(0)

    const fakeFlushFail = makeTestPort({
      onFlush: async () => { throw new RangeError('disk full secret-path /private/key') },
    })
    const pFlush = createDshRuntimeProvider(fakeFlushFail.port, { providerInstanceId: asProviderInstanceId('dsh:flush-fail') })
    let flushErr: unknown
    try {
      await pFlush.create({ requestId: asRequestId('ff-1') })
    } catch (err) {
      flushErr = err
    }
    expect(isConductableErrorV1(flushErr)).toBe(true)
    if (isConductableErrorV1(flushErr)) {
      expect(flushErr.code).toBe('UNAVAILABLE')
      expect(flushErr.message).not.toContain('disk full')
      expect(flushErr.message).not.toContain('/private/key')
    }
    expect(fakeFlushFail.live.size).toBe(0)
    await pFlush.dispose()
  })

  it('preserves choices and collects every answer for a multi-question request before settling', async () => {
    const fake = makeTestPort()
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: asProviderInstanceId('dsh:multi-q') })
    const created = await provider.create({ requestId: asRequestId('mq-c1') })
    const ref = created.data?.sessionRef
    if (!ref) return

    let settled = false
    const qPromise = fake
      .triggerQuestion(ref.nativeId, [
        { id: 'q1', question: 'Target env?', options: [{ label: 'staging' }, { label: 'prod' }] },
        { id: 'q2', question: 'Release note?' },
      ])
      .then((ans) => {
        settled = true
        return ans
      })

    const snap1 = await provider.snapshot(ref)
    expect(snap1.pendingRequests).toHaveLength(2)
    expect(snap1.pendingRequests[0]?.detail).toMatchObject({ questionId: 'q1', choices: ['staging', 'prod'] })
    expect(snap1.pendingRequests[1]?.detail).toMatchObject({ questionId: 'q2', choices: [] })

    const first = snap1.pendingRequests[0]
    const second = snap1.pendingRequests[1]
    if (!first || !second) return

    const r1 = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('mq-a1'),
      nativeRequestId: first.nativeRequestId,
      actionDigest: first.actionDigest,
      generation: first.generation,
      decision: { action: 'answer', answer: 'staging' },
    })
    expect(r1.status).toBe('accepted')
    expect(settled).toBe(false)

    const r2 = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('mq-a2'),
      nativeRequestId: second.nativeRequestId,
      actionDigest: second.actionDigest,
      generation: second.generation,
      decision: { action: 'answer', answer: 'hotfix-1' },
    })
    expect(r2.status).toBe('accepted')
    expect(await qPromise).toEqual({
      answers: [
        { id: 'q1', selected: ['staging'] },
        { id: 'q2', selected: [], custom: 'hotfix-1' },
      ],
    })
    await provider.dispose()
  })

  it('adopts an already-running external session without calling resumeAgent or disposing external ownership, and maps resume errors to receipts', async () => {
    const fake = makeTestPort()
    const extRec = fake.seedLiveExternal('ext-live-1', 'running')
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: asProviderInstanceId('dsh:adopt-live') })

    const discovered = await provider.discover()
    const obs = discovered.items.find((i) => i.ref.nativeId === 'ext-live-1')
    expect(obs?.ownership).toBe('observed')
    expect(obs?.lifecycle).toBe('live')
    if (!obs) return

    const adopted = await provider.execute(obs.ref, {
      kind: 'resume',
      requestId: asRequestId('adopt-live-1'),
      adopt: true,
    })
    expect(adopted.status).toBe('accepted')
    expect((await provider.snapshot(obs.ref)).ownership).toBe('adopted')

    const sendRes = await provider.execute(obs.ref, {
      kind: 'send',
      requestId: asRequestId('adopt-live-send'),
      content: 'ping',
    })
    expect(sendRes.status).toBe('accepted')
    expect(extRec.followupCount).toBe(1)

    // Detaching a non-owning adopted live session returns it to observed without disposing the external agent.
    await provider.execute(obs.ref, { kind: 'detach', requestId: asRequestId('adopt-live-detach') })
    expect(extRec.disposedCount).toBe(0)
    expect(fake.live.has('ext-live-1')).toBe(true)
    expect((await provider.snapshot(obs.ref)).ownership).toBe('observed')

    // Upstream resume failure on a cold session maps to a rejected receipt instead of throwing a raw Error.
    const failingFake = makeTestPort({ onResumeError: () => new RangeError('agent "cold-fail" is already registered') })
    failingFake.seedColdExternal('cold-fail')
    const pFail = createDshRuntimeProvider(failingFake.port, { providerInstanceId: asProviderInstanceId('dsh:resume-err') })
    const coldRef = (await pFail.discover()).items[0]?.ref
    if (!coldRef) return
    const failedReceipt = await pFail.execute(coldRef, {
      kind: 'resume',
      requestId: asRequestId('res-err-1'),
      adopt: true,
    })
    expect(failedReceipt.status).toBe('rejected')
    expect(failedReceipt.error?.code).toBe('CONFLICT')

    await pFail.dispose()
    await provider.dispose()
  })

  it('settles send commands with failed when the DSH turn ends with error, aborted, or driver rejection', async () => {
    const fake = makeTestPort()
    const provider = createDshRuntimeProvider(fake.port, {
      providerInstanceId: asProviderInstanceId('dsh:settle'),
      turnStartTimeoutMs: 5,
    })
    const settledEvents: Extract<RuntimeEventV1, { kind: 'command.settled' }>[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'command.settled') settledEvents.push(ev)
    })

    const created = await provider.create({ requestId: asRequestId('st-c1') })
    const ref = created.data?.sessionRef
    if (!ref) return
    const rec = fake.live.get(ref.nativeId)
    if (!rec) return

    // 1. Normal completion
    rec.nextTurnEndReason = { kind: 'completed' }
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('st-ok'), content: 'ok' })
    await new Promise((r) => setTimeout(r, 10))
    const okEv = settledEvents.find((e) => e.requestId === 'st-ok')
    expect(okEv?.outcome).toBe('completed')

    // 2. Cancelled / aborted turn
    rec.nextTurnEndReason = { kind: 'aborted', reason: { kind: 'user' } }
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('st-abort'), content: 'cancel me' })
    await new Promise((r) => setTimeout(r, 10))
    const abortEv = settledEvents.find((e) => e.requestId === 'st-abort')
    expect(abortEv?.outcome).toBe('failed')
    expect(abortEv?.detail).toMatchObject({ turnEndReason: 'aborted' })

    // 3. Errored turn
    rec.nextTurnEndReason = { kind: 'error', error: { code: 'SERVER', message: 'upstream 500' } }
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('st-err'), content: 'fail me' })
    await new Promise((r) => setTimeout(r, 10))
    const errEv = settledEvents.find((e) => e.requestId === 'st-err')
    expect(errEv?.outcome).toBe('failed')
    expect(errEv?.detail).toMatchObject({ turnEndReason: 'error' })

    // 4. whenIdle rejection
    rec.rejectWhenIdle = true
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('st-crash'), content: 'crash' })
    await new Promise((r) => setTimeout(r, 10))
    const crashEv = settledEvents.find((e) => e.requestId === 'st-crash')
    expect(crashEv?.outcome).toBe('failed')

    // 5. Missing correlation (whenIdle resolves without matching user/message + turn/end) -> in-doubt
    rec.suppressTurnEvents = true
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('st-indoubt'), content: 'missing events' })
    await new Promise((r) => setTimeout(r, 10))
    const inDoubtEv = settledEvents.find((e) => e.requestId === 'st-indoubt')
    expect(inDoubtEv?.outcome).toBe('in-doubt')
    expect(inDoubtEv?.error?.code).toBe('IN_DOUBT')

    // 6. Unrecognized future terminal reason -> in-doubt (not failed)
    rec.nextTurnEndReason = { kind: 'future' }
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('st-future'), content: 'future reason' })
    await new Promise((r) => setTimeout(r, 10))
    const futureEv = settledEvents.find((e) => e.requestId === 'st-future')
    expect(futureEv?.outcome).toBe('in-doubt')
    expect(futureEv?.error?.code).toBe('IN_DOUBT')

    await provider.dispose()
  })

  it('preserves owned handle release across both concurrent resume orderings while keeping agent live until detach/dispose', async () => {
    // Ordering A: first resume finishes while second awaits shared per-nativeId acquisition.
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const fakeA = makeTestPort({ onResumeAgent: () => firstGate })
    fakeA.seedColdExternal('cold-race-a')
    const pA = createDshRuntimeProvider(fakeA.port, { providerInstanceId: asProviderInstanceId('dsh:race-a') })
    const refA = (await pA.discover()).items[0]?.ref
    if (!refA) return

    const a1 = pA.execute(refA, { kind: 'resume', requestId: asRequestId('race-a1'), adopt: true })
    const a2 = pA.execute(refA, { kind: 'resume', requestId: asRequestId('race-a2'), adopt: true })
    await new Promise((r) => setTimeout(r, 10))
    releaseFirst()
    const [resA1, resA2] = await Promise.all([a1, a2])
    expect(resA1.status).toBe('accepted')
    expect(resA2.status).toBe('accepted')
    const recA = fakeA.live.get('cold-race-a')
    expect(recA?.disposedCount).toBe(0)
    await pA.dispose()
    expect(recA?.disposedCount).toBe(1)

    // Ordering B (opposite): winning resume publishes live agent in host, pauses BEFORE returning handle
    // while second resume arrives. Shared acquisition keeps the winning handle alive until detach/dispose.
    let releaseAfterPublish!: () => void
    const afterPublishGate = new Promise<void>((resolve) => { releaseAfterPublish = resolve })
    const fakeB = makeTestPort({ onResumeAfterPublish: () => afterPublishGate })
    fakeB.seedColdExternal('cold-race-b')
    const pB = createDshRuntimeProvider(fakeB.port, { providerInstanceId: asProviderInstanceId('dsh:race-b') })
    const refB = (await pB.discover()).items[0]?.ref
    if (!refB) return

    const b1 = pB.execute(refB, { kind: 'resume', requestId: asRequestId('race-b1'), adopt: true })
    await new Promise((r) => setTimeout(r, 10))
    // Live agent is already published in host while b1 is still awaiting handle return.
    expect(fakeB.live.has('cold-race-b')).toBe(true)
    const b2 = pB.execute(refB, { kind: 'resume', requestId: asRequestId('race-b2'), adopt: true })
    await new Promise((r) => setTimeout(r, 10))
    releaseAfterPublish()
    const [resB1, resB2] = await Promise.all([b1, b2])
    expect(resB1.status).toBe('accepted')
    expect(resB2.status).toBe('accepted')
    const recB = fakeB.live.get('cold-race-b')
    expect(recB).toBeDefined()
    expect(recB?.disposedCount).toBe(0)
    expect(fakeB.live.has('cold-race-b')).toBe(true)

    await pB.execute(refB, { kind: 'detach', requestId: asRequestId('race-b-detach') })
    expect(recB?.disposedCount).toBe(1)
    await pB.dispose()
    expect(recB?.disposedCount).toBe(1)
  })

  it('releases acquired handle and reports in-doubt when flushSession fails for a restored reserved session', async () => {
    const fake = makeTestPort({
      onFlush: async () => { throw new RangeError('disk write error') },
    })
    const providerId = asProviderInstanceId('dsh:reserved-flush-fail')
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: providerId })
    const settledEvents: Extract<RuntimeEventV1, { kind: 'command.settled' }>[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'command.settled') settledEvents.push(ev)
    })

    await provider.restoreOwnership([
      { nativeId: asNativeSessionId('reserved-fail-1'), ownership: 'managed', nativeState: 'reserved' },
    ])
    const ref = makeSessionRef(providerId, asNativeSessionId('reserved-fail-1'))
    const receipt = await provider.execute(ref, {
      kind: 'resume',
      requestId: asRequestId('res-flush-fail-1'),
    })

    expect(receipt.status).toBe('in-doubt')
    expect(receipt.error?.code).toBe('IN_DOUBT')
    expect(fake.live.has('reserved-fail-1')).toBe(false)
    const settled = settledEvents.find((e) => e.requestId === 'res-flush-fail-1')
    expect(settled?.outcome).toBe('in-doubt')
    expect(settled?.error?.code).toBe('IN_DOUBT')
    await provider.dispose()
  })

  it('reports nativeState on create, advertises session.createEmpty (not toolAttachment), and restores managed/adopted/reserved ownership', async () => {
    const fake = makeTestPort()
    fake.seedColdExternal('persisted-managed-1')
    fake.seedColdExternal('persisted-adopted-1')
    const providerId = asProviderInstanceId('dsh:baseline')
    const provider = createDshRuntimeProvider(fake.port, { providerInstanceId: providerId })

    expect(provider.describe().supportedCapabilities).toContain('session.createEmpty')
    expect(provider.describe().supportedCapabilities).not.toContain('session.toolAttachment')
    const caps = await provider.capabilities()
    expect(caps.capabilities['session.createEmpty']?.supported).toBe(true)
    expect(caps.capabilities['session.toolAttachment']?.supported).toBe(false)

    const created = await provider.create({ requestId: asRequestId('corr-create-1') })
    expect(created.status).toBe('accepted')
    expect(created.data?.nativeState).toBe('created')

    await provider.restoreOwnership([
      { nativeId: asNativeSessionId('persisted-managed-1'), ownership: 'managed', nativeState: 'created' },
      { nativeId: asNativeSessionId('persisted-adopted-1'), ownership: 'adopted', nativeState: 'created' },
      { nativeId: asNativeSessionId('reserved-prealloc-1'), ownership: 'managed', nativeState: 'reserved' },
    ])

    const discovered = await provider.discover()
    const managedObs = discovered.items.find((i) => i.ref.nativeId === 'persisted-managed-1')
    const adoptedObs = discovered.items.find((i) => i.ref.nativeId === 'persisted-adopted-1')
    const reservedObs = discovered.items.find((i) => i.ref.nativeId === 'reserved-prealloc-1')
    expect(managedObs?.ownership).toBe('managed')
    expect(adoptedObs?.ownership).toBe('adopted')
    expect(reservedObs?.ownership).toBe('managed')
    expect(reservedObs?.nativeState).toBe('reserved')

    // Restored managed/adopted sessions resume without adopt=true and preserve ownership.
    const managedRef = makeSessionRef(providerId, asNativeSessionId('persisted-managed-1'))
    const resManaged = await provider.execute(managedRef, { kind: 'resume', requestId: asRequestId('corr-res-m') })
    expect(resManaged.status).toBe('accepted')
    expect((await provider.snapshot(managedRef)).ownership).toBe('managed')

    const adoptedRef = makeSessionRef(providerId, asNativeSessionId('persisted-adopted-1'))
    const resAdopted = await provider.execute(adoptedRef, { kind: 'resume', requestId: asRequestId('corr-res-a') })
    expect(resAdopted.status).toBe('accepted')
    expect((await provider.snapshot(adoptedRef)).ownership).toBe('adopted')

    // Restored reserved session materializes under its pre-allocated nativeId on resume.
    const reservedRef = makeSessionRef(providerId, asNativeSessionId('reserved-prealloc-1'))
    const resReserved = await provider.execute(reservedRef, { kind: 'resume', requestId: asRequestId('corr-res-r') })
    expect(resReserved.status).toBe('accepted')
    const liveReserved = await provider.snapshot(reservedRef)
    expect(liveReserved.lifecycle).toBe('live')
    expect(liveReserved.ownership).toBe('managed')
    expect(liveReserved.nativeState).toBe('created')
    expect(liveReserved.ref.nativeId).toBe('reserved-prealloc-1')

    await provider.dispose()
  })

  it('waits for observable turn/start when followup does not mark the agent busy synchronously and ignores early idle notifications', async () => {
    const events: DshSessionEvent[] = []
    let status: 'idle' | 'running' = 'idle'
    let idlePromise: Promise<void> = Promise.resolve()
    let resolveIdle: (() => void) | undefined
    const statusListeners = new Set<(agent: DshAgent, st: 'idle' | 'running') => void>()

    const agent: DshAgent = {
      id: 'delayed-sess-1',
      get status() { return status },
      session: {
        id: 'delayed-sess-1',
        get seq() { return events.length },
        snapshotEvents: () => [...events],
      },
      followup(msg) {
        // Emit a spurious early 'idle' before the delayed turn actually starts,
        // proving idle notifications do not prematurely release the turn-start wait.
        queueMicrotask(() => {
          for (const fn of statusListeners) fn(agent, 'idle')
        })
        setTimeout(() => {
          status = 'running'
          idlePromise = new Promise<void>((r) => { resolveIdle = r })
          for (const fn of statusListeners) fn(agent, 'running')
          events.push({ seq: events.length + 1, type: 'user/message', data: msg })
          events.push({ seq: events.length + 1, type: 'turn/start', data: { turn: 1 } })
          setTimeout(() => {
            events.push({
              seq: events.length + 1,
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: 'delayed-reply' }] } },
            })
            events.push({ seq: events.length + 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
            status = 'idle'
            for (const fn of statusListeners) fn(agent, 'idle')
            resolveIdle?.()
          }, 20)
        }, 30)
      },
      steer() {},
      cancel() {
        status = 'idle'
        for (const fn of statusListeners) fn(agent, 'idle')
        resolveIdle?.()
      },
      whenIdle: () => idlePromise,
    }

    const delayPort: DshHostPort = {
      createAgent: async () => ({ agent, dispose: async () => {} }),
      resumeAgent: async () => ({ agent, dispose: async () => {} }),
      getLiveAgent: (id) => (id === agent.id ? agent : undefined),
      listLiveAgents: () => [agent],
      listPersistedSessions: async () => [{ id: agent.id, eventCount: events.length }],
      statPersistedSession: async (id) => (id === agent.id ? { id: agent.id, eventCount: events.length } : undefined),
      readPersistedEvents: async () => [...events],
      flushSession: async () => {},
      onAgentStatus: (handler) => {
        statusListeners.add(handler)
        return () => { statusListeners.delete(handler) }
      },
      onApprovalRequest: () => () => {},
      onUserQuestionRequest: () => () => {},
    }

    const provider = createDshRuntimeProvider(delayPort, { providerInstanceId: asProviderInstanceId('dsh:delayed') })
    const settledEvents: Extract<RuntimeEventV1, { kind: 'command.settled' }>[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'command.settled') settledEvents.push(ev)
    })

    try {
      const created = await provider.create({ requestId: asRequestId('delay-create') })
      const ref = created.data!.sessionRef
      const receipt = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('delay-send-1'),
        content: 'hello async driver',
      })
      expect(receipt.status).toBe('accepted')

      const settled = await new Promise<Extract<RuntimeEventV1, { kind: 'command.settled' }>>((resolvePromise, rejectPromise) => {
        let stopped = false
        let pollTimer: ReturnType<typeof setTimeout> | undefined
        const deadline = setTimeout(() => {
          stopped = true
          if (pollTimer !== undefined) clearTimeout(pollTimer)
          rejectPromise(new Error('Timed out waiting for delayed send settlement'))
        }, 1000)
        const check = () => {
          if (stopped) return
          const hit = settledEvents.find((e) => e.requestId === 'delay-send-1')
          if (hit) {
            stopped = true
            clearTimeout(deadline)
            resolvePromise(hit)
            return
          }
          pollTimer = setTimeout(check, 10)
        }
        check()
      })

      expect(settled.outcome).toBe('completed')
      expect(settled.detail).toMatchObject({ turnEndReason: 'completed' })
    } finally {
      await provider.dispose()
    }
  })

  it('settles a silent host once as IN_DOUBT at the bounded turn-start deadline and ignores late status transitions', async () => {
    vi.useFakeTimers()
    const statusListeners = new Set<(agent: DshAgent, st: 'idle' | 'running') => void>()
    let status: 'idle' | 'running' = 'idle'
    const agent: DshAgent = {
      id: 'silent-sess-1',
      get status() { return status },
      session: { id: 'silent-sess-1', seq: 0, snapshotEvents: () => [] },
      followup() {
        // Silent drop: never transitions to running and never appends events.
      },
      steer() {},
      cancel() { status = 'idle' },
      whenIdle: () => Promise.resolve(),
    }
    const silentPort: DshHostPort = {
      createAgent: async () => ({ agent, dispose: async () => {} }),
      resumeAgent: async () => ({ agent, dispose: async () => {} }),
      getLiveAgent: (id) => (id === agent.id ? agent : undefined),
      listLiveAgents: () => [agent],
      listPersistedSessions: async () => [{ id: agent.id, eventCount: 0 }],
      statPersistedSession: async (id) => (id === agent.id ? { id: agent.id, eventCount: 0 } : undefined),
      readPersistedEvents: async () => [],
      flushSession: async () => {},
      onAgentStatus: (handler) => {
        statusListeners.add(handler)
        return () => { statusListeners.delete(handler) }
      },
      onApprovalRequest: () => () => {},
      onUserQuestionRequest: () => () => {},
    }

    const provider = createDshRuntimeProvider(silentPort, { providerInstanceId: asProviderInstanceId('dsh:silent') })
    const settledEvents: Extract<RuntimeEventV1, { kind: 'command.settled' }>[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'command.settled') settledEvents.push(ev)
    })

    try {
      const created = await provider.create({ requestId: asRequestId('silent-create') })
      const ref = created.data!.sessionRef
      const receipt = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('silent-send-1'),
        content: 'dropped wake',
      })
      expect(receipt.status).toBe('accepted')

      // Before the 5000ms bounded deadline, no premature settlement has fired.
      await vi.advanceTimersByTimeAsync(4_999)
      expect(settledEvents.filter((e) => e.requestId === 'silent-send-1')).toHaveLength(0)

      // At the deadline, settles exactly once as IN_DOUBT.
      await vi.advanceTimersByTimeAsync(1)
      const afterTimeout = settledEvents.filter((e) => e.requestId === 'silent-send-1')
      expect(afterTimeout).toHaveLength(1)
      expect(afterTimeout[0]?.outcome).toBe('in-doubt')
      expect(afterTimeout[0]?.error?.code).toBe('IN_DOUBT')

      // A late status transition after timeout must not emit a duplicate settlement.
      status = 'running'
      for (const fn of statusListeners) fn(agent, 'running')
      status = 'idle'
      for (const fn of statusListeners) fn(agent, 'idle')
      await vi.advanceTimersByTimeAsync(100)
      expect(settledEvents.filter((e) => e.requestId === 'silent-send-1')).toHaveLength(1)
    } finally {
      await provider.dispose()
      vi.useRealTimers()
    }
  })
})
