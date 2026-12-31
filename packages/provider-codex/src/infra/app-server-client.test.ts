/**
 * Deterministic unit tests for `CodexAppServerClient` using in-memory PassThrough fakes.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  CodexAppServerClient,
  CodexClientError,
  type CodexTransport,
  type TraceFrame,
} from './app-server-client.js'

function createFakeTransport() {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  const sent: Record<string, unknown>[] = []
  let killed = false
  let buf = ''

  clientToServer.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx: number
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) sent.push(JSON.parse(line) as Record<string, unknown>)
    }
  })

  const transport: CodexTransport = {
    stdin: clientToServer,
    stdout: serverToClient,
    close() {
      killed = true
      clientToServer.end()
      serverToClient.end()
    },
  }

  return {
    transport,
    sent,
    wasKilled: () => killed,
    sendFromServer(msg: Record<string, unknown>) {
      serverToClient.write(`${JSON.stringify(msg)}\n`)
    },
    closeServer() {
      serverToClient.end()
    },
  }
}

describe('CodexAppServerClient', () => {
  it('completes initialize handshake and sends initialized notification', async () => {
    const fake = createFakeTransport()
    const traces: TraceFrame[] = []
    const client = new CodexAppServerClient({
      transport: fake.transport,
      generation: 1,
      onTrace: (f) => traces.push(f),
    })

    const initPromise = client.initialize({
      clientInfo: { name: 'conductable-test', title: 'Conductable Test', version: '0.0.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    })

    // Wait a tick for the request to be written
    await new Promise((r) => setImmediate(r))
    expect(fake.sent).toHaveLength(1)
    expect(fake.sent[0]).toMatchObject({ method: 'initialize' })
    const reqId = fake.sent[0]?.['id']

    fake.sendFromServer({
      id: reqId,
      result: {
        userAgent: 'codex-app-server/0.180.0',
        codexHome: '/tmp/codex-home',
        platformFamily: 'unix',
        platformOs: 'macos',
      },
    })

    const res = await initPromise
    expect(res.userAgent).toBe('codex-app-server/0.180.0')

    await new Promise((r) => setImmediate(r))
    expect(fake.sent).toHaveLength(2)
    expect(fake.sent[1]).toMatchObject({ method: 'initialized' })
    expect(traces.length).toBeGreaterThanOrEqual(3)

    await client.dispose()
    expect(fake.wasKilled()).toBe(true)
  })

  it('routes server requests with generation fencing and rejects stale or duplicate responses', async () => {
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({
      transport: fake.transport,
      generation: 3,
    })

    const received: Array<{ id: string | number; method: string; generation: number }> = []
    client.onServerRequest((req) => {
      received.push({ id: req.request.id, method: req.request.method, generation: req.generation })
    })

    fake.sendFromServer({
      id: 'srv-42',
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't1', turnId: 'u1', itemId: 'i1' },
    })

    await new Promise((r) => setImmediate(r))
    expect(received).toEqual([
      { id: 'srv-42', method: 'item/commandExecution/requestApproval', generation: 3 },
    ])

    // Wrong generation must be rejected with typed STALE_GENERATION error
    expect(() =>
      client.respondToServerRequest('srv-42', 2, { decision: 'accept' }),
    ).toThrow(CodexClientError)

    // Matching generation succeeds once
    client.respondToServerRequest('srv-42', 3, { decision: 'accept' })
    await new Promise((r) => setImmediate(r))
    expect(fake.sent[0]).toMatchObject({
      id: 'srv-42',
      result: { decision: 'accept' },
    })

    // Duplicate response to already-resolved request must be rejected with typed NOT_PENDING error
    expect(() =>
      client.respondToServerRequest('srv-42', 3, { decision: 'decline' }),
    ).toThrow(CodexClientError)

    await client.dispose()
  })

  it('rejects in-flight requests and invalidates pending server requests on server close', async () => {
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({
      transport: fake.transport,
      generation: 1,
    })

    let closedCount = 0
    let expiredIds: readonly (string | number)[] = []
    client.onClose((info) => {
      closedCount++
      expiredIds = info.expiredServerRequestIds
    })

    fake.sendFromServer({
      id: 99,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 't1', turnId: 'u1', itemId: 'i2' },
    })

    const pendingCall = client.request('thread/read', { threadId: 't1' })
    await new Promise((r) => setImmediate(r))

    fake.closeServer()
    await expect(pendingCall).rejects.toBeInstanceOf(CodexClientError)
    expect(closedCount).toBe(1)
    expect(expiredIds).toEqual([99])

    // Responding after close must fail
    expect(() =>
      client.respondToServerRequest(99, 1, { decision: 'accept' }),
    ).toThrow(/closed|pending/i)
  })

  it('assigns strictly increasing sequence numbers to server notifications', async () => {
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({
      transport: fake.transport,
      generation: 5,
    })

    const seqs: number[] = []
    const methods: string[] = []
    client.onNotification((ev) => {
      seqs.push(ev.sequence)
      methods.push(ev.notification.method)
    })

    fake.sendFromServer({ method: 'thread/started', params: { thread: { id: 't1' } } })
    fake.sendFromServer({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'u1' } } })

    await new Promise((r) => setImmediate(r))
    expect(seqs).toEqual([1, 2])
    expect(methods).toEqual(['thread/started', 'turn/started'])

    await client.dispose()
  })
})
