/**
 * Shared `RuntimeProviderV1` contract suite run against `@conductable/provider-codex`
 * backed by an in-memory fake Codex App Server transport (deterministic, zero network).
 */
import { PassThrough } from 'node:stream'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type PendingRequest,
} from '../../packages/api-v1/src/session/index.js'
import {
  CodexRuntimeProvider,
  type CodexTransport,
} from '../../packages/provider-codex/src/index.js'
import { runProviderContractSuite } from './provider/index.js'

interface FakeThread {
  id: string
  cwd: string
  status: { type: 'idle' } | { type: 'active'; activeFlags: string[] } | { type: 'notLoaded' }
  name: string | null
  turns: Array<{ id: string; status: string; items: unknown[] }>
}

function createFakeCodexServer() {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  const threads = new Map<string, FakeThread>()
  let nextThread = 1
  let nextTurn = 1
  let nextServerReq = 1
  let buf = ''

  const send = (msg: Record<string, unknown>) => {
    serverToClient.write(`${JSON.stringify(msg)}\n`)
  }

  const handleRequest = (msg: Record<string, unknown>) => {
    const id = msg['id']
    const method = msg['method']
    const params = (msg['params'] ?? {}) as Record<string, unknown>

    if (method === 'initialize') {
      send({
        id,
        result: {
          userAgent: 'fake-codex-app-server/0.180.0',
          codexHome: '/tmp/fake-codex',
          platformFamily: 'unix',
          platformOs: 'macos',
        },
      })
      return
    }
    if (method === 'thread/list') {
      send({ id, result: { data: Array.from(threads.values()), nextCursor: null, backwardsCursor: null } })
      return
    }
    if (method === 'thread/start') {
      const threadId = `codex-thread-${nextThread++}`
      const thread: FakeThread = {
        id: threadId,
        cwd: typeof params['cwd'] === 'string' ? params['cwd'] : '/tmp/workspace',
        status: { type: 'idle' },
        name: null,
        turns: [],
      }
      threads.set(threadId, thread)
      send({ id, result: { thread } })
      return
    }
    if (method === 'thread/read') {
      const thread = threads.get(String(params['threadId']))
      if (!thread) {
        send({ id, error: { code: -32004, message: 'Thread not found' } })
        return
      }
      send({ id, result: { thread } })
      return
    }
    if (method === 'thread/resume') {
      const thread = threads.get(String(params['threadId']))
      if (!thread) {
        send({ id, error: { code: -32004, message: 'Thread not found' } })
        return
      }
      thread.status = { type: 'idle' }
      send({ id, result: { thread } })
      return
    }
    if (method === 'thread/unsubscribe') {
      const thread = threads.get(String(params['threadId']))
      if (thread) thread.status = { type: 'notLoaded' }
      send({ id, result: { status: 'unsubscribed' } })
      return
    }
    if (method === 'turn/start') {
      const threadId = String(params['threadId'])
      const turnId = `turn-${nextTurn++}`
      const thread = threads.get(threadId)
      if (thread) {
        thread.status = { type: 'active', activeFlags: [] }
        thread.turns.push({ id: turnId, status: 'inProgress', items: [] })
      }
      send({ id, result: { turn: { id: turnId, items: [], status: 'inProgress', error: null } } })
      setImmediate(() => {
        if (thread) thread.status = { type: 'idle' }
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, items: [], status: 'completed', error: null } },
        })
      })
      return
    }
    if (method === 'turn/interrupt') {
      send({ id, result: {} })
      return
    }
    send({ id, result: {} })
  }

  clientToServer.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx: number
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const parsed = JSON.parse(line) as Record<string, unknown>
      if ('id' in parsed && 'method' in parsed) handleRequest(parsed)
    }
  })

  const transport: CodexTransport = {
    stdin: clientToServer,
    stdout: serverToClient,
    close() {
      clientToServer.end()
      serverToClient.end()
    },
  }

  return {
    transport,
    seedThread(id: string): FakeThread {
      const thread: FakeThread = {
        id,
        cwd: '/tmp/observed-workspace',
        status: { type: 'idle' },
        name: 'Observed Codex Thread',
        turns: [],
      }
      threads.set(id, thread)
      return thread
    },
    emitApprovalRequest(threadId: string): number {
      const reqId = nextServerReq++
      send({
        id: reqId,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId,
          turnId: 'turn-approval',
          itemId: `item-${reqId}`,
          command: 'ls -la',
          reason: 'Approve test command',
        },
      })
      return reqId
    },
  }
}

runProviderContractSuite(
  async () => {
    const providerId = asProviderInstanceId('codex:contract-test')
    const server = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: providerId,
      runtimeVersion: 'codex-cli 0.180.0',
      createTransport: () => server.transport,
    })
    await provider.connect()

    return {
      provider,
      workspace: { rootPath: '/tmp/contract-workspace' },
      dispose: () => provider.dispose(),
      async seedObservedSession() {
        const thread = server.seedThread('observed-codex-1')
        await provider.discover()
        return makeSessionRef(providerId, asNativeSessionId(thread.id))
      },
      async triggerPendingRequest(ref): Promise<PendingRequest> {
        return new Promise((resolvePromise) => {
          const dispose = provider.subscribe((ev) => {
            if (ev.kind === 'request.opened' && ev.request.sessionRef.id === ref.id) {
              dispose()
              resolvePromise(ev.request)
            }
          })
          server.emitApprovalRequest(ref.nativeId)
        })
      },
      async waitForIdle() {
        await new Promise((r) => setTimeout(r, 15))
      },
    }
  },
  { suiteName: '@conductable/provider-codex — RuntimeProviderV1 contract suite' },
)
