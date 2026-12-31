/**
 * Structural port interfaces for documented DSH 0.4.1-alpha.1 host services (`ctx.agents`,
 * `ctx.sessions`, `ctx.sessionPersistence`, `approval/request`, `user-questions/request`).
 *
 * Isolating host I/O behind this port keeps `@conductable/provider-dsh` free of private
 * upstream imports and directly testable with plain in-memory fakes (CODE_STYLE §13).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Disposer } from '@conductable/api-v1/common'

/** One durable event entry from a DSH `Session` log. */
export interface DshSessionEvent {
  /** Monotonic sequence index in the session log. */
  readonly seq: number
  /** Event type discriminant (e.g. `user/message`, `assistant/message`, `turn/end`). */
  readonly type: string
  /** Optional event payload object. */
  readonly data?: unknown
}

/** Minimal documented `Session` view exposed by a live DSH `Agent`. */
export interface DshSession {
  /** Native DSH session UUID. */
  readonly id: string
  /** Current monotonic sequence number of the session log. */
  readonly seq: number
  /** Returns a detached snapshot of durable session events. */
  snapshotEvents(): readonly DshSessionEvent[]
}

/** Minimal documented `UserMessage` payload accepted by `agent.followup` / `agent.steer`. */
export interface DshUserMessage {
  /** Unique message identifier. */
  readonly id: string
  /** Message role literal. */
  readonly role: 'user'
  /** Structured content blocks. */
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  /** Provenance source descriptor. */
  readonly source: { readonly kind: 'user' }
  /** Creation epoch timestamp in milliseconds. */
  readonly timestamp: number
}

/** Minimal documented live DSH `Agent` handle (non-owning). */
export interface DshAgent {
  /** Native DSH session/agent identity. */
  readonly id: string
  /** Live execution status (`'idle'` or `'running'`). */
  readonly status: 'idle' | 'running'
  /** Backing durable session log. */
  readonly session: DshSession
  /** Queues an ordinary follow-up turn and wakes the driver. */
  followup(message: DshUserMessage): void
  /** Submits steering input for the nearest step boundary. */
  steer(message: DshUserMessage): void
  /** Aborts the active turn with a structured caller cancel cause. */
  cancel(cause: { readonly kind: 'user' | 'disposed' }): void
  /** Resolves once the agent's active driver reaches quiescence. */
  whenIdle(): Promise<void>
}

/** Owning handle returned only to the caller that created or resumed an agent. */
export interface DshAgentHandle {
  /** Live agent view. */
  readonly agent: DshAgent
  /** Stops the driver, unregisters the agent, and unwinds its scoped world. */
  dispose(): Promise<void>
}

/** Lightweight metadata returned by `ctx.sessionPersistence.list()` / `stat()`. */
export interface DshPersistedSnapshot {
  /** Native DSH session identifier. */
  readonly id: string
  /** Optional workspace working directory recorded in the session header. */
  readonly cwd?: string
  /** Optional creation timestamp. */
  readonly createdAt?: string
  /** Optional persisted event count. */
  readonly eventCount?: number
}

/** Documented DSH `approval/request` waterfall payload. */
export interface DshApprovalRequest {
  /** Live agent requesting approval. */
  readonly agent: DshAgent
  /** Tool name requiring approval. */
  readonly toolName: string
  /** Optional tool call identifier (links to the session's `tool/call` event). */
  readonly callId?: string
  /** Optional explicit tool arguments; when omitted, looked up by `callId` from session events. */
  readonly arguments?: unknown
  /** Optional human-readable reason. */
  readonly reason?: string
  /** Optional cancellation signal for this pending approval. */
  readonly signal?: AbortSignal
}

/** Closed DSH approval decision vocabulary. */
export type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One question entry in a DSH `user-questions/request` waterfall payload. */
export interface DshQuestionItem {
  /** Question identifier. */
  readonly id: string
  /** Prompt text presented to the decision maker. */
  readonly question: string
  /** Available choices; omitted for free-text questions. */
  readonly options?: readonly { readonly label: string }[]
}

/** Documented DSH `user-questions/request` waterfall payload. */
export interface DshUserQuestionRequest {
  /** Optional live agent raising the question. */
  readonly agent?: DshAgent
  /** Ordered list of questions. */
  readonly questions: readonly DshQuestionItem[]
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal
}

/** Answer payload returned to a DSH `user-questions/request` waterfall. */
export interface DshUserQuestionAnswer {
  /** Selected answers keyed by question id. */
  readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[]
}

/** Options forwarded when creating a new native DSH agent. */
export interface DshCreateAgentOptions {
  /** Optional explicit session id. */
  readonly sessionId?: string
  /** Optional workspace working directory. */
  readonly cwd?: string
  /** Optional default LLM provider route. */
  readonly provider?: string
  /** Optional default LLM model id. */
  readonly model?: string
}

/** Port abstracting the documented DSH host services consumed by `@conductable/provider-dsh`. */
export interface DshHostPort {
  /** Creates and registers a new native DSH agent, returning its owning handle. */
  createAgent(options?: DshCreateAgentOptions): Promise<DshAgentHandle>
  /** Resumes a persisted native DSH session into a live agent, returning its owning handle. */
  resumeAgent(sessionId: string, options?: Pick<DshCreateAgentOptions, 'provider' | 'model'>): Promise<DshAgentHandle>
  /** Returns a non-owning reference to a live agent, or `undefined` if not live. */
  getLiveAgent(sessionId: string): DshAgent | undefined
  /** Lists all currently live agents in the host registry. */
  listLiveAgents(): readonly DshAgent[]
  /** Lists persisted session headers without waking cold agents. */
  listPersistedSessions(): Promise<readonly DshPersistedSnapshot[]>
  /** Reads persisted metadata for one session, or `undefined` if absent. */
  statPersistedSession(sessionId: string): Promise<DshPersistedSnapshot | undefined>
  /** Reads durable session events through a read-only persistence handle (always closed in `finally`). */
  readPersistedEvents(sessionId: string): Promise<readonly DshSessionEvent[]>
  /** Flushes buffered session events to durable persistence. */
  flushSession(session: DshSession): Promise<void>
  /** Subscribes to live `agent/status` transitions. */
  onAgentStatus(handler: (agent: DshAgent, status: 'idle' | 'running') => void): Disposer
  /** Intercepts `approval/request` waterfalls for managed/adopted agents. */
  onApprovalRequest(
    handler: (req: DshApprovalRequest) => Promise<DshApprovalOutcome> | undefined,
  ): Disposer
  /** Intercepts `user-questions/request` waterfalls for managed/adopted agents. */
  onUserQuestionRequest(
    handler: (req: DshUserQuestionRequest) => Promise<DshUserQuestionAnswer> | undefined,
  ): Disposer
}

interface RawAgentsService {
  create(opts?: Record<string, unknown>): Promise<DshAgentHandle>
  resume(opts: Record<string, unknown>): Promise<DshAgentHandle>
  get(id: string): DshAgent | undefined
  list?(): Iterable<DshAgent>
}

interface RawReadOnlyHandle {
  read(offset?: number, length?: number): Promise<{ readonly events: readonly DshSessionEvent[] }>
  close(): Promise<void>
}

interface RawPersistenceService {
  list?(): Promise<readonly { readonly header: { readonly id: string; readonly cwd?: string; readonly createdAt?: string }; readonly eventCount?: number }[]>
  stat(id: string): Promise<{ readonly header: { readonly id: string; readonly cwd?: string; readonly createdAt?: string }; readonly eventCount?: number } | undefined>
  open?(id: string, access: 'read' | 'write'): Promise<RawReadOnlyHandle>
}

interface RawCordisHost {
  agents: RawAgentsService
  sessionPersistence: RawPersistenceService
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { prepend?: boolean }): Disposer
  parallel(event: string, ...args: unknown[]): Promise<void>
}

function mapRawSnapshot(raw: {
  readonly header: { readonly id: string; readonly cwd?: string; readonly createdAt?: string }
  readonly eventCount?: number
}): DshPersistedSnapshot {
  return {
    id: raw.header.id,
    ...(raw.header.cwd !== undefined ? { cwd: raw.header.cwd } : {}),
    ...(raw.header.createdAt !== undefined ? { createdAt: raw.header.createdAt } : {}),
    ...(raw.eventCount !== undefined ? { eventCount: raw.eventCount } : {}),
  }
}

/** Adapts a live Cordis `Context` (with `agents` and `sessionPersistence`) into a `DshHostPort`. */
export function createCordisDshHostPort(ctx: Context): DshHostPort {
  const host = ctx as unknown as RawCordisHost
  return {
    createAgent: (opts) => {
      const agentOptions =
        opts?.provider || opts?.model
          ? { ...(opts.provider ? { provider: opts.provider } : {}), ...(opts.model ? { model: opts.model } : {}) }
          : undefined
      const meta = opts?.cwd ? { cwd: opts.cwd } : undefined
      return host.agents.create({
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(agentOptions ? { agentOptions } : {}),
        ...(meta ? { meta } : {}),
      })
    },
    resumeAgent: (sessionId, opts) => {
      const agentOptions =
        opts?.provider || opts?.model
          ? { ...(opts.provider ? { provider: opts.provider } : {}), ...(opts.model ? { model: opts.model } : {}) }
          : undefined
      return host.agents.resume({
        resumeSessionId: sessionId,
        ...(agentOptions ? { agentOptions } : {}),
      })
    },
    getLiveAgent: (sessionId) => host.agents.get(sessionId),
    listLiveAgents: () => (host.agents.list ? Array.from(host.agents.list()) : []),
    listPersistedSessions: async () => {
      if (!host.sessionPersistence.list) return []
      const rows = await host.sessionPersistence.list()
      return rows.map(mapRawSnapshot)
    },
    statPersistedSession: async (sessionId) => {
      const snap = await host.sessionPersistence.stat(sessionId)
      return snap ? mapRawSnapshot(snap) : undefined
    },
    readPersistedEvents: async (sessionId) => {
      if (!host.sessionPersistence.open) return []
      const handle = await host.sessionPersistence.open(sessionId, 'read')
      try {
        const res = await handle.read()
        return res.events
      } finally {
        await handle.close()
      }
    },
    flushSession: (session) => host.parallel('session/flush', session),
    onAgentStatus: (handler) =>
      host.on('agent/status', (payload) => {
        const p = payload as { agent?: DshAgent; status?: 'idle' | 'running' } | undefined
        if (p?.agent && p.status) handler(p.agent, p.status)
      }),
    onApprovalRequest: (handler) =>
      host.on(
        'approval/request',
        (req, next) => {
          const result = handler(req as DshApprovalRequest)
          return result !== undefined ? result : (next as () => unknown)()
        },
        { prepend: true },
      ),
    onUserQuestionRequest: (handler) =>
      host.on(
        'user-questions/request',
        (req, next) => {
          const result = handler(req as DshUserQuestionRequest)
          return result !== undefined ? result : (next as () => unknown)()
        },
        { prepend: true },
      ),
  }
}
