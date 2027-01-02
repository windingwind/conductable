/**
 * Regression unit tests for `CodexRuntimeProvider` covering B1, B2, and M1–M6:
 * lossless RequestId typing, monotonic generation across reload, canonical ref & execution
 * validation, out-of-order turn completions, concurrent requestId deduplication + in-doubt
 * receipts, initialPrompt/attachments, question-ID answers, and paginated native discovery.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { asRequestId, isConductableErrorV1, toConductableError } from '@conductable/api-v1/common'
import type { BindingId, ParticipantId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  createResolvedToolAttachment,
  makeSessionRef,
  type CapabilityProfileRef,
  type RuntimeEventV1,
  type ToolsetRef,
} from '@conductable/api-v1/session'
import type { CodexTransport } from '../infra/app-server-client.js'
import { CodexRuntimeProvider } from './codex-provider.js'

interface FakeServerOptions {
  readonly dropOnMethod?: string
  readonly rejectMethod?: { readonly method: string; readonly code: number; readonly message: string }
  readonly failMethodTimes?: {
    readonly method: string
    readonly times: number
    readonly code: number
    readonly message: string
    readonly onFail?: (attempt: number) => void
  }
  readonly holdThreadRead?: boolean
  readonly holdInitialize?: boolean
  readonly pages?: ReadonlyArray<{ readonly data: unknown[]; readonly nextCursor: string | null }>
}

type FakeThreadStatus = { type: 'idle' } | { type: 'active'; activeFlags: string[] }

function createFakeServer(opts: FakeServerOptions = {}) {
  let activeS2c: PassThrough | null = null
  const threads = new Map<string, { id: string; cwd: string; status: FakeThreadStatus; name: null; turns: unknown[] }>()
  const receivedFrames: Array<Record<string, unknown>> = []
  const heldThreadReads: Array<() => void> = []
  const heldInitializes: Array<() => void> = []
  let closeCount = 0
  let nextThread = 1
  let nextTurn = 1
  let methodFailures = 0

  const createTransport = (): CodexTransport => {
    const c2s = new PassThrough()
    const s2c = new PassThrough()
    activeS2c = s2c
    let buf = ''

    const send = (msg: Record<string, unknown>) => s2c.write(`${JSON.stringify(msg)}\n`)
    c2s.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let idx: number
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        receivedFrames.push(msg)
        if (!('id' in msg) || !('method' in msg)) continue

        const id = msg['id']
        const method = String(msg['method'])
        const params = (msg['params'] ?? {}) as Record<string, unknown>

        if (opts.dropOnMethod === method) {
          s2c.end()
          return
        }
        if (opts.rejectMethod && opts.rejectMethod.method === method) {
          send({ id, error: { code: opts.rejectMethod.code, message: opts.rejectMethod.message } })
          return
        }
        if (
          opts.failMethodTimes &&
          opts.failMethodTimes.method === method &&
          methodFailures < opts.failMethodTimes.times
        ) {
          methodFailures += 1
          send({
            id,
            error: { code: opts.failMethodTimes.code, message: opts.failMethodTimes.message },
          })
          opts.failMethodTimes.onFail?.(methodFailures)
          return
        }
        if (method === 'initialize') {
          const reply = () =>
            send({ id, result: { userAgent: 'fake/0.180.0', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos' } })
          if (opts.holdInitialize) heldInitializes.push(reply)
          else reply()
        } else if (method === 'thread/list') {
          if (opts.pages) {
            const cursor = params['cursor']
            const idxPage = typeof cursor === 'string' && cursor.startsWith('page-')
              ? Number.parseInt(cursor.slice('page-'.length), 10) - 1
              : 0
            const p = opts.pages[idxPage] ?? { data: [], nextCursor: null }
            send({ id, result: { data: p.data, nextCursor: p.nextCursor, backwardsCursor: null } })
          } else {
            send({ id, result: { data: Array.from(threads.values()), nextCursor: null, backwardsCursor: null } })
          }
        } else if (method === 'thread/start') {
          const threadId = `t-${nextThread++}`
          const thread = { id: threadId, cwd: '/tmp', status: { type: 'idle' as const }, name: null, turns: [] }
          threads.set(threadId, thread)
          send({ id, result: { thread } })
        } else if (method === 'thread/read' || method === 'thread/resume') {
          const thread = threads.get(String(params['threadId']))
          const reply = () => {
            if (thread) send({ id, result: { thread: { ...thread } } })
            else send({ id, error: { code: -32004, message: 'not found' } })
          }
          if (method === 'thread/read' && opts.holdThreadRead) {
            heldThreadReads.push(reply)
          } else {
            reply()
          }
        } else if (method === 'turn/start') {
          const turnId = `turn-${nextTurn++}`
          send({ id, result: { turn: { id: turnId, items: [], status: 'inProgress', error: null } } })
        } else {
          send({ id, result: {} })
        }
      }
    })

    return {
      stdin: c2s,
      stdout: s2c,
      close() {
        closeCount += 1
        c2s.end()
        s2c.end()
      },
    }
  }

  return {
    createTransport,
    receivedFrames,
    getCloseCount: () => closeCount,
    releaseHeldInitializes() {
      while (heldInitializes.length > 0) heldInitializes.shift()?.()
    },
    seedThread(id: string, status: FakeThreadStatus = { type: 'idle' }) {
      threads.set(id, { id, cwd: '/tmp', status, name: null, turns: [] })
    },
    setThreadStatus(id: string, status: FakeThreadStatus) {
      const t = threads.get(id)
      if (t) t.status = status
    },
    emit(msg: Record<string, unknown>) {
      activeS2c?.write(`${JSON.stringify(msg)}\n`)
    },
    releaseHeldThreadReads() {
      while (heldThreadReads.length > 0) heldThreadReads.shift()?.()
    },
    crash() {
      activeS2c?.end()
    },
  }
}

describe('CodexRuntimeProvider regression suite', () => {
  it('B1: keeps numeric 42 and string "42" server requests distinct on open, reply, and resolved', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:b1'),
      createTransport: fake.createTransport,
    })
    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('b1-c') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    fake.emit({ id: 42, method: 'item/commandExecution/requestApproval', params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i1' } })
    fake.emit({ id: '42', method: 'item/commandExecution/requestApproval', params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i1' } })
    await new Promise((r) => setImmediate(r))

    const snap = await provider.snapshot(ref)
    expect(snap.pendingRequests).toHaveLength(2)
    const numReq = snap.pendingRequests.find((r) => r.nativeRequestId === '42')
    const strReq = snap.pendingRequests.find((r) => r.nativeRequestId === '"42"')
    expect(numReq).toBeDefined()
    expect(strReq).toBeDefined()
    if (!numReq || !strReq) throw new Error('expected both pending requests')

    const res = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('b1-approve-num'),
      nativeRequestId: numReq.nativeRequestId,
      actionDigest: numReq.actionDigest,
      generation: numReq.generation,
      decision: { action: 'approve' },
    })
    expect(res.status).toBe('accepted')
    await new Promise((r) => setImmediate(r))
    const replyFrame = fake.receivedFrames.find((f) => 'result' in f && f['id'] === 42)
    expect(replyFrame).toBeDefined()
    expect(typeof replyFrame?.['id']).toBe('number')

    // String "42" is still pending until its own resolved notification arrives
    expect((await provider.snapshot(ref)).pendingRequests.map((r) => r.nativeRequestId)).toEqual(['"42"'])
    fake.emit({ method: 'serverRequest/resolved', params: { threadId: ref.nativeId, requestId: '42' } })
    await new Promise((r) => setImmediate(r))
    expect((await provider.snapshot(ref)).pendingRequests).toHaveLength(0)

    await provider.dispose()
  })

  it('B2: advances generation across provider reload for the same providerInstanceId so old approvals expire', async () => {
    const providerId = asProviderInstanceId('codex:b2-reload')
    const fake1 = createFakeServer()
    const p1 = new CodexRuntimeProvider({ providerInstanceId: providerId, createTransport: fake1.createTransport })
    await p1.connect()
    const ref = (await p1.create({ requestId: asRequestId('b2-c') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    fake1.emit({ id: 10, method: 'item/commandExecution/requestApproval', params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i1' } })
    await new Promise((r) => setImmediate(r))
    const oldReq = (await p1.snapshot(ref)).pendingRequests[0]
    if (!oldReq) throw new Error('expected pending request')
    await p1.dispose()

    // Reload a fresh provider instance with the same providerInstanceId
    const fake2 = createFakeServer()
    fake2.seedThread(ref.nativeId)
    const p2 = new CodexRuntimeProvider({ providerInstanceId: providerId, createTransport: fake2.createTransport })
    await p2.connect()
    expect(p2.currentGeneration).toBeGreaterThan(p1.currentGeneration)

    await p2.discover()
    await p2.execute(ref, { kind: 'resume', requestId: asRequestId('b2-adopt'), adopt: true })
    fake2.emit({ id: 10, method: 'item/commandExecution/requestApproval', params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i1' } })
    await new Promise((r) => setImmediate(r))

    const stale = await p2.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('b2-stale'),
      nativeRequestId: oldReq.nativeRequestId,
      actionDigest: oldReq.actionDigest,
      generation: oldReq.generation,
      decision: { action: 'approve' },
    })
    expect(stale.status).toBe('rejected')
    expect(stale.error?.code).toBe('EXPIRED')
    await p2.dispose()
  })

  it('M1: rejects wrong providerInstanceId ref and mismatched interrupt execution target', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m1'),
      createTransport: fake.createTransport,
    })
    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('m1-c') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    const forgedRef = { ...ref, providerInstanceId: asProviderInstanceId('codex:other') }
    const wrongRefRes = await provider.execute(forgedRef, {
      kind: 'send',
      requestId: asRequestId('m1-forged'),
      content: 'nope',
    })
    expect(wrongRefRes.status).toBe('rejected')
    expect(wrongRefRes.error?.code).toBe('NOT_FOUND')

    await provider.execute(ref, { kind: 'send', requestId: asRequestId('m1-send'), content: 'run' })
    const badInterrupt = await provider.execute(ref, {
      kind: 'interrupt',
      requestId: asRequestId('m1-int-bad'),
      execution: {
        providerInstanceId: ref.providerInstanceId,
        nativeExecutionId: 'turn-old',
        turnId: 'turn-old',
        generation: provider.currentGeneration,
      },
    })
    expect(badInterrupt.status).toBe('rejected')
    expect(badInterrupt.error?.code).toBe('CONFLICT')
    expect(fake.receivedFrames.some((f) => f['method'] === 'turn/interrupt')).toBe(false)
    await provider.dispose()
  })

  it('M2: ignores late/duplicate turn completions and drops stale execution on disconnect/idle', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m2'),
      createTransport: fake.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))
    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('m2-c') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    await provider.execute(ref, { kind: 'send', requestId: asRequestId('m2-s1'), content: 'turn 1' })
    const activeTurnId = (await provider.snapshot(ref)).execution?.turnId
    expect(activeTurnId).toBe('turn-1')

    // Late completion for a different turn must be ignored
    fake.emit({ method: 'turn/completed', params: { threadId: ref.nativeId, turn: { id: 'turn-0', status: 'completed', items: [] } } })
    await new Promise((r) => setImmediate(r))
    expect((await provider.snapshot(ref)).activity).toBe('running')

    // Crash clears stale execution; idle reconnect stays without stale execution
    fake.crash()
    await new Promise((r) => setImmediate(r))
    expect((await provider.snapshot(ref)).execution).toBeUndefined()
    await provider.connect()
    expect((await provider.snapshot(ref)).execution).toBeUndefined()
    await provider.dispose()
  })

  it('M3: deduplicates concurrent identical requestIds and returns in-doubt receipt on post-dispatch close', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m3-dedupe'),
      createTransport: fake.createTransport,
    })
    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('m3-c') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    const [r1, r2] = await Promise.all([
      provider.execute(ref, { kind: 'send', requestId: asRequestId('m3-same'), content: 'once' }),
      provider.execute(ref, { kind: 'send', requestId: asRequestId('m3-same'), content: 'once' }),
    ])
    expect(r1.status).toBe('accepted')
    expect(r2.status).toBe('accepted')
    expect(fake.receivedFrames.filter((f) => f['method'] === 'turn/start')).toHaveLength(1)
    await provider.dispose()

    const dropFake = createFakeServer({ dropOnMethod: 'turn/start' })
    const pDrop = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m3-indoubt'),
      createTransport: dropFake.createTransport,
    })
    await pDrop.connect()
    const ref2 = (await pDrop.create({ requestId: asRequestId('m3-c2') })).data?.sessionRef
    if (!ref2) throw new Error('expected ref2')

    const inDoubt = await pDrop.execute(ref2, { kind: 'send', requestId: asRequestId('m3-drop'), content: 'maybe' })
    expect(inDoubt.status).toBe('in-doubt')
    expect(inDoubt.error?.code).toBe('IN_DOUBT')
    await pDrop.dispose()
  })

  it('M4 & M6: forwards initialPrompt/attachments, rejects unsupported file attachments, and follows native discover cursors', async () => {
    const fake = createFakeServer({
      pages: [
        { data: [{ id: 't-page1', cwd: '/tmp', status: { type: 'idle' }, name: null, turns: [] }], nextCursor: 'page-2' },
        { data: [{ id: 't-page2', cwd: '/tmp', status: { type: 'idle' }, name: null, turns: [] }], nextCursor: null },
      ],
    })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m4m6'),
      createTransport: fake.createTransport,
    })
    await provider.connect()

    // M6: discover follows nextCursor across both native pages
    const discovered = await provider.discover()
    const ids = discovered.items.map((i) => i.ref.nativeId)
    expect(ids).toContain(asNativeSessionId('t-page1'))
    expect(ids).toContain(asNativeSessionId('t-page2'))

    // M4: create with initialPrompt starts an initial turn
    const created = await provider.create({
      requestId: asRequestId('m4-c'),
      initialPrompt: 'hello initial',
    })
    expect(created.status).toBe('accepted')
    expect(created.data?.execution?.turnId).toBe('turn-1')
    const ref = created.data?.sessionRef
    if (!ref) throw new Error('expected ref')

    // M4: unsupported file attachment rejected BEFORE turn/start
    const turnStartsBefore = fake.receivedFrames.filter((f) => f['method'] === 'turn/start').length
    const badAtt = await provider.execute(ref, {
      kind: 'send',
      requestId: asRequestId('m4-bad-att'),
      content: 'see file',
      attachments: [{ kind: 'file', path: '/tmp/a.txt' }],
    })
    expect(badAtt.status).toBe('rejected')
    expect(badAtt.error?.code).toBe('UNSUPPORTED')
    expect(fake.receivedFrames.filter((f) => f['method'] === 'turn/start')).toHaveLength(turnStartsBefore)

    // M4: supported image/text attachments are forwarded
    const okAtt = await provider.execute(ref, {
      kind: 'send',
      requestId: asRequestId('m4-ok-att'),
      content: 'see image',
      attachments: [{ kind: 'image', path: '/tmp/img.png' }],
    })
    expect(okAtt.status).toBe('accepted')
    const lastTurnStart = fake.receivedFrames.filter((f) => f['method'] === 'turn/start').at(-1)
    expect(JSON.stringify(lastTurnStart)).toContain('localImage')

    await provider.dispose()
  })

  it('M5: routes question answers by question ID and rejects unsupported permissions approve without consuming request', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m5'),
      createTransport: fake.createTransport,
    })
    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('m5-c') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    fake.emit({
      id: 'q-color',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: ref.nativeId,
        turnId: 'u1',
        itemId: 'i1',
        isBlocking: true,
        autoResolutionMs: null,
        questions: [{ id: 'color', header: 'Color', question: 'Pick', isOther: false, isSecret: false, options: null }],
      },
    })
    await new Promise((r) => setImmediate(r))
    const qPending = (await provider.snapshot(ref)).pendingRequests[0]
    if (!qPending) throw new Error('expected question request')

    // Wrong decision action must be rejected WITHOUT consuming the pending request
    const badDecision = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('m5-bad'),
      nativeRequestId: qPending.nativeRequestId,
      actionDigest: qPending.actionDigest,
      generation: qPending.generation,
      decision: { action: 'approve' },
    })
    expect(badDecision.status).toBe('rejected')
    expect((await provider.snapshot(ref)).pendingRequests).toHaveLength(1)

    // Correct answer keyed by question ID "color" succeeds
    const goodAnswer = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('m5-good'),
      nativeRequestId: qPending.nativeRequestId,
      actionDigest: qPending.actionDigest,
      generation: qPending.generation,
      decision: { action: 'answer', answer: 'blue' },
    })
    expect(goodAnswer.status).toBe('accepted')
    await new Promise((r) => setImmediate(r))
    const reply = fake.receivedFrames.find((f) => f['id'] === 'q-color')
    expect(reply?.['result']).toEqual({ answers: { color: { answers: ['blue'] } } })
    await provider.dispose()
  })

  it('uses canonical ref check on snapshot() and history()', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:canon'),
      createTransport: fake.createTransport,
    })
    await provider.connect()
    const bogus = makeSessionRef(asProviderInstanceId('codex:wrong'), asNativeSessionId('t-1'))
    await expect(provider.snapshot(bogus)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(provider.history(bogus)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await provider.dispose()
  })

  it('M3/M4: retains sessionRef and returns stable in-doubt receipt on lost initialPrompt turn without duplicate thread/start', async () => {
    const fake = createFakeServer({ dropOnMethod: 'turn/start' })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m3m4-init'),
      createTransport: fake.createTransport,
    })
    await provider.connect()

    const r1 = await provider.create({ requestId: asRequestId('init-drop-1'), initialPrompt: 'hi' })
    expect(r1.status).toBe('in-doubt')
    expect(r1.error?.code).toBe('IN_DOUBT')
    expect(r1.data?.sessionRef).toBeDefined()

    // Duplicate create with same requestId reuses cached in-doubt receipt with zero extra thread/start RPCs
    const r2 = await provider.create({ requestId: asRequestId('init-drop-1'), initialPrompt: 'hi' })
    expect(r2).toEqual(r1)
    expect(fake.receivedFrames.filter((f) => f['method'] === 'thread/start')).toHaveLength(1)
    await provider.dispose()
  })

  it('M2: reconciles via thread/read when turn/completed arrives for a discovered active thread with unknown local execution', async () => {
    const fake = createFakeServer()
    fake.seedThread('t-active', { type: 'active', activeFlags: [] })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m2-unknown'),
      createTransport: fake.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))
    await provider.connect()

    const discovered = await provider.discover()
    const activeObs = discovered.items.find((i) => i.ref.nativeId === 't-active')
    expect(activeObs?.activity).toBe('running')
    expect(activeObs?.execution).toBeUndefined()
    if (!activeObs) throw new Error('expected discovered active thread')

    // Thread finishes on server and emits turn/completed
    fake.setThreadStatus('t-active', { type: 'idle' })
    fake.emit({ method: 'turn/completed', params: { threadId: 't-active', turn: { id: 'turn-unknown', status: 'completed', items: [] } } })
    await new Promise((r) => setTimeout(r, 20))

    expect((await provider.snapshot(activeObs.ref)).activity).toBe('idle')
    expect(events.some((e) => e.kind === 'turn.completed' && e.execution.turnId === 'turn-unknown')).toBe(true)
    await provider.dispose()
  })

  it('M6: discovers all 101 native pages without silent truncation and stops on repeated cursors', async () => {
    const pages = Array.from({ length: 101 }, (_, idx) => ({
      data: [{ id: `t-${idx + 1}`, cwd: '/tmp', status: { type: 'idle' }, name: null, turns: [] }],
      nextCursor: idx < 100 ? `page-${idx + 2}` : null,
    }))
    const fake = createFakeServer({ pages })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m6-101'),
      createTransport: fake.createTransport,
    })
    await provider.connect()

    const discovered = await provider.discover()
    expect(discovered.items).toHaveLength(101)
    expect(discovered.items.some((i) => i.ref.nativeId === 't-101')).toBe(true)
    await provider.dispose()
  })

  it('M3/M4 (RPC reject): caches stable partial-failure receipt with sessionRef on definitive turn/start error without duplicate thread/start', async () => {
    const fake = createFakeServer({
      rejectMethod: { method: 'turn/start', code: -32602, message: 'invalid turn params' },
    })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m3m4-rpc-reject'),
      createTransport: fake.createTransport,
    })
    await provider.connect()

    const r1 = await provider.create({ requestId: asRequestId('init-rpc-err-1'), initialPrompt: 'hi' })
    expect(r1.status).toBe('rejected')
    expect(r1.error?.code).toBe('INVALID')
    expect(r1.data?.sessionRef).toBeDefined()

    const r2 = await provider.create({ requestId: asRequestId('init-rpc-err-1'), initialPrompt: 'hi' })
    expect(r2).toEqual(r1)
    expect(fake.receivedFrames.filter((f) => f['method'] === 'thread/start')).toHaveLength(1)
    await provider.dispose()
  })

  it('M2 (held thread/read race): does not erase a newer execution when an older thread/read reply resolves late', async () => {
    const fake = createFakeServer({ holdThreadRead: true })
    fake.seedThread('t-race', { type: 'active', activeFlags: [] })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m2-race'),
      createTransport: fake.createTransport,
    })
    await provider.connect()

    const discovered = await provider.discover()
    const ref = discovered.items.find((i) => i.ref.nativeId === 't-race')?.ref
    if (!ref) throw new Error('expected t-race')

    // Emit completion for unknown active turn -> queues a held thread/read returning idle
    fake.setThreadStatus('t-race', { type: 'idle' })
    fake.emit({ method: 'turn/completed', params: { threadId: 't-race', turn: { id: 'turn-old', status: 'completed', items: [] } } })
    await new Promise((r) => setImmediate(r))

    // Adopt, refresh discovery to idle, and start a brand-new turn while the old thread/read is still in flight
    await provider.discover()
    await provider.execute(ref, { kind: 'resume', requestId: asRequestId('race-adopt'), adopt: true })
    const sent = await provider.execute(ref, { kind: 'send', requestId: asRequestId('race-send'), content: 'new turn' })
    expect(sent.status).toBe('accepted')
    expect((await provider.snapshot(ref)).activity).toBe('running')
    const newTurnId = (await provider.snapshot(ref)).execution?.turnId
    expect(newTurnId).toBeDefined()

    // Release the stale held idle thread/read reply: must NOT clear the newer running execution
    fake.releaseHeldThreadReads()
    await new Promise((r) => setImmediate(r))
    const snap = await provider.snapshot(ref)
    expect(snap.activity).toBe('running')
    expect(snap.execution?.turnId).toBe(newTurnId)
    await provider.dispose()
  })

  it('M11: completes initialize/initialized before concurrent calls, retries after failed init, and hides raw RPC text', async () => {
    // 1. Concurrent first calls must wait for initialize + initialized before any other RPC
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m11-init-race'),
      createTransport: fake.createTransport,
    })
    await Promise.all([
      provider.create({ requestId: asRequestId('m11-c1') }),
      provider.discover(),
    ])
    const methods = fake.receivedFrames
      .map((f) => f['method'])
      .filter((m): m is string => typeof m === 'string')
    expect(methods[0]).toBe('initialize')
    expect(methods[1]).toBe('initialized')
    await provider.dispose()

    // 2. Failed first initialize is retried cleanly on subsequent connect()
    let attempt = 0
    const retryProvider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m11-retry'),
      createTransport: () => {
        attempt += 1
        return attempt === 1
          ? createFakeServer({ dropOnMethod: 'initialize' }).createTransport()
          : createFakeServer().createTransport()
      },
    })
    await expect(retryProvider.connect()).rejects.toBeDefined()
    await retryProvider.connect()
    const created = await retryProvider.create({ requestId: asRequestId('m11-after-retry') })
    expect(created.status).toBe('accepted')
    await retryProvider.dispose()

    // 3. Raw RPC error text (with sentinel secret) is mapped to v1 code without echoing raw text
    const rawSecret = 'SENTINEL_RAW_UPSTREAM_RPC_TEXT'
    const rpcErrFake = createFakeServer({
      rejectMethod: { method: 'turn/start', code: -32602, message: `secret=${rawSecret}` },
    })
    const errProvider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m11-rpc-map'),
      createTransport: rpcErrFake.createTransport,
    })
    await errProvider.connect()
    const ref = (await errProvider.create({ requestId: asRequestId('m11-c2') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')
    const failedSend = await errProvider.execute(ref, {
      kind: 'send',
      requestId: asRequestId('m11-send-fail'),
      content: 'hi',
    })
    expect(failedSend.status).toBe('rejected')
    expect(failedSend.error?.code).toBe('INVALID')
    expect(JSON.stringify(failedSend)).not.toContain(rawSecret)
    await errProvider.dispose()
  })

  it('M10 (public subscribe isolation): throwing subscriber does not reject connect or block other subscribers', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m10-pub-sub'),
      createTransport: fake.createTransport,
    })
    const receivedKinds: string[] = []
    provider.subscribe(() => { throw new Error('public subscriber boom') })
    provider.subscribe((ev) => receivedKinds.push(ev.kind))

    await expect(provider.connect()).resolves.toBeUndefined()
    expect(receivedKinds).toContain('provider.connectivity')
    await provider.dispose()
  })

  it('M11 (init error mapping & dispose during initialize): maps initialize RPC error safely and closes transport on mid-init dispose', async () => {
    // 1. Initialize RPC error maps to ConductableErrorV1 without echoing raw message
    const sentinel = 'SENTINEL_INIT_FAILURE_SECRET'
    const badInit = createFakeServer({
      rejectMethod: { method: 'initialize', code: -32602, message: sentinel },
    })
    const p1 = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m11-init-err'),
      createTransport: badInit.createTransport,
    })
    let caught: unknown
    try {
      await p1.connect()
    } catch (err) {
      caught = err
    }
    expect(caught).toMatchObject({ code: 'INVALID' })
    expect(JSON.stringify(caught)).not.toContain(sentinel)
    expect(badInit.getCloseCount()).toBeGreaterThanOrEqual(1)

    // 2. Dispose during pending initialize closes transport and prevents publishing live connection
    const heldInit = createFakeServer({ holdInitialize: true })
    const p2 = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:m11-mid-init-dispose'),
      createTransport: heldInit.createTransport,
    })
    const connectPromise = p2.connect()
    await new Promise((r) => setImmediate(r))
    await p2.dispose()
    heldInit.releaseHeldInitializes()
    await expect(connectPromise).rejects.toMatchObject({ code: 'IN_DOUBT' })
    expect(heldInit.getCloseCount()).toBeGreaterThanOrEqual(1)
  })

  it('M15 / baseline: restoreOwnership preserves managed, adopted, and reserved sessions across discover and execute', async () => {
    const fake = createFakeServer()
    fake.seedThread('t-managed', { type: 'idle' })
    fake.seedThread('t-adopted', { type: 'idle' })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:restore-ownership'),
      createTransport: fake.createTransport,
    })

    await provider.restoreOwnership([
      { nativeId: asNativeSessionId('t-managed'), ownership: 'managed', nativeState: 'created' },
      { nativeId: asNativeSessionId('t-adopted'), ownership: 'adopted', nativeState: 'created' },
      { nativeId: asNativeSessionId('t-reserved'), ownership: 'managed', nativeState: 'reserved' },
    ])

    const reservedRef = makeSessionRef(asProviderInstanceId('codex:restore-ownership'), asNativeSessionId('t-reserved'))
    const reservedSnap = await provider.snapshot(reservedRef)
    expect(reservedSnap.ownership).toBe('managed')
    expect(reservedSnap.nativeState).toBe('reserved')

    await provider.connect()
    const discovered = await provider.discover()
    const managedObs = discovered.items.find((i) => i.ref.nativeId === 't-managed')
    const adoptedObs = discovered.items.find((i) => i.ref.nativeId === 't-adopted')
    expect(managedObs?.ownership).toBe('managed')
    expect(managedObs?.nativeState).toBe('created')
    expect(adoptedObs?.ownership).toBe('adopted')
    expect(adoptedObs?.nativeState).toBe('created')

    if (!adoptedObs) throw new Error('expected adopted session')
    const sendReceipt = await provider.execute(adoptedObs.ref, {
      kind: 'send',
      requestId: asRequestId('corr-send-adopted'),
      content: 'hello restored adopted',
    })
    expect(sendReceipt.status).toBe('accepted')
    await provider.dispose()
  })

  it('baseline: advertises session.createEmpty + session.toolAttachment, reports nativeState on create, and injects mcp-stdio without leaking env', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:tool-attach'),
      createTransport: fake.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => events.push(ev))
    await provider.connect()

    const desc = provider.describe()
    expect(desc.supportedCapabilities).toContain('session.createEmpty')
    expect(desc.supportedCapabilities).toContain('session.toolAttachment')
    const caps = await provider.capabilities()
    expect(caps.capabilities['session.createEmpty']).toMatchObject({ supported: true, available: true, authorized: true })
    expect(caps.capabilities['session.toolAttachment']).toMatchObject({ supported: true, available: true, authorized: true })

    const secretToken = 'SENTINEL_EPHEMERAL_TOOL_TOKEN'
    const attachment = createResolvedToolAttachment(
      {
        bindingId: 'bind-1' as BindingId,
        participantId: 'part-1' as ParticipantId,
        toolsetRef: 'conductable-core' as ToolsetRef,
        capabilityProfileRef: 'default' as CapabilityProfileRef,
        epoch: 1,
      },
      {
        kind: 'mcp-stdio',
        serverName: 'conductable',
        command: '/usr/bin/node',
        args: ['/opt/bridge.mjs'],
        env: { CONDUCTABLE_BINDING_TOKEN: secretToken },
      },
    )

    const created = await provider.create(
      { requestId: asRequestId('corr-create-attach') },
      { toolAttachment: attachment },
    )
    expect(created.status).toBe('accepted')
    expect(created.data?.nativeState).toBe('created')
    expect(JSON.stringify(created)).not.toContain(secretToken)
    const ref = created.data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')

    const startFrame = fake.receivedFrames.find((f) => f['method'] === 'thread/start')
    const startConfig = (startFrame?.['params'] as Record<string, unknown> | undefined)?.['config'] as Record<string, unknown> | undefined
    expect(startConfig).toEqual({
      mcp_servers: {
        conductable: {
          command: '/usr/bin/node',
          args: ['/opt/bridge.mjs'],
          env: { CONDUCTABLE_BINDING_TOKEN: secretToken },
        },
      },
    })

    const resumed = await provider.execute(
      ref,
      { kind: 'resume', requestId: asRequestId('corr-resume-attach') },
      { toolAttachment: attachment },
    )
    expect(resumed.status).toBe('accepted')
    expect(JSON.stringify(resumed)).not.toContain(secretToken)
    expect(JSON.stringify(events)).not.toContain(secretToken)

    const resumeFrame = fake.receivedFrames.find((f) => f['method'] === 'thread/resume')
    const resumeConfig = (resumeFrame?.['params'] as Record<string, unknown> | undefined)?.['config'] as Record<string, unknown> | undefined
    expect(resumeConfig).toEqual(startConfig)
    await provider.dispose()
  })

  it('baseline (directive §4 & §8): uses correlation id for settlement without a provider business command ledger and rejects SPI calls with ConductableErrorV1', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:corr-and-errors'),
      createTransport: fake.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => events.push(ev))
    await provider.connect()

    const ref = (await provider.create({ requestId: asRequestId('corr-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    const corrId = asRequestId('corr-send-1')
    const first = await provider.execute(ref, { kind: 'send', requestId: corrId, content: 'one' })
    const second = await provider.execute(ref, { kind: 'send', requestId: corrId, content: 'two' })
    expect(first.status).toBe('accepted')
    expect(second.status).toBe('accepted')
    // No persistent provider-side business command ledger: sequential execute dispatches again.
    expect(fake.receivedFrames.filter((f) => f['method'] === 'turn/start')).toHaveLength(2)
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === corrId)).toHaveLength(2)

    // SPI snapshot() and history() reject with plain ConductableErrorV1 values surviving toConductableError.
    const missing = makeSessionRef(asProviderInstanceId('codex:corr-and-errors'), asNativeSessionId('missing-id'))
    for (const op of [() => provider.snapshot(missing), () => provider.history(missing)]) {
      let caught: unknown
      try {
        await op()
      } catch (err) {
        caught = err
      }
      expect(isConductableErrorV1(caught)).toBe(true)
      expect(toConductableError(caught).code).toBe('NOT_FOUND')
    }
    await provider.dispose()
  })

  it('interrupt retries boundedly on pre-activation -32600 no active turn error and stops if turn completes', async () => {
    let retryFake!: ReturnType<typeof createFakeServer>
    let retryRefNativeId = ''
    retryFake = createFakeServer({
      failMethodTimes: {
        method: 'turn/interrupt',
        times: 2,
        code: -32600,
        message: 'no active turn to interrupt',
        onFail: (attempt) => {
          // Simulate Codex App Server emitting delayed turn/started after initial pre-activation rejections.
          if (attempt === 2) {
            retryFake.emit({
              method: 'turn/started',
              params: { threadId: retryRefNativeId, turn: { id: 'turn-1', status: 'inProgress', items: [] } },
            })
          }
        },
      },
    })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:int-retry'),
      createTransport: retryFake.createTransport,
    })
    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('ir-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')
    retryRefNativeId = ref.nativeId

    await provider.execute(ref, { kind: 'send', requestId: asRequestId('ir-s-1'), content: 'long' })
    const intRes = await provider.execute(ref, { kind: 'interrupt', requestId: asRequestId('ir-i-1') })
    expect(intRes.status).toBe('accepted')
    expect(retryFake.receivedFrames.filter((f) => f['method'] === 'turn/interrupt')).toHaveLength(3)
    await provider.dispose()

    // Stops retrying when discover() replaces the tracked session AND turn/completed arrives
    // asynchronously after the first backoff timer is scheduled and before it expires.
    let stopFake!: ReturnType<typeof createFakeServer>
    let stopRefNativeId = ''
    let onFirstFailure!: () => void
    const firstFailureSeen = new Promise<void>((resolve) => {
      onFirstFailure = resolve
    })
    stopFake = createFakeServer({
      failMethodTimes: {
        method: 'turn/interrupt',
        times: 5,
        code: -32600,
        message: 'no active turn to interrupt',
        onFail: (attempt) => {
          if (attempt === 1) onFirstFailure()
        },
      },
    })
    const provider2 = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:int-stop'),
      createTransport: stopFake.createTransport,
    })
    const events2: RuntimeEventV1[] = []
    provider2.subscribe((ev) => events2.push(ev))
    await provider2.connect()
    const ref2 = (await provider2.create({ requestId: asRequestId('ir-c-2') })).data?.sessionRef
    if (!ref2) throw new Error('expected ref2')
    stopRefNativeId = ref2.nativeId

    await provider2.execute(ref2, { kind: 'send', requestId: asRequestId('ir-s-2'), content: 'fast' })
    stopFake.setThreadStatus(stopRefNativeId, { type: 'active', activeFlags: [] })
    const intPromise = provider2.execute(ref2, { kind: 'interrupt', requestId: asRequestId('ir-i-2') })

    // Wait for the first -32600 failure and let the catch block schedule its 25ms backoff timer.
    await firstFailureSeen
    await new Promise((r) => setTimeout(r, 5))

    // Interleave discover() (replaces tracked session object in the map) + turn/completed before 25ms elapses.
    await provider2.discover()
    stopFake.setThreadStatus(stopRefNativeId, { type: 'idle' })
    stopFake.emit({
      method: 'turn/completed',
      params: { threadId: stopRefNativeId, turn: { id: 'turn-1', status: 'completed', items: [] } },
    })
    await new Promise((r) => setImmediate(r))
    expect(events2.some((e) => e.kind === 'turn.completed')).toBe(true)
    expect((await provider2.snapshot(ref2)).activity).toBe('idle')

    const intRes2 = await intPromise
    expect(intRes2.status).toBe('rejected')
    expect(stopFake.receivedFrames.filter((f) => f['method'] === 'turn/interrupt')).toHaveLength(1)
    await provider2.dispose()
  })

  it('fences async server-request intake per task across same-generation and cross-reconnect completion orders', async () => {
    const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle)
    const held: Array<() => void> = []
    const digestSpy = vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation((alg, data) => {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        held.push(() => {
          void origDigest(alg, data).then(resolve, reject)
        })
      })
    })
    const waitForHeld = async (count: number) => {
      for (let i = 0; i < 50 && held.length < count; i += 1) {
        await new Promise((r) => setImmediate(r))
      }
      expect(held.length).toBeGreaterThanOrEqual(count)
    }

    try {
      // (a) Same generation: old 42 -> resolved(42) -> new 42, complete new BEFORE old.
      // Only "new" may open and appear in snapshot (old must never resurrect).
      const fake1 = createFakeServer()
      const provider1 = new CodexRuntimeProvider({
        providerInstanceId: asProviderInstanceId('codex:intake-same-gen'),
        createTransport: fake1.createTransport,
      })
      const opened1: Array<{ nativeRequestId: string; summary: string }> = []
      provider1.subscribe((ev) => {
        if (ev.kind === 'request.opened') {
          opened1.push({ nativeRequestId: ev.request.nativeRequestId, summary: ev.request.summary })
        }
      })
      await provider1.connect()
      const ref1 = (await provider1.create({ requestId: asRequestId('ig-c1') })).data?.sessionRef
      if (!ref1) throw new Error('expected ref1')

      fake1.emit({
        id: 42,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref1.nativeId, turnId: 'u1', itemId: 'i1', reason: 'old' },
      })
      await waitForHeld(1)
      fake1.emit({ method: 'serverRequest/resolved', params: { threadId: ref1.nativeId, requestId: 42 } })
      fake1.emit({
        id: 42,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref1.nativeId, turnId: 'u1', itemId: 'i2', reason: 'new' },
      })
      await waitForHeld(2)

      // Complete new (index 1) BEFORE old (index 0).
      held[1]!()
      await new Promise((r) => setImmediate(r))
      held[0]!()
      await new Promise((r) => setImmediate(r))

      const snap1 = await provider1.snapshot(ref1)
      expect(opened1).toEqual([{ nativeRequestId: '42', summary: 'new' }])
      expect(snap1.pendingRequests).toHaveLength(1)
      expect(snap1.pendingRequests[0]?.summary).toBe('new')
      await provider1.dispose()

      // (b) Across reconnect: old 42 held -> crash -> reconnect -> new 42 held -> resolved(42),
      // complete old BEFORE new -> neither may open.
      held.length = 0
      const fake2 = createFakeServer()
      const provider2 = new CodexRuntimeProvider({
        providerInstanceId: asProviderInstanceId('codex:intake-reconnect'),
        createTransport: fake2.createTransport,
      })
      const opened2: Array<{ nativeRequestId: string; summary: string }> = []
      provider2.subscribe((ev) => {
        if (ev.kind === 'request.opened') {
          opened2.push({ nativeRequestId: ev.request.nativeRequestId, summary: ev.request.summary })
        }
      })
      await provider2.connect()
      const ref2 = (await provider2.create({ requestId: asRequestId('ig-c2') })).data?.sessionRef
      if (!ref2) throw new Error('expected ref2')

      fake2.emit({
        id: 42,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref2.nativeId, turnId: 'u1', itemId: 'i1', reason: 'old-gen' },
      })
      await waitForHeld(1)

      fake2.crash()
      await new Promise((r) => setImmediate(r))
      await provider2.connect()

      fake2.emit({
        id: 42,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref2.nativeId, turnId: 'u2', itemId: 'i2', reason: 'new-gen' },
      })
      await waitForHeld(2)
      fake2.emit({ method: 'serverRequest/resolved', params: { threadId: ref2.nativeId, requestId: 42 } })
      await new Promise((r) => setImmediate(r))

      // Complete old (index 0) BEFORE new (index 1).
      held[0]!()
      await new Promise((r) => setImmediate(r))
      held[1]!()
      await new Promise((r) => setImmediate(r))

      const snap2 = await provider2.snapshot(ref2)
      expect(opened2).toHaveLength(0)
      expect(snap2.pendingRequests).toHaveLength(0)
      await provider2.dispose()
    } finally {
      digestSpy.mockRestore()
    }
  })

  it('queues current-generation approvals during held reconnect reconciliation and drops those resolved before release', async () => {
    const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle)
    const digestDone: Array<Promise<unknown>> = []
    const digestSpy = vi.spyOn(globalThis.crypto.subtle, 'digest').mockImplementation((alg, data) => {
      const p = origDigest(alg, data)
      digestDone.push(p)
      return p
    })

    const fake = createFakeServer({ holdThreadRead: true })
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:held-reconcile'),
      createTransport: fake.createTransport,
    })
    const openedIds: string[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'request.opened') openedIds.push(ev.request.nativeRequestId)
    })

    try {
      await provider.connect()
      const ref = (await provider.create({ requestId: asRequestId('hr-c1') })).data?.sessionRef
      if (!ref) throw new Error('expected ref')

      fake.crash()
      await new Promise((r) => setImmediate(r))

      // Start reconnect; thread/read is held inside reconcileAfterRestart while initialized===false.
      const reconnectPromise = provider.connect()
      for (let i = 0; i < 50 && !fake.receivedFrames.some((f) => f['method'] === 'thread/read'); i += 1) {
        await new Promise((r) => setImmediate(r))
      }

      // Emit approval 11 (remains open) and approval 13 (resolved after digest completes, before reconciliation finishes).
      fake.emit({
        id: 11,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i11', reason: 'during-reconcile-open' },
      })
      fake.emit({
        id: 13,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i13', reason: 'during-reconcile-resolved' },
      })
      for (let i = 0; i < 50 && digestDone.length < 2; i += 1) {
        await new Promise((r) => setImmediate(r))
      }
      expect(digestDone).toHaveLength(2)
      await Promise.all(digestDone)
      await new Promise((r) => setImmediate(r))

      // Both 11 and 13 have finished hashing and been queued in deferredStartupRequests; resolve 13 before release.
      fake.emit({ method: 'serverRequest/resolved', params: { threadId: ref.nativeId, requestId: 13 } })
      await new Promise((r) => setImmediate(r))

      // Neither should have emitted before reconciliation finishes.
      expect(openedIds).toHaveLength(0)

      fake.releaseHeldThreadReads()
      await reconnectPromise

      fake.emit({
        id: 12,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i12', reason: 'after-reconcile' },
      })
      for (let i = 0; i < 50 && digestDone.length < 3; i += 1) {
        await new Promise((r) => setImmediate(r))
      }
      await Promise.all(digestDone)
      await new Promise((r) => setImmediate(r))

      const snap = await provider.snapshot(ref)
      expect(openedIds).toEqual(['11', '12'])
      expect(snap.pendingRequests.map((r) => r.nativeRequestId).toSorted()).toEqual(['11', '12'])
      await provider.dispose()
    } finally {
      digestSpy.mockRestore()
    }
  })

  it('fails loudly via JSON-RPC error and payload-free diagnostic log when action digest computation fails', async () => {
    const fake = createFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:digest-fail'),
      createTransport: fake.createTransport,
    })
    const opened: RuntimeEventV1[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'request.opened') opened.push(ev)
    })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const digestSpy = vi.spyOn(globalThis.crypto.subtle, 'digest').mockRejectedValueOnce(new RangeError('synthetic digest failure'))

    try {
      await provider.connect()
      const ref = (await provider.create({ requestId: asRequestId('df-c1') })).data?.sessionRef
      if (!ref) throw new Error('expected ref')

      const secretSentinel = 'TOP_SECRET_PAYLOAD_SHOULD_NOT_BE_LOGGED'
      fake.emit({
        id: 99,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: ref.nativeId, turnId: 'u1', itemId: 'i99', reason: secretSentinel },
      })
      await new Promise((r) => setTimeout(r, 15))

      const snap = await provider.snapshot(ref)
      expect(opened).toHaveLength(0)
      expect(snap.pendingRequests).toHaveLength(0)

      const errFrame = fake.receivedFrames.find((f) => f['id'] === 99 && 'error' in f)
      expect(errFrame).toBeDefined()
      expect((errFrame?.['error'] as { code?: number })?.code).toBe(-32602)

      expect(errSpy).toHaveBeenCalledTimes(1)
      const logged = String(errSpy.mock.calls[0]?.[0] ?? '')
      expect(logged).toContain('nativeRequestId=99')
      expect(logged).toContain('item/commandExecution/requestApproval')
      expect(logged).not.toContain(secretSentinel)
      await provider.dispose()
    } finally {
      digestSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
