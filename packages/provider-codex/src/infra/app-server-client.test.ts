/**
 * Deterministic unit tests for `CodexAppServerClient` and `spawnCodexAppServer` using fakes.
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  CodexAppServerClient,
  CodexClientError,
  spawnCodexAppServer,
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
    clientToServer,
    serverToClient,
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
      clientInfo: { name: 'conductable-test', title: 'conductable test', version: '0.0.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    })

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

  it('prevents numeric vs string RequestId aliasing and enforces generation fencing', async () => {
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({ transport: fake.transport, generation: 3 })

    fake.sendFromServer({
      id: 42,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't1', turnId: 'u1', itemId: 'i1' },
    })
    await new Promise((r) => setImmediate(r))

    // String "42" must NOT match numeric 42
    expect(() => client.respondToServerRequest('42', 3, { decision: 'accept' })).toThrow(CodexClientError)

    // Wrong generation must be rejected
    expect(() => client.respondToServerRequest(42, 2, { decision: 'accept' })).toThrow(CodexClientError)

    // Exact numeric 42 with matching generation succeeds once
    client.respondToServerRequest(42, 3, { decision: 'accept' })
    await new Promise((r) => setImmediate(r))
    expect(fake.sent[0]).toMatchObject({ id: 42, result: { decision: 'accept' } })

    // Duplicate response must be rejected
    expect(() => client.respondToServerRequest(42, 3, { decision: 'decline' })).toThrow(CodexClientError)
    await client.dispose()
  })

  it('clears pending server request on serverRequest/resolved notification and fails closed on duplicate arrivals', async () => {
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({ transport: fake.transport, generation: 1 })

    // Native resolution before local response
    fake.sendFromServer({ id: 'req-1', method: 'item/fileChange/requestApproval', params: {} })
    fake.sendFromServer({ method: 'serverRequest/resolved', params: { threadId: 't1', requestId: 'req-1' } })
    await new Promise((r) => setImmediate(r))
    expect(() => client.respondToServerRequest('req-1', 1, { decision: 'accept' })).toThrow(CodexClientError)

    // Duplicate arrival with same ID fails closed
    fake.sendFromServer({ id: 7, method: 'item/commandExecution/requestApproval', params: {} })
    fake.sendFromServer({ id: 7, method: 'item/commandExecution/requestApproval', params: {} })
    await new Promise((r) => setImmediate(r))
    try {
      client.respondToServerRequest(7, 1, { decision: 'accept' })
      expect.unreachable('expected AMBIGUOUS_DUPLICATE error')
    } catch (err) {
      expect(err).toBeInstanceOf(CodexClientError)
      if (err instanceof CodexClientError) expect(err.code).toBe('AMBIGUOUS_DUPLICATE')
    }

    await client.dispose()
  })

  it('ignores late frames after dispose and rejects in-flight calls on close', async () => {
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({ transport: fake.transport, generation: 1 })

    let notifCount = 0
    let expiredIds: readonly (string | number)[] = []
    client.onNotification(() => {
      notifCount += 1
    })
    client.onClose((info) => {
      expiredIds = info.expiredServerRequestIds
    })

    fake.sendFromServer({ id: 99, method: 'item/fileChange/requestApproval', params: {} })
    const pendingCall = client.request('thread/read', { threadId: 't1' })
    await new Promise((r) => setImmediate(r))

    fake.closeServer()
    await expect(pendingCall).rejects.toBeInstanceOf(CodexClientError)
    expect(expiredIds).toEqual([99])

    // Late notification frame after close must not be emitted
    fake.serverToClient.emit('data', Buffer.from('{"method":"thread/started","params":{}}\n', 'utf8'))
    await new Promise((r) => setImmediate(r))
    expect(notifCount).toBe(0)
  })

  it('decodes multi-byte UTF-8 characters split across arbitrary chunk boundaries', async () => {
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({ transport: fake.transport, generation: 1 })

    const texts: string[] = []
    client.onNotification((ev) => {
      if (ev.notification.method === 'item/agentMessage/delta') {
        texts.push(ev.notification.params.delta)
      }
    })

    const raw = Buffer.from(
      `${JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: '你好世界' } })}\n`,
      'utf8',
    )
    const splitAt = raw.indexOf(Buffer.from('你', 'utf8')) + 1
    fake.serverToClient.write(raw.subarray(0, splitAt))
    fake.serverToClient.write(raw.subarray(splitAt))

    await new Promise((r) => setImmediate(r))
    expect(texts).toEqual(['你好世界'])
    await client.dispose()
  })

  it('handles stdin EPIPE errors, missing executables, and noisy stderr without crashing', async () => {
    // 1. Stdin EPIPE transitions cleanly to closed
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({ transport: fake.transport, generation: 1 })
    const closeReasons: string[] = []
    client.onClose((info) => closeReasons.push(info.reason))

    const epipe = Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
    fake.clientToServer.emit('error', epipe)
    expect(client.isClosed).toBe(true)
    expect(closeReasons[0]).toContain('EPIPE')

    // 2. Missing executable propagates spawn ENOENT into single close path
    const missingTransport = spawnCodexAppServer({ codexBin: '/nonexistent/codex-bin-p0a' })
    const missingClient = new CodexAppServerClient({ transport: missingTransport, generation: 1 })
    const missingClosed = new Promise<string>((resolve) => {
      missingClient.onClose((info) => resolve(info.reason))
    })
    const reason = await missingClosed
    expect(reason).toMatch(/ENOENT|stdout_/)
    await missingClient.dispose()

    // 3. Noisy stderr without onStderr callback drains cleanly without stalling
    const noisyTransport = spawnCodexAppServer({
      codexBin: process.execPath,
      args: ['-e', 'process.stderr.write("x".repeat(200000)); process.exit(0)'],
    })
    const noisyClient = new CodexAppServerClient({ transport: noisyTransport, generation: 1 })
    await new Promise<void>((resolve) => {
      noisyClient.onClose(() => resolve())
    })
    await noisyClient.dispose()
  })

  it('M10: isolates throwing listeners, times out unanswered RPCs, and honours stdin back-pressure', async () => {
    // 1. Throwing notification listener must not stop other listeners or subsequent frames
    const fake = createFakeTransport()
    const client = new CodexAppServerClient({
      transport: fake.transport,
      generation: 1,
      requestTimeoutMs: 40,
    })
    const seen: string[] = []
    client.onNotification(() => { throw new Error('listener boom') })
    client.onNotification((ev) => seen.push(ev.notification.method))

    fake.sendFromServer({ method: 'thread/started', params: {} })
    fake.sendFromServer({ method: 'skills/changed', params: {} })
    await new Promise((r) => setImmediate(r))
    expect(seen).toEqual(['thread/started', 'skills/changed'])

    // 2. Unanswered RPC times out with CodexClientError('TIMEOUT')
    await expect(client.request('thread/read', { threadId: 'hang' })).rejects.toMatchObject({
      code: 'TIMEOUT',
    })
    await client.dispose()

    // 3. Back-pressure: write() returning false queues subsequent frames until drain
    const bp = createFakeTransport()
    const written: string[] = []
    let pauseNext = true
    const origWrite = bp.clientToServer.write.bind(bp.clientToServer)
    bp.clientToServer.write = ((chunk: string | Uint8Array) => {
      written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      origWrite(chunk)
      if (pauseNext) {
        pauseNext = false
        return false
      }
      return true
    }) as typeof bp.clientToServer.write

    const bpClient = new CodexAppServerClient({ transport: bp.transport, generation: 1 })
    bpClient.notify('initialized')
    bpClient.notify('second')
    expect(written).toHaveLength(1)
    bp.clientToServer.emit('drain')
    expect(written).toHaveLength(2)
    await bpClient.dispose()

    // 4. Expired unsent queued request must be discarded before drain writes it
    const bpExp = createFakeTransport()
    const writtenExp: string[] = []
    let pauseFirst = true
    const origWriteExp = bpExp.clientToServer.write.bind(bpExp.clientToServer)
    bpExp.clientToServer.write = ((chunk: string | Uint8Array) => {
      writtenExp.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      origWriteExp(chunk)
      if (pauseFirst) {
        pauseFirst = false
        return false
      }
      return true
    }) as typeof bpExp.clientToServer.write

    const expClient = new CodexAppServerClient({ transport: bpExp.transport, generation: 1 })
    expClient.notify('initialized')
    await expect(expClient.request('turn/start', { threadId: 't1' }, 10)).rejects.toMatchObject({
      code: 'TIMEOUT',
    })
    bpExp.clientToServer.emit('drain')
    expect(writtenExp.some((w) => w.includes('turn/start'))).toBe(false)
    await expClient.dispose()
  })
})
