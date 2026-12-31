/**
 * Colocated regression tests for `DshRuntimeProvider` lifecycle, ownership, pagination,
 * in-flight deduplication, reload-safe approval IDs, and multi-question round trips.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId } from '@conductable/api-v1/common'
import { asProviderInstanceId } from '@conductable/api-v1/session'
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
      rec.events.push({ seq: rec.events.length + 1, type: 'user/message', data: msg })
      rec.events.push({
        seq: rec.events.length + 1,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `reply-${rec.followupCount}` }] } },
      })
    },
    steer() {},
    cancel() { rec.status = 'idle' },
    whenIdle: () => Promise.resolve(),
  }
}

function makeTestPort(overrides?: {
  onCreateAgent?: () => Promise<void>
  onFlush?: () => Promise<void>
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
      const rec: FakeAgent = {
        id: sessionId,
        status: 'idle',
        events: [...(persistedEvents.get(sessionId) ?? [])],
        disposedCount: 0,
        followupCount: 0,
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
      onFlush: async () => { throw new RangeError('disk full') },
    })
    const pFlush = createDshRuntimeProvider(fakeFlushFail.port, { providerInstanceId: asProviderInstanceId('dsh:flush-fail') })
    await expect(pFlush.create({ requestId: asRequestId('ff-1') })).rejects.toThrow('disk full')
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
})
