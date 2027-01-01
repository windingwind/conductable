/**
 * Deterministic R08 (spec p.32) Codex App Server restart reconciliation tests over a scripted
 * in-memory App Server: register/fence -> native thread snapshot -> pending native request
 * reconcile (approvals continue only with native evidence, otherwise IN_DOUBT).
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

function createScriptedAppServer() {
  let activeS2c: PassThrough | null = null
  const threads = new Map<string, ScriptedThread>()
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
          if (thread) send({ id, result: { thread: { ...thread } } })
          else send({ id, error: { code: -32004, message: 'thread not found' } })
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
    setThread(thread: ScriptedThread) {
      threads.set(thread.id, thread)
    },
    emit(msg: Record<string, unknown>) {
      activeS2c?.write(`${JSON.stringify(msg)}\n`)
    },
    crash() {
      activeS2c?.end()
    },
  }
}

describe('R08(codex): ordered restart reconcile (register/fence -> snapshot -> pending requests)', () => {
  it('reconciles in strict spec p.32 order and confirms pre-crash approval only when native thread evidence exists', async () => {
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

    // Dispatch approval, then crash App Server before serverRequest/resolved or turn/completed arrives.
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

    server.crash()
    await new Promise((r) => setTimeout(r, 15))

    // Seed positive native thread evidence showing cmd-1 completed on turn-1.
    server.setThread({
      id: ref.nativeId,
      cwd: '/tmp',
      status: { type: 'idle' },
      name: null,
      turns: [
        {
          id: 'turn-1',
          status: 'completed',
          items: [{ type: 'commandExecution', id: 'cmd-1', status: 'completed', command: 'pnpm test' }],
        },
      ],
    })

    const countBeforeReconnect = events.length
    await provider.connect()
    const reconnectEvents = events.slice(countBeforeReconnect)
    const kinds = reconnectEvents.map((e) => e.kind)

    // Verify strict spec p.32 ordering: connectivity -> resyncRequired -> session.observed -> request.closed -> command.settled.
    expect(kinds).toEqual([
      'provider.connectivity',
      'provider.resyncRequired',
      'session.observed',
      'request.closed',
      'command.settled',
    ])
    const closed = reconnectEvents.find((e) => e.kind === 'request.closed')
    const settled = reconnectEvents.find((e) => e.kind === 'command.settled')
    expect(closed?.kind === 'request.closed' && closed.status).toBe('resolved')
    expect(settled?.kind === 'command.settled' && settled.outcome).toBe('completed')
    expect(settled?.kind === 'command.settled' && settled.requestId).toBe(resolveReqId)
    await provider.dispose()
  })

  it('settles pre-crash approval as IN_DOUBT when post-restart native thread snapshot lacks terminal evidence', async () => {
    const server = createScriptedAppServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:r08-indoubt'),
      createTransport: server.createTransport,
    })
    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => events.push(ev))

    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('r08-c2') })).data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')

    server.emit({
      id: 88,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: ref.nativeId,
        turnId: 'turn-2',
        serverName: 'conductable',
        message: 'Approve send',
        _meta: { tool_name: 'conductable_send_message' },
      },
    })
    await new Promise((r) => setTimeout(r, 15))
    const pending = (await provider.snapshot(ref)).pendingRequests[0]
    if (!pending) throw new Error('expected pending MCP approval')

    const resolveReqId = asRequestId('r08-approve-2')
    await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: resolveReqId,
      nativeRequestId: pending.nativeRequestId,
      actionDigest: pending.actionDigest,
      generation: pending.generation,
      decision: { action: 'approve', decisionId: 'dec-indoubt-1' },
    })

    // Crash without wire confirmation; post-restart thread has no completed mcpToolCall item.
    server.crash()
    await new Promise((r) => setTimeout(r, 15))
    server.setThread({
      id: ref.nativeId,
      cwd: '/tmp',
      status: { type: 'idle' },
      name: null,
      turns: [
        {
          id: 'turn-2',
          status: 'interrupted',
          items: [{ type: 'mcpToolCall', id: 'mcp-1', server: 'conductable', tool: 'conductable_send_message', status: 'inProgress' }],
        },
      ],
    })

    const countBeforeReconnect = events.length
    await provider.connect()
    const reconnectEvents = events.slice(countBeforeReconnect)

    const closed = reconnectEvents.find((e) => e.kind === 'request.closed')
    const settled = reconnectEvents.find((e) => e.kind === 'command.settled')
    expect(closed?.kind === 'request.closed' && closed.status).toBe('in-doubt')
    expect(settled?.kind === 'command.settled' && settled.outcome).toBe('in-doubt')
    expect(settled?.kind === 'command.settled' && settled.error?.code).toBe('IN_DOUBT')
    expect(settled?.kind === 'command.settled' && settled.requestId).toBe(resolveReqId)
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

    // Missing thread is marked unknown with low confidence rather than silently deleted.
    expect(missingObs?.kind === 'session.observed' && missingObs.observation.lifecycle).toBe('unknown')
    expect(missingObs?.kind === 'session.observed' && missingObs.observation.activity).toBe('unknown')
    expect(missingObs?.kind === 'session.observed' && missingObs.observation.ownership).toBe('adopted')
    expect(missingObs?.kind === 'session.observed' && missingObs.observation.confidence).toBe('low')

    // Reserved thread stays cold/reserved without error.
    expect(reservedObs?.kind === 'session.observed' && reservedObs.observation.lifecycle).toBe('cold')
    expect(reservedObs?.kind === 'session.observed' && reservedObs.observation.nativeState).toBe('reserved')
    await provider.dispose()
  })
})
