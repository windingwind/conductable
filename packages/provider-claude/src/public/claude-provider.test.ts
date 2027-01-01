/**
 * Unit & regression tests for ClaudeRuntimeProvider: pinned UUID rediscovery, strict generation
 * fencing across reload, post-dispose rejection, synchronous startTurn throw, missing terminal
 * result -> in-doubt, and explicit expiration of deferred_tool_use.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId } from '@conductable/api-v1/common'
import type { BindingId, ParticipantId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type HistoryEntryV1,
  type RuntimeEventV1,
  type SessionRef,
  type ToolsetRef,
} from '@conductable/api-v1/session'
import type {
  ClaudePermissionOutcome,
  ClaudeRuntimeTransport,
  ClaudeStreamEvent,
  ClaudeTurnHandle,
  ClaudeTurnParams,
  PersistedClaudeSession,
} from '../domain/types.js'
import { ClaudeRuntimeProvider } from './claude-provider.js'

interface FakeTurnControl {
  readonly params: ClaudeTurnParams
  interrupted: boolean
  closed: boolean
  push(event: ClaudeStreamEvent): void
  finish(): void
  fail(err: Error): void
}

function makeFakeTransport(): {
  readonly transport: ClaudeRuntimeTransport
  readonly turns: FakeTurnControl[]
  readonly historyByNativeId: Map<string, HistoryEntryV1[]>
  readonly persisted: PersistedClaudeSession[]
  autoComplete: boolean
  throwOnStart: Error | null
} {
  const turns: FakeTurnControl[] = []
  const historyByNativeId = new Map<string, HistoryEntryV1[]>()
  const persisted: PersistedClaudeSession[] = []
  const state = { autoComplete: true, throwOnStart: null as Error | null }

  const transport: ClaudeRuntimeTransport = {
    startTurn(params: ClaudeTurnParams): ClaudeTurnHandle {
      if (state.throwOnStart) {
        const err = state.throwOnStart
        state.throwOnStart = null
        throw err
      }
      const queue: ClaudeStreamEvent[] = []
      let waiting: (() => void) | null = null
      let done = false
      let failure: Error | null = null
      const wake = () => {
        if (waiting) {
          const fn = waiting
          waiting = null
          fn()
        }
      }
      const control: FakeTurnControl = {
        params,
        interrupted: false,
        closed: false,
        push(ev) {
          queue.push(ev)
          wake()
        },
        finish() {
          done = true
          wake()
        },
        fail(err) {
          failure = err
          done = true
          wake()
        },
      }
      turns.push(control)
      if (state.autoComplete) {
        const sid = params.sessionId ?? params.resumeNativeId ?? 'fallback-id'
        queue.push(
          { kind: 'init', nativeSessionId: sid },
          { kind: 'assistant_text', text: `echo:${params.prompt}` },
          { kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' },
        )
        done = true
      }
      const events: AsyncIterable<ClaudeStreamEvent> = {
        async *[Symbol.asyncIterator]() {
          while (true) {
            while (queue.length > 0) {
              const next = queue.shift()
              if (next) yield next
            }
            if (failure) throw failure
            if (done) return
            await new Promise<void>((r) => {
              waiting = r
            })
          }
        },
      }
      return {
        events,
        interrupt: async () => {
          control.interrupted = true
          control.push({ kind: 'result', isError: false, stopReason: 'interrupted', terminalReason: 'aborted_streaming' })
          control.finish()
        },
        close: () => {
          control.closed = true
        },
      }
    },
    listHistory: async (nativeId) => historyByNativeId.get(nativeId) ?? [],
    discoverPersisted: async () => persisted,
    persistPendingSession: async () => undefined,
    clearPendingSession: async () => undefined,
  }

  return {
    transport,
    turns,
    historyByNativeId,
    persisted,
    get autoComplete() {
      return state.autoComplete
    },
    set autoComplete(v: boolean) {
      state.autoComplete = v
    },
    get throwOnStart() {
      return state.throwOnStart
    },
    set throwOnStart(v: Error | null) {
      state.throwOnStart = v
    },
  }
}

async function createManaged(provider: ClaudeRuntimeProvider, reqId = 'create-1'): Promise<SessionRef> {
  const receipt = await provider.create({ requestId: asRequestId(reqId), workspace: { rootPath: '/tmp/ws' } })
  if (!receipt.data?.sessionRef) throw new Error('expected sessionRef')
  return receipt.data.sessionRef
}

async function waitForIdle(provider: ClaudeRuntimeProvider, ref: SessionRef): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if ((await provider.snapshot(ref)).activity === 'idle') return
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('ClaudeRuntimeProvider', () => {
  it('pins allocated UUID as SDK sessionId on first turn, resumes on turn 2, and preserves SessionRef on rediscovery', async () => {
    const fake = makeFakeTransport()
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const ref = await createManaged(provider)

    await provider.execute(ref, { kind: 'send', requestId: asRequestId('s1'), content: 'turn 1' })
    await waitForIdle(provider, ref)
    expect(fake.turns[0]?.params.sessionId).toBe(ref.nativeId)
    expect(fake.turns[0]?.params.resumeNativeId).toBeUndefined()

    await provider.execute(ref, { kind: 'send', requestId: asRequestId('s2'), content: 'turn 2' })
    await waitForIdle(provider, ref)
    expect(fake.turns[1]?.params.sessionId).toBeUndefined()
    expect(fake.turns[1]?.params.resumeNativeId).toBe(ref.nativeId)

    fake.persisted.push({ nativeId: ref.nativeId, cwd: '/tmp/ws', title: 'Pinned' })
    const sameProviderDiscover = await provider.discover()
    expect(sameProviderDiscover.items).toHaveLength(1)

    const freshProvider = new ClaudeRuntimeProvider(fake.transport)
    const freshDiscover = await freshProvider.discover()
    expect(freshDiscover.items).toHaveLength(1)
    expect(freshDiscover.items[0]?.ref.id).toBe(ref.id)
  })

  it('fences late turn-1 events and permission callbacks after reload without disrupting turn 2', async () => {
    const fake = makeFakeTransport()
    fake.autoComplete = false
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const ref = await createManaged(provider)
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('turn-1'), content: 'old turn' })
    const turn1 = fake.turns[0]
    if (!turn1) throw new Error('expected turn 1')

    provider.reload('simulated reload mid-turn')
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('turn-2'), content: 'new turn' })
    const turn2 = fake.turns[1]
    if (!turn2) throw new Error('expected turn 2')

    const latePerm: ClaudePermissionOutcome = await turn1.params.onPermissionRequest({
      requestId: 'late-req',
      toolUseId: 'late-tool',
      toolName: 'Write',
      input: { file_path: '/tmp/ws/late.txt', content: 'x' },
      signal: new AbortController().signal,
    })
    expect(latePerm.kind).toBe('deny')

    turn1.push({ kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' })
    turn1.finish()
    await new Promise((r) => setTimeout(r, 15))

    expect(events.some((e) => e.kind === 'command.settled' && e.requestId === 'turn-1')).toBe(false)
    expect((await provider.snapshot(ref)).activity).toBe('running')

    turn2.push({ kind: 'init', nativeSessionId: ref.nativeId })
    turn2.push({ kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' })
    turn2.finish()
    await waitForIdle(provider, ref)
    expect(events.some((e) => e.kind === 'command.settled' && e.requestId === 'turn-2' && e.generation === 2)).toBe(true)
  })

  it('closes adapter-started turn on adopted session during reload while preserving adopted ownership and late-callback guard', async () => {
    const fake = makeFakeTransport()
    fake.autoComplete = false
    const provider = new ClaudeRuntimeProvider(fake.transport)

    const observed = provider.seedObservedSession('adopted-reload-1', { rootPath: '/tmp/ws' }, 'External')
    const adoptReceipt = await provider.execute(observed, {
      kind: 'resume',
      requestId: asRequestId('adopt-for-reload'),
      adopt: true,
    })
    expect(adoptReceipt.status).toBe('accepted')

    await provider.execute(observed, { kind: 'send', requestId: asRequestId('adopted-turn-1'), content: 'first' })
    const turn1 = fake.turns[0]
    if (!turn1) throw new Error('expected adopted turn 1')

    provider.reload('reload during adopted turn')
    expect(turn1.closed).toBe(true)
    const snapAfterReload = await provider.snapshot(observed)
    expect(snapAfterReload.ownership).toBe('adopted')
    expect(snapAfterReload.activity).toBe('idle')

    const latePerm = await turn1.params.onPermissionRequest({
      requestId: 'adopted-late-req',
      toolUseId: 'adopted-late-tool',
      toolName: 'Write',
      input: { file_path: '/tmp/ws/late.txt', content: 'x' },
      signal: new AbortController().signal,
    })
    expect(latePerm.kind).toBe('deny')

    turn1.push({ kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' })
    turn1.finish()
    await new Promise((r) => setTimeout(r, 10))

    const send2 = await provider.execute(observed, {
      kind: 'send',
      requestId: asRequestId('adopted-turn-2'),
      content: 'second after reload',
    })
    expect(send2.status).toBe('accepted')
  })

  it('rejects create and execute after dispose without starting transport', async () => {
    const fake = makeFakeTransport()
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const ref = await createManaged(provider)
    provider.dispose()

    const c = await provider.create({ requestId: asRequestId('after-dispose-create') })
    const s = await provider.execute(ref, { kind: 'send', requestId: asRequestId('after-dispose-send'), content: 'no' })
    expect(c.status).toBe('rejected')
    expect(c.error?.code).toBe('UNAVAILABLE')
    expect(s.status).toBe('rejected')
    expect(s.error?.code).toBe('UNAVAILABLE')
    expect(fake.turns).toHaveLength(0)
  })

  it('handles synchronous startTurn throw and missing terminal result as in-doubt without wedging session', async () => {
    const fake = makeFakeTransport()
    fake.throwOnStart = new Error('sync spawn failure')
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const ref = await createManaged(provider)
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('sync-throw'), content: 'boom' })
    await waitForIdle(provider, ref)
    expect(events.some((e) => e.kind === 'command.settled' && e.requestId === 'sync-throw' && e.outcome === 'in-doubt')).toBe(true)

    // Empty stream with no result event must settle as in-doubt, never completed.
    fake.autoComplete = false
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('empty-stream'), content: 'eof' })
    fake.turns[0]?.finish()
    await waitForIdle(provider, ref)
    expect(events.some((e) => e.kind === 'command.settled' && e.requestId === 'empty-stream' && e.outcome === 'in-doubt')).toBe(true)
    expect(events.some((e) => e.kind === 'turn.completed' && e.outcome === 'unknown')).toBe(true)
  })

  it('expires unsupported deferred_tool_use events explicitly in M2', async () => {
    const fake = makeFakeTransport()
    fake.autoComplete = false
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const ref = await createManaged(provider)
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('defer-ev'), content: 'write' })
    const turn = fake.turns[0]
    turn?.push({ kind: 'init', nativeSessionId: ref.nativeId })
    turn?.push({ kind: 'deferred_tool_use', toolUseId: 'toolu-def-1', toolName: 'Write', input: {} })
    turn?.push({ kind: 'result', isError: false, stopReason: 'tool_deferred', terminalReason: 'tool_deferred' })
    turn?.finish()
    await waitForIdle(provider, ref)

    expect(
      events.some((e) => e.kind === 'request.closed' && e.nativeRequestId === 'toolu-def-1' && e.status === 'expired'),
    ).toBe(true)
  })

  it('M12: settles in-flight send when detached mid-turn and settles create(initialPrompt) exactly once', async () => {
    const fake = makeFakeTransport()
    fake.autoComplete = false
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const ref = await createManaged(provider)
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('in-flight-send'), content: 'long task' })
    const detachReceipt = await provider.execute(ref, { kind: 'detach', requestId: asRequestId('detach-mid') })
    expect(detachReceipt.status).toBe('accepted')

    expect(events.some((e) => e.kind === 'command.settled' && e.requestId === 'in-flight-send' && e.outcome === 'failed')).toBe(true)
    expect(events.some((e) => e.kind === 'command.settled' && e.requestId === 'detach-mid' && e.outcome === 'completed')).toBe(true)

    // create() with initialPrompt must emit command.settled exactly once for that requestId.
    fake.autoComplete = true
    const createReqId = asRequestId('create-with-prompt')
    const createReceipt = await provider.create({
      requestId: createReqId,
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hello',
    })
    expect(createReceipt.status).toBe('accepted')
    if (createReceipt.data?.sessionRef) await waitForIdle(provider, createReceipt.data.sessionRef)
    const settledForCreate = events.filter((e) => e.kind === 'command.settled' && e.requestId === createReqId)
    expect(settledForCreate).toHaveLength(1)
  })

  it('M13: returns IN_DOUBT when create(initialPrompt) fails before SDK init, and persists pending session before accepting create()', async () => {
    const fake = makeFakeTransport()
    fake.throwOnStart = new Error('spawn failed before init')
    const provider = new ClaudeRuntimeProvider(fake.transport)

    const inDoubt = await provider.create({
      requestId: asRequestId('create-init-fail'),
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hello',
    })
    expect(inDoubt.status).toBe('in-doubt')
    expect(inDoubt.error?.code).toBe('IN_DOUBT')

    const failingPersistTransport: ClaudeRuntimeTransport = {
      ...fake.transport,
      persistPendingSession: async () => {
        throw new Error('disk full')
      },
    }
    const provider2 = new ClaudeRuntimeProvider(failingPersistTransport)
    const rejected = await provider2.create({
      requestId: asRequestId('create-persist-fail'),
      workspace: { rootPath: '/tmp/ws' },
    })
    expect(rejected.status).toBe('rejected')
    expect(rejected.error?.code).toBe('UNAVAILABLE')
  })

  it('M12: reentrant detach from synchronous turn.completed subscriber still settles create/send exactly once', async () => {
    const fake = makeFakeTransport()
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const events: RuntimeEventV1[] = []
    let detachTriggered = false
    provider.subscribe((e) => {
      events.push(e)
      if (e.kind === 'turn.completed' && !detachTriggered) {
        detachTriggered = true
        void provider.execute(e.sessionRef, { kind: 'detach', requestId: asRequestId('reentrant-detach') })
      }
    })

    const reqId = asRequestId('create-reentrant')
    const receipt = await provider.create({
      requestId: reqId,
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hi',
    })
    expect(receipt.status).toBe('accepted')
    await new Promise((r) => setTimeout(r, 15))
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === reqId)).toHaveLength(1)
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === 'reentrant-detach')).toHaveLength(1)
  })

  it('M13: preserves reserved provenance across rediscovery (uses sessionId on first SDK turn, resume thereafter)', async () => {
    const fake = makeFakeTransport()
    const provider1 = new ClaudeRuntimeProvider(fake.transport)
    const receipt = await provider1.create({ requestId: asRequestId('create-pending'), workspace: { rootPath: '/tmp/ws' } })
    expect(receipt.status).toBe('accepted')
    expect(receipt.data?.nativeState).toBe('reserved')
    const ref = receipt.data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')
    expect((await provider1.snapshot(ref)).nativeState).toBe('reserved')
    fake.persisted.push({ nativeId: ref.nativeId, cwd: '/tmp/ws', pending: true })
    provider1.dispose()

    const provider2 = new ClaudeRuntimeProvider(fake.transport)
    const page = await provider2.discover({ workspaceRoot: '/tmp/ws' })
    expect(page.items[0]?.nativeState).toBe('reserved')
    await provider2.execute(ref, { kind: 'resume', requestId: asRequestId('adopt-pending'), adopt: true })
    await provider2.execute(ref, { kind: 'send', requestId: asRequestId('first-turn'), content: 'hello' })
    await waitForIdle(provider2, ref)
    expect(fake.turns[0]?.params.sessionId).toBe(ref.nativeId)
    expect(fake.turns[0]?.params.resumeNativeId).toBeUndefined()
    expect((await provider2.snapshot(ref)).nativeState).toBe('created')

    await provider2.execute(ref, { kind: 'send', requestId: asRequestId('second-turn'), content: 'again' })
    await waitForIdle(provider2, ref)
    expect(fake.turns[1]?.params.sessionId).toBeUndefined()
    expect(fake.turns[1]?.params.resumeNativeId).toBe(ref.nativeId)
  })

  it('M13: separates bounded init confirmation from terminal settlement for held streams', async () => {
    const fake = makeFakeTransport()
    fake.autoComplete = false
    const provider = new ClaudeRuntimeProvider(fake.transport, { initTimeoutMs: 40 })
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    // Case 1: stream emits init then stays open -> create() returns accepted promptly while turn stays running.
    const createPromise = provider.create({
      requestId: asRequestId('held-after-init'),
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'stream',
    })
    await new Promise((r) => setTimeout(r, 5))
    const t1 = fake.turns[0]
    if (!t1 || !t1.params.sessionId) throw new Error('expected turn 1 with sessionId')
    t1.push({ kind: 'init', nativeSessionId: t1.params.sessionId })
    const receipt1 = await createPromise
    expect(receipt1.status).toBe('accepted')
    const createdRef = receipt1.data?.sessionRef
    if (!createdRef) throw new Error('expected sessionRef on accepted create')
    expect((await provider.snapshot(createdRef)).activity).toBe('running')
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === 'held-after-init')).toHaveLength(0)

    t1.push({ kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' })
    t1.finish()
    await waitForIdle(provider, createdRef)
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === 'held-after-init')).toHaveLength(1)

    // Case 2: stream never emits init -> create() returns IN_DOUBT after initTimeoutMs without hanging.
    const receipt2 = await provider.create({
      requestId: asRequestId('held-no-init'),
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hang',
    })
    expect(receipt2.status).toBe('in-doubt')
    expect(receipt2.error?.code).toBe('IN_DOUBT')
    provider.dispose()
  })

  it('baseline: reports nativeState created on create(initialPrompt), advertises createEmpty + toolAttachment, and restores ownership incl. reserved', async () => {
    const fake = makeFakeTransport()
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const desc = provider.describe()
    expect(desc.supportedCapabilities).toContain('session.createEmpty')
    expect(desc.supportedCapabilities).toContain('session.toolAttachment')

    const created = await provider.create({
      requestId: asRequestId('create-prompt-state'),
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hello',
    })
    expect(created.status).toBe('accepted')
    expect(created.data?.nativeState).toBe('created')

    const reservedId = asNativeSessionId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const adoptedId = asNativeSessionId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
    const promotedId = asNativeSessionId('cccccccc-cccc-4ccc-8ccc-cccccccccccc')
    fake.persisted.push({ nativeId: reservedId, cwd: '/tmp/ws-res', pending: true })
    fake.persisted.push({ nativeId: adoptedId, cwd: '/tmp/ws-ado', pending: false })
    fake.persisted.push({ nativeId: promotedId, cwd: '/tmp/ws-pro', pending: false })

    const restarted = new ClaudeRuntimeProvider(fake.transport)
    await restarted.restoreOwnership([
      { nativeId: reservedId, ownership: 'managed', nativeState: 'reserved' },
      { nativeId: adoptedId, ownership: 'adopted', nativeState: 'created' },
      { nativeId: promotedId, ownership: 'managed', nativeState: 'reserved' },
    ])

    const discovered = await restarted.discover()
    const resObs = discovered.items.find((i) => i.ref.nativeId === reservedId)
    const adoObs = discovered.items.find((i) => i.ref.nativeId === adoptedId)
    const proObs = discovered.items.find((i) => i.ref.nativeId === promotedId)
    expect(resObs?.ownership).toBe('managed')
    expect(resObs?.nativeState).toBe('reserved')
    expect(adoObs?.ownership).toBe('adopted')
    expect(adoObs?.nativeState).toBe('created')
    // M13: stale reserved ownership reconciles to created when disk has positive native transcript evidence.
    expect(proObs?.ownership).toBe('managed')
    expect(proObs?.nativeState).toBe('created')
    if (!resObs || !proObs) throw new Error('expected restored sessions')

    await restarted.execute(proObs.ref, { kind: 'send', requestId: asRequestId('pro-send-1'), content: 'resume me' })
    await waitForIdle(restarted, proObs.ref)
    expect(fake.turns.at(-1)?.params.sessionId).toBeUndefined()
    expect(fake.turns.at(-1)?.params.resumeNativeId).toBe(promotedId)

    await restarted.execute(resObs.ref, { kind: 'send', requestId: asRequestId('res-send-1'), content: 'first' })
    await waitForIdle(restarted, resObs.ref)
    const lastTwo = fake.turns.slice(-1)[0]
    expect(lastTwo?.params.sessionId).toBe(reservedId)
    expect(lastTwo?.params.resumeNativeId).toBeUndefined()

    await restarted.execute(resObs.ref, { kind: 'send', requestId: asRequestId('res-send-2'), content: 'second' })
    await waitForIdle(restarted, resObs.ref)
    expect(fake.turns.at(-1)?.params.sessionId).toBeUndefined()
    expect(fake.turns.at(-1)?.params.resumeNativeId).toBe(reservedId)

    restarted.dispose()
    await expect(
      restarted.restoreOwnership([{ nativeId: reservedId, ownership: 'managed', nativeState: 'reserved' }]),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })

  it('M12: synchronous detach on running session.observed prevents transport startTurn', async () => {
    const fake = makeFakeTransport()
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const events: RuntimeEventV1[] = []
    let detached = false
    provider.subscribe((e) => {
      events.push(e)
      if (e.kind === 'session.observed' && e.observation.activity === 'running' && !detached) {
        detached = true
        void provider.execute(e.observation.ref, { kind: 'detach', requestId: asRequestId('sync-obs-detach') })
      }
    })

    const ref = await createManaged(provider, 'obs-detach-create')
    const sendReceipt = await provider.execute(ref, {
      kind: 'send',
      requestId: asRequestId('obs-detach-send'),
      content: 'never start',
    })
    expect(sendReceipt.status).toBe('accepted')
    await new Promise((r) => setTimeout(r, 15))

    expect(fake.turns).toHaveLength(0)
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === 'obs-detach-send')).toMatchObject([
      { outcome: 'failed' },
    ])
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === 'sync-obs-detach')).toMatchObject([
      { outcome: 'completed' },
    ])
  })

  it('M13: create(initialPrompt) with result-only stream (no init) settles in-doubt and never completed', async () => {
    const fake = makeFakeTransport()
    fake.autoComplete = false
    const provider = new ClaudeRuntimeProvider(fake.transport, { initTimeoutMs: 50 })
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const reqId = asRequestId('create-result-only')
    const createPromise = provider.create({
      requestId: reqId,
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hi',
    })
    await new Promise((r) => setTimeout(r, 5))
    const turn = fake.turns[0]
    if (!turn) throw new Error('expected turn')
    turn.push({ kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' })
    turn.finish()

    const receipt = await createPromise
    expect(receipt.status).toBe('in-doubt')
    expect(receipt.error?.code).toBe('IN_DOUBT')
    await new Promise((r) => setTimeout(r, 15))
    const settled = events.filter((e) => e.kind === 'command.settled' && e.requestId === reqId)
    expect(settled).toHaveLength(1)
    expect(settled[0]?.kind === 'command.settled' ? settled[0].outcome : undefined).toBe('in-doubt')
  })

  it('M13: create(initialPrompt) throwing AbortError before init settles in-doubt while post-init AbortError preserves interrupt', async () => {
    const fake = makeFakeTransport()
    fake.autoComplete = false
    const provider = new ClaudeRuntimeProvider(fake.transport, { initTimeoutMs: 50 })
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const abortErr = new Error('aborted before init')
    abortErr.name = 'AbortError'
    const reqBeforeInit = asRequestId('create-abort-before-init')
    const p1 = provider.create({
      requestId: reqBeforeInit,
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hi',
    })
    await new Promise((r) => setTimeout(r, 5))
    fake.turns[0]?.fail(abortErr)

    const receipt1 = await p1
    expect(receipt1.status).toBe('in-doubt')
    expect(receipt1.error?.code).toBe('IN_DOUBT')
    await new Promise((r) => setTimeout(r, 15))
    const settled1 = events.filter((e) => e.kind === 'command.settled' && e.requestId === reqBeforeInit)
    expect(settled1).toHaveLength(1)
    expect(settled1[0]?.kind === 'command.settled' ? settled1[0].outcome : undefined).toBe('in-doubt')

    // Post-init AbortError still settles as interrupted + completed.
    const reqAfterInit = asRequestId('create-abort-after-init')
    const p2 = provider.create({
      requestId: reqAfterInit,
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hi',
    })
    await new Promise((r) => setTimeout(r, 5))
    const turn2 = fake.turns[1]
    if (!turn2?.params.sessionId) throw new Error('expected turn 2 with sessionId')
    turn2.push({ kind: 'init', nativeSessionId: turn2.params.sessionId })
    const receipt2 = await p2
    expect(receipt2.status).toBe('accepted')
    const abortAfter = new Error('aborted after init')
    abortAfter.name = 'AbortError'
    turn2.fail(abortAfter)
    await new Promise((r) => setTimeout(r, 15))
    const settled2 = events.filter((e) => e.kind === 'command.settled' && e.requestId === reqAfterInit)
    expect(settled2).toHaveLength(1)
    expect(settled2[0]?.kind === 'command.settled' ? settled2[0].outcome : undefined).toBe('completed')
    const lastTurn2 = events
      .filter((e) => e.kind === 'turn.completed' && e.sessionRef.id === receipt2.data?.sessionRef.id)
      .at(-1)
    expect(lastTurn2?.kind === 'turn.completed' ? lastTurn2.outcome : undefined).toBe('interrupted')
  })

  it('M13: rejects empty create when injected transport omits persistPendingSession', async () => {
    const fake = makeFakeTransport()
    const noPersistTransport: ClaudeRuntimeTransport = {
      startTurn: (p) => fake.transport.startTurn(p),
      listHistory: (id, cwd) => fake.transport.listHistory(id, cwd),
    }
    const provider = new ClaudeRuntimeProvider(noPersistTransport)
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const receipt = await provider.create({
      requestId: asRequestId('empty-no-persist'),
      workspace: { rootPath: '/tmp/ws' },
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.error?.code).toBe('UNAVAILABLE')
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === 'empty-no-persist')).toHaveLength(0)
  })

  it('baseline: forwards per-dispatch mcp-stdio toolAttachment without leaking secrets into observations, receipts, or events', async () => {
    const fake = makeFakeTransport()
    const provider = new ClaudeRuntimeProvider(fake.transport)
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))

    const secretToken = 'secret-binding-token-xyz'
    const attachment = createResolvedToolAttachment(
      {
        bindingId: 'bind-1' as BindingId,
        participantId: 'part-1' as ParticipantId,
        toolsetRef: 'conductable.core' as ToolsetRef,
        capabilityProfileRef: 'default' as CapabilityProfileRef,
        epoch: 1,
      },
      {
        kind: 'mcp-stdio',
        serverName: 'conductable',
        command: 'node',
        args: ['bridge.mjs'],
        env: { CONDUCTABLE_BINDING_TOKEN: secretToken, CONDUCTABLE_BROKER_URL: 'http://127.0.0.1:4321' },
      },
    )

    const created = await provider.create(
      { requestId: asRequestId('att-create'), workspace: { rootPath: '/tmp/ws' }, initialPrompt: 'hi' },
      { toolAttachment: attachment },
    )
    expect(created.status).toBe('accepted')
    const ref = created.data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')
    await waitForIdle(provider, ref)
    expect(fake.turns[0]?.params.toolAttachment).toBe(attachment)

    const sendReceipt = await provider.execute(
      ref,
      { kind: 'send', requestId: asRequestId('att-send'), content: 'follow-up' },
      { toolAttachment: attachment },
    )
    await waitForIdle(provider, ref)
    expect(fake.turns[1]?.params.toolAttachment).toBe(attachment)

    const obs = await provider.snapshot(ref)
    const serialized = JSON.stringify({ created, sendReceipt, obs, events })
    expect(serialized).not.toContain(secretToken)
  })

  it('baseline: converts raw transport errors into boundary-safe ConductableErrorV1 without leaking raw text', async () => {
    const fake = makeFakeTransport()
    const rawSecret = 'raw-native-crash-secret-path'
    const failingTransport: ClaudeRuntimeTransport = {
      ...fake.transport,
      discoverPersisted: async () => {
        throw new Error(rawSecret)
      },
      listHistory: async () => {
        throw new Error(rawSecret)
      },
    }
    const provider = new ClaudeRuntimeProvider(failingTransport)
    const ref = await createManaged(provider, 'err-create')

    await expect(provider.discover()).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'internal error' })
    await expect(provider.history(ref)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'internal error' })
    await expect(provider.history(ref)).rejects.not.toMatchObject({ message: expect.stringContaining(rawSecret) })
  })

  it('hygiene: warning logs omit external error names and tolerate throwing getters', async () => {
    const fake = makeFakeTransport()
    const sentinel = 'PRIVATE-PROMPT-MARKER-91'
    let call = 0
    const failingTransport: ClaudeRuntimeTransport = {
      ...fake.transport,
      persistPendingSession: async () => {
        call += 1
        if (call === 1) {
          const err = new Error('disk full')
          err.name = `CustomError:${sentinel}`
          throw err
        }
        const getterErr = new Error('disk full')
        Object.defineProperty(getterErr, 'name', {
          get() {
            throw new Error('throwing name getter')
          },
        })
        throw getterErr
      },
    }
    const logged: Array<{ message: string; detail: Readonly<Record<string, unknown>> | undefined }> = []
    const logger = {
      info: () => undefined,
      warn: (message: string, detail?: Readonly<Record<string, unknown>>) => {
        logged.push({ message, detail })
      },
      error: () => undefined,
    }
    const provider = new ClaudeRuntimeProvider(failingTransport, undefined, logger)

    const r1 = await provider.create({ requestId: asRequestId('warn-sentinel'), workspace: { rootPath: '/tmp/ws' } })
    const r2 = await provider.create({ requestId: asRequestId('warn-getter'), workspace: { rootPath: '/tmp/ws' } })

    expect(r1.status).toBe('rejected')
    expect(r1.error?.code).toBe('UNAVAILABLE')
    expect(r2.status).toBe('rejected')
    expect(r2.error?.code).toBe('UNAVAILABLE')
    expect(logged).toHaveLength(2)
    expect(JSON.stringify(logged)).not.toContain(sentinel)
    expect(logged[0]?.detail).toEqual({ nativeId: expect.any(String) })
  })

  it('hygiene: throwing logger.warn preserves fallback outcomes across create, reconcile, and clearPendingSession', async () => {
    const fake = makeFakeTransport()
    const failingTransport: ClaudeRuntimeTransport = {
      ...fake.transport,
      persistPendingSession: async () => {
        throw new Error('persist boom')
      },
      clearPendingSession: async () => {
        throw new Error('clear boom')
      },
      listHistory: async () => {
        throw new Error('history boom')
      },
    }
    const throwingLogger = {
      info: () => undefined,
      warn: () => {
        throw new Error('logger boom')
      },
      error: () => undefined,
    }
    const provider = new ClaudeRuntimeProvider(failingTransport, undefined, throwingLogger)

    // 1. Empty create still returns rejected UNAVAILABLE despite throwing logger.warn.
    const emptyReceipt = await provider.create({
      requestId: asRequestId('throw-log-empty'),
      workspace: { rootPath: '/tmp/ws' },
    })
    expect(emptyReceipt.status).toBe('rejected')
    expect(emptyReceipt.error?.code).toBe('UNAVAILABLE')

    // 2. Initial-prompt create triggers clearPendingSession failure without unhandled rejection.
    const initReceipt = await provider.create({
      requestId: asRequestId('throw-log-init'),
      workspace: { rootPath: '/tmp/ws' },
      initialPrompt: 'hi',
    })
    expect(initReceipt.status).toBe('accepted')
    const ref = initReceipt.data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')
    await waitForIdle(provider, ref)

    // 3. Restart reconcile still returns readable:false -> in-doubt despite throwing logger.warn.
    const report = await provider.reconcileAfterRestart({
      priorPendingRequests: [
        {
          nativeRequestId: 'req-throw-log',
          sessionRef: ref,
          kind: 'approval',
          status: 'pending',
          actionDigest: 'digest-1',
          summary: 'Write file',
          generation: 1,
          createdAt: '2027-01-01T00:00:00.000Z' as never,
          detail: { toolUseId: 'tu-1' },
        },
      ],
    })
    expect(report.transcripts[0]?.transcriptReadable).toBe(false)
    expect(report.pendingRequests[0]?.resolution).toBe('in-doubt')
  })

  it('race: subscriber-triggered interrupt on first running observation waits for SDK init, then interrupts once', async () => {
    let releaseInit!: () => void
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve
    })
    let interruptCalls = 0
    let resolveInterrupted!: () => void
    const interruptedGate = new Promise<void>((resolve) => {
      resolveInterrupted = resolve
    })

    const fake = makeFakeTransport()
    const delayedTransport: ClaudeRuntimeTransport = {
      ...fake.transport,
      startTurn: (params) => {
        const nativeSessionId = params.sessionId ?? params.resumeNativeId ?? 'unknown'
        const events = (async function* () {
          await initGate
          yield { kind: 'init' as const, nativeSessionId }
          await interruptedGate
          yield {
            kind: 'result' as const,
            isError: true,
            stopReason: null,
            terminalReason: 'aborted_tools',
          }
        })()
        return {
          events,
          interrupt: async () => {
            interruptCalls += 1
            resolveInterrupted()
          },
          close: () => {
            resolveInterrupted()
          },
        }
      },
    }

    const provider = new ClaudeRuntimeProvider(delayedTransport)
    const ref = await createManaged(provider, 'race-int-create')

    let interruptPromise: Promise<Awaited<ReturnType<typeof provider.execute>>> | null = null
    let completedOutcome: string | null = null
    let resolveCompleted!: () => void
    const completedReady = new Promise<void>((resolve) => {
      resolveCompleted = resolve
    })
    const dispose = provider.subscribe((ev) => {
      if (
        ev.kind === 'session.observed' &&
        ev.observation.activity === 'running' &&
        ev.observation.execution &&
        !interruptPromise
      ) {
        // Trigger interrupt synchronously inside the very first `running` observation callback.
        interruptPromise = provider.execute(ref, {
          kind: 'interrupt',
          requestId: asRequestId('race-int-cmd'),
          execution: ev.observation.execution,
        })
      }
      if (ev.kind === 'turn.completed') {
        completedOutcome = ev.outcome
        resolveCompleted()
      }
    })

    try {
      const sendReceipt = await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('race-int-send'),
        content: 'long running task',
      })
      expect(sendReceipt.status).toBe('accepted')
      expect(interruptPromise).not.toBeNull()

      // Before SDK init arrives, transport.interrupt() must not have been called.
      await Promise.resolve()
      await Promise.resolve()
      expect(interruptCalls).toBe(0)

      // Release SDK init -> held subscriber-triggered interrupt forwards exactly once.
      releaseInit()
      const intReceipt = await interruptPromise!
      expect(intReceipt.status).toBe('accepted')
      expect(interruptCalls).toBe(1)
      await completedReady
      expect(completedOutcome).toBe('interrupted')
    } finally {
      dispose()
      provider.dispose()
    }
  })

  it('race: held stream without SDK init times out interrupt with UNAVAILABLE and never forwards stale interrupt later', async () => {
    let releaseInit!: () => void
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve
    })
    let releaseDone!: () => void
    const doneGate = new Promise<void>((resolve) => {
      releaseDone = resolve
    })
    let interruptCalls = 0
    const fake = makeFakeTransport()
    const heldTransport: ClaudeRuntimeTransport = {
      ...fake.transport,
      startTurn: (params) => {
        const nativeSessionId = params.sessionId ?? params.resumeNativeId ?? 'unknown'
        const events = (async function* () {
          await initGate
          yield { kind: 'init' as const, nativeSessionId }
          await doneGate
          yield { kind: 'result' as const, isError: false, stopReason: 'end_turn' }
        })()
        return {
          events,
          interrupt: async () => {
            interruptCalls += 1
          },
          close: () => {
            releaseInit()
            releaseDone()
          },
        }
      },
    }

    const provider = new ClaudeRuntimeProvider(heldTransport, { initTimeoutMs: 25 })
    const ref = await createManaged(provider, 'race-timeout-create')
    let resolveRunning!: () => void
    const runningReady = new Promise<void>((resolve) => {
      resolveRunning = resolve
    })
    const dispose = provider.subscribe((ev) => {
      if (ev.kind === 'session.observed' && ev.observation.activity === 'running' && ev.observation.execution) {
        resolveRunning()
      }
    })

    try {
      await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('race-timeout-send'),
        content: 'stalled before init',
      })
      await runningReady

      const intReceipt = await provider.execute(ref, {
        kind: 'interrupt',
        requestId: asRequestId('race-timeout-int'),
      })
      expect(intReceipt.status).toBe('rejected')
      expect(intReceipt.error?.code).toBe('UNAVAILABLE')
      expect(interruptCalls).toBe(0)

      // Release late init AFTER timeout: must NOT trigger a stale transport.interrupt() call.
      releaseInit()
      releaseDone()
      await waitForIdle(provider, ref)
      expect(interruptCalls).toBe(0)
    } finally {
      dispose()
      provider.dispose()
    }
  })

  it('race: pre-init detach or stream failure rejects held interrupt with UNAVAILABLE and zero transport calls', async () => {
    let releaseFail!: () => void
    const failGate = new Promise<void>((resolve) => {
      releaseFail = resolve
    })
    let interruptCalls = 0
    const fake = makeFakeTransport()
    const failingBeforeInitTransport: ClaudeRuntimeTransport = {
      ...fake.transport,
      startTurn: () => {
        const events = {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              await failGate
              throw new Error('subprocess exited before init')
            },
          }),
        }
        return {
          events,
          interrupt: async () => {
            interruptCalls += 1
          },
          close: () => undefined,
        }
      },
    }

    const provider = new ClaudeRuntimeProvider(failingBeforeInitTransport)
    const ref = await createManaged(provider, 'race-fail-create')
    let resolveRunning!: () => void
    const runningReady = new Promise<void>((resolve) => {
      resolveRunning = resolve
    })
    const dispose = provider.subscribe((ev) => {
      if (ev.kind === 'session.observed' && ev.observation.activity === 'running' && ev.observation.execution) {
        resolveRunning()
      }
    })

    try {
      await provider.execute(ref, {
        kind: 'send',
        requestId: asRequestId('race-fail-send'),
        content: 'will fail before init',
      })
      await runningReady

      const interruptPromise = provider.execute(ref, {
        kind: 'interrupt',
        requestId: asRequestId('race-fail-int'),
      })
      await Promise.resolve()
      expect(interruptCalls).toBe(0)

      releaseFail()
      const intReceipt = await interruptPromise
      expect(intReceipt.status).toBe('rejected')
      expect(intReceipt.error?.code).toBe('UNAVAILABLE')
      expect(interruptCalls).toBe(0)

      // Also verify pre-init detach releases held interrupt cleanly with UNAVAILABLE.
      const ref2 = await createManaged(provider, 'race-detach-create')
      let resolveRunning2!: () => void
      const runningReady2 = new Promise<void>((resolve) => {
        resolveRunning2 = resolve
      })
      const dispose2 = provider.subscribe((ev) => {
        if (
          ev.kind === 'session.observed' &&
          ev.sessionRef?.nativeId === ref2.nativeId &&
          ev.observation.activity === 'running'
        ) {
          resolveRunning2()
        }
      })
      try {
        await provider.execute(ref2, {
          kind: 'send',
          requestId: asRequestId('race-detach-send'),
          content: 'will detach before init',
        })
        await runningReady2
        const heldInt = provider.execute(ref2, {
          kind: 'interrupt',
          requestId: asRequestId('race-detach-int'),
        })
        await provider.execute(ref2, { kind: 'detach', requestId: asRequestId('race-detach-cmd') })
        const detachIntReceipt = await heldInt
        expect(detachIntReceipt.status).toBe('rejected')
        expect(detachIntReceipt.error?.code).toBe('UNAVAILABLE')
        expect(interruptCalls).toBe(0)
      } finally {
        dispose2()
      }
    } finally {
      dispose()
      provider.dispose()
    }
  })
})
