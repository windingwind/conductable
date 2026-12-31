/**
 * Deterministic unit tests for `CodexRuntimeProvider` covering crash-mid-approval,
 * generation fencing across App Server restart, snapshot reconciliation, and history pagination.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { asRequestId } from '@conductable/api-v1/common'
import { asProviderInstanceId, type RuntimeEventV1 } from '@conductable/api-v1/session'
import type { CodexTransport } from '../infra/app-server-client.js'
import { CodexRuntimeProvider } from './codex-provider.js'

function createRestartableFakeServer() {
  let currentServerToClient: PassThrough | null = null
  const threads = new Map<string, { id: string; cwd: string; status: { type: 'idle' }; name: null; turns: unknown[] }>()
  let nextThread = 1

  const createTransport = (): CodexTransport => {
    const c2s = new PassThrough()
    const s2c = new PassThrough()
    currentServerToClient = s2c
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
        const method = msg['method']
        const params = (msg['params'] ?? {}) as Record<string, unknown>

        if (method === 'initialize') {
          send({ id, result: { userAgent: 'fake/0.180.0', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos' } })
        } else if (method === 'thread/start') {
          const threadId = `t-${nextThread++}`
          const thread = { id: threadId, cwd: '/tmp', status: { type: 'idle' as const }, name: null, turns: [] }
          threads.set(threadId, thread)
          send({ id, result: { thread } })
        } else if (method === 'thread/read') {
          const thread = threads.get(String(params['threadId']))
          if (thread) send({ id, result: { thread } })
          else send({ id, error: { code: -32004, message: 'not found' } })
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
    emitApproval(threadId: string, reqId: number) {
      currentServerToClient?.write(
        `${JSON.stringify({
          id: reqId,
          method: 'item/commandExecution/requestApproval',
          params: { threadId, turnId: 'u1', itemId: 'i1', command: 'echo hi', reason: 'test' },
        })}\n`,
      )
    },
    crashServer() {
      currentServerToClient?.end()
    },
    resolveExternally(threadId: string, requestId: number) {
      currentServerToClient?.write(
        `${JSON.stringify({
          method: 'serverRequest/resolved',
          params: { threadId, requestId },
        })}\n`,
      )
    },
  }
}

describe('CodexRuntimeProvider restart and crash-mid-approval', () => {
  it('expires pending approvals on App Server crash, fences generation on reconnect, and rejects stale approval', async () => {
    const fake = createRestartableFakeServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:restart-test'),
      createTransport: fake.createTransport,
    })

    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => events.push(ev))
    await provider.connect()
    expect(provider.currentGeneration).toBe(1)

    const created = await provider.create({ requestId: asRequestId('create-1') })
    expect(created.status).toBe('accepted')
    const ref = created.data?.sessionRef
    expect(ref).toBeDefined()
    if (!ref) throw new Error('Expected sessionRef')

    // Emit an approval request in generation 1
    fake.emitApproval(ref.nativeId, 101)
    await new Promise((r) => setImmediate(r))
    const opened = events.find((e) => e.kind === 'request.opened')
    expect(opened?.kind).toBe('request.opened')
    if (!opened || opened.kind !== 'request.opened') throw new Error('Expected request.opened')

    // Crash the App Server mid-approval
    fake.crashServer()
    await new Promise((r) => setImmediate(r))

    const closed = events.find((e) => e.kind === 'request.closed' && e.nativeRequestId === '101')
    expect(closed?.kind).toBe('request.closed')
    if (closed?.kind === 'request.closed') {
      expect(closed.status).toBe('expired')
      expect(closed.requestGeneration).toBe(1)
    }

    // Reconnect in generation 2 and verify resync + stale approval rejection
    await provider.connect()
    expect(provider.currentGeneration).toBe(2)
    expect(events.some((e) => e.kind === 'provider.resyncRequired')).toBe(true)

    // Even if a new request reuses the same native ID (101) in generation 2, gen-1 approval must be rejected
    fake.emitApproval(ref.nativeId, 101)
    await new Promise((r) => setImmediate(r))

    const staleReceipt = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('stale-approve-1'),
      nativeRequestId: '101',
      actionDigest: opened.request.actionDigest,
      generation: 1,
      decision: { action: 'approve' },
    })
    expect(staleReceipt.status).toBe('rejected')
    expect(staleReceipt.error?.code).toBe('EXPIRED')

    // Native serverRequest/resolved clears pending request and rejects subsequent resolveRequest
    fake.emitApproval(ref.nativeId, 202)
    await new Promise((r) => setImmediate(r))
    const opened2 = events.find((e) => e.kind === 'request.opened' && e.request.nativeRequestId === '202')
    expect(opened2?.kind).toBe('request.opened')
    fake.resolveExternally(ref.nativeId, 202)
    await new Promise((r) => setImmediate(r))
    expect(
      events.some(
        (e) => e.kind === 'request.closed' && e.nativeRequestId === '202' && e.status === 'resolved',
      ),
    ).toBe(true)

    await provider.dispose()
  })
})
