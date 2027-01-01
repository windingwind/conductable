/**
 * Deterministic R08 (spec p.32) Codex App Server restart reconciliation tests over a scripted
 * in-memory App Server: register/fence -> native thread snapshot -> pending native request
 * reconcile (single settlement, unique itemId evidence only, IN_DOUBT for absent/ambiguous
 * correlation, and command gating until reconciliation finishes).
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  asProviderInstanceId,
  type RuntimeEventV1,
} from '@conductable/api-v1/session'
import type { CodexTransport } from '../infra/app-server-client.js'
import { CodexRuntimeProvider } from './codex-provider.js'

interface ScriptedThread {
  id: string
  cwd: string
  status: { type: 'idle' } | { type: 'active'; activeFlags: string[] }
  name: string | null
  turns: Array<{ id: string; status: string; items: Array<Record<string, unknown>> }>
}

function createScriptedAppServer(opts: { readonly holdThreadRead?: boolean } = {}) {
  let activeS2c: PassThrough | null = null
  const threads = new Map<string, ScriptedThread>()
  const receivedMethods: string[] = []
  const heldThreadReads: Array<() => void> = []
  let nextThread = 1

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
        if (!('id' in msg) || !('method' in msg)) continue

        const id = msg['id']
        const method = String(msg['method'])
        receivedMethods.push(method)
        const params = (msg['params'] ?? {}) as Record<string, unknown>

        if (method === 'initialize') {
          send({
            id,
            result: { userAgent: 'scripted/0.180.0', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos' },
          })
        } else if (method === 'thread/start') {
          const threadId = `t-${nextThread++}`
          const thread: ScriptedThread = { id: threadId, cwd: '/tmp', status: { type: 'idle' }, name: null, turns: [] }
          threads.set(threadId, thread)
          send({ id, result: { thread } })
        } else if (method === 'thread/read') {
          const thread = threads.get(String(params['threadId']))
          const reply = () => {
            if (thread) send({ id, result: { thread: { ...thread } } })
            else send({ id, error: { code: -32004, message: 'thread not found' } })
          }
          if (opts.holdThreadRead) heldThreadReads.push(reply)
          else reply()
        } else {
          send({ id, result: {} })
        }
      }
    })

    return {
      stdin: c2s,
      stdout: s2c,
      close() {
        c2s.end()
        s2c.end()
      },
    }
  }

  return {
    createTransport,
    receivedMethods,
    setThread(thread: ScriptedThread) {
      threads.set(thread.id, thread)
    },
    emit(msg: Record<string, unknown>) {
      activeS2c?.write(`${JSON.stringify(msg)}\n`)
    },
    crash() {
      activeS2c?.end()
    },
    releaseHeldThreadReads() {
      while (heldThreadReads.length > 0) heldThreadReads.shift()?.()
    },
  }
}

describe('R08(codex): ordered restart reconcile (register/fence -> snapshot -> pending requests)', () => {
  it('settles pre-crash approval exactly once on reconnect when unique itemId evidence exists in native snapshot', async () => {
    const server = createScriptedAppServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:r08-evidenced'),
      createTransport: server.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => events.push(ev))

    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('r08-c1') })).data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')

    server.emit({
      id: 77,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: ref.nativeId, turnId: 'turn-1', itemId: 'cmd-1', reason: 'run tests' },
    })
    await new Promise((r) => setTimeout(r, 15))
    const pending = (await provider.snapshot(ref)).pendingRequests[0]
    if (!pending) throw new Error('expected pending approval')

    // Dispatch approval: accepted receipt only, no premature settlement before confirmation.
    const resolveReqId = asRequestId('r08-approve-1')
    const receipt = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: resolveReqId,
      nativeRequestId: pending.nativeRequestId,
      actionDigest: pending.actionDigest,
      generation: pending.generation,
      decision: { action: 'approve', decisionId: 'dec-evidenced-1' },
    })
    expect(receipt.status).toBe('accepted')
    expect(events.filter((e) => e.kind === 'command.settled' && e.requestId === resolveReqId)).toHaveLength(0)

    server.crash()
    await new Promise((r) => setTimeout(r, 15))

    // Seed turn-1 with both cmd-1 (completed) and cmd-2 (declined) to prove exact itemId matching.
    server.setThread({
      id: ref.nativeId,
      cwd: '/tmp',
      status: { type: 'idle' },
      name: null,
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          items: [
            { type: 'commandExecution', id: 'cmd-2', status: 'declined', command: 'rm -rf /tmp/x' },
            { type: 'commandExecution', id: 'cmd-1', status: 'completed', command: 'pnpm test' },
          ],
        },
      ],
    })

    const countBeforeReconnect = events.length
    await provider.connect()
    const reconnectEvents = events.slice(countBeforeReconnect)

    expect(reconnectEvents.map((e) => e.kind)).toEqual([
      'provider.connectivity',
      'provider.resyncRequired',
      'session.observed',
      'request.closed',
      'command.settled',
    ])

    // Full event stream check: resolveReqId settled exactly once as completed.
    const allSettlements = events.filter((e) => e.kind === 'command.settled' && e.requestId === resolveReqId)
    expect(allSettlements.map((e) => (e.kind === 'command.settled' ? e.outcome : ''))).toEqual(['completed'])
    const allCloses = events.filter(
      (e) => e.kind === 'request.closed' && e.nativeRequestId === pending.nativeRequestId,
    )
    expect(allCloses.map((e) => (e.kind === 'request.closed' ? e.status : ''))).toEqual(['resolved'])
    await provider.dispose()
  })

  it('settles MCP elicitation approvals as IN_DOUBT exactly once even when prior or repeated completed calls to the same tool exist', async () => {
    const server = createScriptedAppServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:r08-indoubt-mcp'),
      createTransport: server.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => events.push(ev))

    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('r08-c2') })).data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')

    // Case A: null turnId + prior completed call to the same server/tool;
    // Case B: repeated calls to the same tool within turn-2 (one completed, one inProgress).
    server.emit({
      id: 88,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: ref.nativeId,
        turnId: null,
        serverName: 'conductable',
        message: 'Approve send A',
        _meta: { tool_name: 'conductable_send_message' },
      },
    })
    server.emit({
      id: 89,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: ref.nativeId,
        turnId: 'turn-2',
        serverName: 'conductable',
        message: 'Approve send B',
        _meta: { tool_name: 'conductable_send_message' },
      },
    })
    await new Promise((r) => setTimeout(r, 15))
    const pendings = (await provider.snapshot(ref)).pendingRequests
    expect(pendings).toHaveLength(2)

    const reqA = asRequestId('r08-mcp-null-turn')
    const reqB = asRequestId('r08-mcp-repeated')
    for (const [reqId, p] of [[reqA, pendings[0]], [reqB, pendings[1]]] as const) {
      if (!p) throw new Error('expected pending')
      const r = await provider.execute(ref, {
        kind: 'resolveRequest',
        requestId: reqId,
        nativeRequestId: p.nativeRequestId,
        actionDigest: p.actionDigest,
        generation: p.generation,
        decision: { action: 'approve', decisionId: `dec-${reqId}` },
      })
      expect(r.status).toBe('accepted')
    }

    server.crash()
    await new Promise((r) => setTimeout(r, 15))
    server.setThread({
      id: ref.nativeId,
      cwd: '/tmp',
      status: { type: 'idle' },
      name: null,
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          items: [{ type: 'mcpToolCall', id: 'mcp-prior', server: 'conductable', tool: 'conductable_send_message', status: 'completed' }],
        },
        {
          id: 'turn-2',
          status: 'interrupted',
          items: [
            { type: 'mcpToolCall', id: 'mcp-0', server: 'conductable', tool: 'conductable_send_message', status: 'completed' },
            { type: 'mcpToolCall', id: 'mcp-1', server: 'conductable', tool: 'conductable_send_message', status: 'inProgress' },
          ],
        },
      ],
    })

    await provider.connect()

    // Full event stream check: both settle exactly once as IN_DOUBT (never [completed, in-doubt] or resolved).
    for (const reqId of [reqA, reqB]) {
      const settlements = events.filter((e) => e.kind === 'command.settled' && e.requestId === reqId)
      expect(settlements.map((e) => (e.kind === 'command.settled' ? e.outcome : ''))).toEqual(['in-doubt'])
      expect(settlements[0]?.kind === 'command.settled' && settlements[0].error?.code).toBe('IN_DOUBT')
    }
    await provider.dispose()
  })

  it('gates concurrent connect() and external commands until restart thread/read reconciliation finishes', async () => {
    const server = createScriptedAppServer({ holdThreadRead: true })
    server.setThread({
      id: 't-restored',
      cwd: '/tmp/ws',
      status: { type: 'idle' },
      name: 'restored',
      turns: [],
    })

    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:r08-gate'),
      createTransport: server.createTransport,
    })
    await provider.restoreOwnership([
      { nativeId: asNativeSessionId('t-restored'), ownership: 'managed', nativeState: 'created' },
    ])

    let connect1Done = false
    let connect2Done = false
    let createDone = false

    const c1 = provider.connect().then(() => { connect1Done = true })
    await new Promise((r) => setTimeout(r, 20))

    // thread/read is still held: a second connect() and create() must both wait without sending thread/start.
    const c2 = provider.connect().then(() => { connect2Done = true })
    const cr = provider.create({ requestId: asRequestId('r08-gated-create') }).then((res) => {
      createDone = true
      return res
    })
    await new Promise((r) => setTimeout(r, 20))

    expect(connect1Done).toBe(false)
    expect(connect2Done).toBe(false)
    expect(createDone).toBe(false)
    expect(server.receivedMethods).not.toContain('thread/start')

    // Releasing thread/read lets reconciliation finish, then connect() and create() proceed.
    server.releaseHeldThreadReads()
    const [, , receipt] = await Promise.all([c1, c2, cr])
    expect(connect1Done).toBe(true)
    expect(connect2Done).toBe(true)
    expect(receipt.status).toBe('accepted')
    expect(server.receivedMethods).toContain('thread/start')
    await provider.dispose()
  })

  it('reconciles restored sessions on cold-restart connect and marks missing threads unknown without deleting them', async () => {
    const server = createScriptedAppServer()
    server.setThread({
      id: 't-present',
      cwd: '/tmp/ws',
      status: { type: 'idle' },
      name: 'restored-thread',
      turns: [],
    })

    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:r08-cold-restart'),
      createTransport: server.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => events.push(ev))

    await provider.restoreOwnership([
      { nativeId: asNativeSessionId('t-present'), ownership: 'managed', nativeState: 'created' },
      { nativeId: asNativeSessionId('t-missing'), ownership: 'adopted', nativeState: 'created' },
      { nativeId: asNativeSessionId('t-reserved'), ownership: 'managed', nativeState: 'reserved' },
    ])

    await provider.connect()
    expect(events.some((e) => e.kind === 'provider.resyncRequired')).toBe(true)

    const presentObs = events.find(
      (e) => e.kind === 'session.observed' && e.sessionRef?.nativeId === 't-present',
    )
    const missingObs = events.find(
      (e) => e.kind === 'session.observed' && e.sessionRef?.nativeId === 't-missing',
    )
    const reservedObs = events.find(
      (e) => e.kind === 'session.observed' && e.sessionRef?.nativeId === 't-reserved',
    )

    expect(presentObs?.kind === 'session.observed' && presentObs.observation.lifecycle).toBe('live')
    expect(presentObs?.kind === 'session.observed' && presentObs.observation.ownership).toBe('managed')

    expect(missingObs?.kind === 'session.observed' && missingObs.observation.lifecycle).toBe('unknown')
    expect(missingObs?.kind === 'session.observed' && missingObs.observation.activity).toBe('unknown')
    expect(missingObs?.kind === 'session.observed' && missingObs.observation.ownership).toBe('adopted')
    expect(missingObs?.kind === 'session.observed' && missingObs.observation.confidence).toBe('low')

    expect(reservedObs?.kind === 'session.observed' && reservedObs.observation.lifecycle).toBe('cold')
    expect(reservedObs?.kind === 'session.observed' && reservedObs.observation.nativeState).toBe('reserved')
    await provider.dispose()
  })
})
