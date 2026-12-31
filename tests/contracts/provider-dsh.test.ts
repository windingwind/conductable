/**
 * Contract test suite for `@conductable/provider-dsh` (R01; spec p.24).
 *
 * Runs the shared `runProviderContractSuite` against `createDshRuntimeProvider` backed by a
 * faithful in-memory `DshHostPort` fake (no module mocks), exercising create, discover,
 * snapshot, capabilities, send, interrupt, detach, observed read-only ownership, and
 * digest/generation-bound native request resolution.
 */
import { asProviderInstanceId } from '../../packages/api-v1/src/session/index.js'
import {
  createDshRuntimeProvider,
  type DshAgent,
  type DshAgentHandle,
  type DshApprovalRequest,
  type DshHostPort,
  type DshPersistedSnapshot,
  type DshSessionEvent,
} from '../../packages/provider-dsh/src/index.js'
import { runProviderContractSuite, type ProviderContractHarness } from './provider/index.js'

interface FakeAgentRecord {
  id: string
  cwd?: string
  status: 'idle' | 'running'
  events: DshSessionEvent[]
  disposed: boolean
  lastTurnPromise: Promise<void>
}

function createFakeDshHostPort(): {
  port: DshHostPort
  seedExternalAgent: (id: string, cwd?: string) => void
  triggerApproval: (sessionId: string, toolName: string, callId: string) => Promise<string>
} {
  let seqCounter = 0
  let idCounter = 0
  const live = new Map<string, FakeAgentRecord>()
  const persisted = new Map<string, DshPersistedSnapshot>()
  const persistedEvents = new Map<string, DshSessionEvent[]>()
  const statusListeners = new Set<(agent: DshAgent, status: 'idle' | 'running') => void>()
  const approvalListeners = new Set<
    (req: DshApprovalRequest) => Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'> | undefined
  >()

  function makeAgentView(rec: FakeAgentRecord): DshAgent {
    return {
      id: rec.id,
      get status() {
        return rec.status
      },
      session: {
        id: rec.id,
        get seq() {
          return rec.events.length
        },
        snapshotEvents: () => [...rec.events],
      },
      followup(message) {
        rec.status = 'running'
        for (const fn of statusListeners) fn(makeAgentView(rec), 'running')
        rec.events.push({ seq: ++seqCounter, type: 'turn/start', data: {} })
        rec.events.push({ seq: ++seqCounter, type: 'user/message', data: message })
        rec.lastTurnPromise = new Promise<void>((resolve) => {
          setTimeout(() => {
            if (!rec.disposed && rec.status === 'running') {
              rec.events.push({
                seq: ++seqCounter,
                type: 'assistant/message',
                data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ack' }] } },
              })
              rec.events.push({ seq: ++seqCounter, type: 'turn/end', data: { reason: { kind: 'completed' } } })
              rec.status = 'idle'
              for (const fn of statusListeners) fn(makeAgentView(rec), 'idle')
            }
            resolve()
          }, 5)
        })
      },
      steer(message) {
        rec.events.push({ seq: ++seqCounter, type: 'user/message', data: message })
      },
      cancel() {
        if (rec.status === 'running') {
          rec.events.push({ seq: ++seqCounter, type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
          rec.status = 'idle'
          for (const fn of statusListeners) fn(makeAgentView(rec), 'idle')
        }
      },
      whenIdle: () => rec.lastTurnPromise,
    }
  }

  function makeHandle(rec: FakeAgentRecord): DshAgentHandle {
    return {
      agent: makeAgentView(rec),
      async dispose() {
        rec.disposed = true
        live.delete(rec.id)
      },
    }
  }

  const port: DshHostPort = {
    async createAgent(opts) {
      const id = opts?.sessionId ?? `dsh-sess-${++idCounter}`
      const rec: FakeAgentRecord = {
        id,
        ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
        status: 'idle',
        events: [],
        disposed: false,
        lastTurnPromise: Promise.resolve(),
      }
      live.set(id, rec)
      persisted.set(id, {
        id,
        ...(rec.cwd !== undefined ? { cwd: rec.cwd } : {}),
        createdAt: new Date().toISOString(),
        eventCount: 0,
      })
      return makeHandle(rec)
    },
    async resumeAgent(sessionId) {
      const snap = persisted.get(sessionId)
      if (!snap) throw new RangeError(`Session not found: ${sessionId}`)
      if (live.has(sessionId)) {
        throw new RangeError(`agent "${sessionId}" is already registered`)
      }
      const rec: FakeAgentRecord = {
        id: sessionId,
        ...(snap.cwd !== undefined ? { cwd: snap.cwd } : {}),
        status: 'idle',
        events: [...(persistedEvents.get(sessionId) ?? [])],
        disposed: false,
        lastTurnPromise: Promise.resolve(),
      }
      live.set(sessionId, rec)
      return makeHandle(rec)
    },
    getLiveAgent(sessionId) {
      const rec = live.get(sessionId)
      return rec ? makeAgentView(rec) : undefined
    },
    listLiveAgents() {
      return Array.from(live.values(), (rec) => makeAgentView(rec))
    },
    async listPersistedSessions() {
      return Array.from(persisted.values())
    },
    async statPersistedSession(sessionId) {
      return persisted.get(sessionId)
    },
    async readPersistedEvents(sessionId) {
      return [...(persistedEvents.get(sessionId) ?? [])]
    },
    async flushSession(session) {
      const snap = persisted.get(session.id)
      if (snap) {
        persisted.set(session.id, { ...snap, eventCount: session.seq })
      }
      persistedEvents.set(session.id, [...session.snapshotEvents()])
    },
    onAgentStatus(handler) {
      statusListeners.add(handler)
      return () => { statusListeners.delete(handler) }
    },
    onApprovalRequest(handler) {
      approvalListeners.add(handler)
      return () => { approvalListeners.delete(handler) }
    },
    onUserQuestionRequest() {
      return () => {}
    },
  }

  return {
    port,
    seedExternalAgent(id, cwd) {
      const rec: FakeAgentRecord = {
        id,
        ...(cwd !== undefined ? { cwd } : {}),
        status: 'idle',
        events: [],
        disposed: false,
        lastTurnPromise: Promise.resolve(),
      }
      live.set(id, rec)
      persisted.set(id, {
        id,
        ...(cwd !== undefined ? { cwd } : {}),
        createdAt: new Date().toISOString(),
        eventCount: 0,
      })
    },
    async triggerApproval(sessionId, toolName, callId) {
      const rec = live.get(sessionId)
      if (!rec) throw new RangeError(`No live agent: ${sessionId}`)
      const listener = Array.from(approvalListeners)[0]
      if (!listener) return 'unavailable'
      const controller = new AbortController()
      const res = listener({
        agent: makeAgentView(rec),
        toolName,
        callId,
        reason: `approve ${toolName}`,
        signal: controller.signal,
      })
      return res ? await res : 'unavailable'
    },
  }
}

runProviderContractSuite(
  async (): Promise<ProviderContractHarness> => {
    const fake = createFakeDshHostPort()
    const provider = createDshRuntimeProvider(fake.port, {
      providerInstanceId: asProviderInstanceId('dsh:contract-test'),
      runtimeVersion: '0.4.1-alpha.1',
    })

    return {
      provider,
      dispose: async () => {
        await provider.dispose()
      },
      seedObservedSession: async () => {
        fake.seedExternalAgent('external-observed-session', '/tmp/observed')
        const page = await provider.discover({ ownership: ['observed'] })
        const match = page.items.find((item) => item.ref.nativeId === 'external-observed-session')
        if (!match) throw new RangeError('Expected seeded observed session in discover()')
        return match.ref
      },
      triggerPendingRequest: async (ref) => {
        void fake.triggerApproval(ref.nativeId, 'bash', 'call-contract-1')
        const snap = await provider.snapshot(ref)
        const pending = snap.pendingRequests[0]
        if (!pending) throw new RangeError('Expected pending approval in snapshot()')
        return pending
      },
      waitForIdle: async (ref) => {
        const agent = fake.port.getLiveAgent(ref.nativeId)
        if (agent) await agent.whenIdle()
      },
    }
  },
  { suiteName: '@conductable/provider-dsh RuntimeProviderV1 contract suite' },
)
