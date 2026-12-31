/**
 * Codex App Server adapter implementing `RuntimeProviderV1` over a managed stdio child process.
 *
 * Maintains a stable `providerInstanceId`, monotonic connection `generation` carried across
 * reloads per provider ID, unique connection incarnations, lossless wire request IDs,
 * in-flight command deduplication, and snapshot reconciliation on reconnect (spec pp.20, 24-25).
 */
import { randomUUID } from 'node:crypto'
import {
  asCursor,
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type ConductableErrorV1,
  type Disposer,
  type IsoTimestamp,
  type Page,
  type RequestId,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  toSessionId,
  validateCreateSessionInput,
  validateRuntimeCommand,
  type CapabilitySet,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type DiscoverQueryV1,
  type HistoryEntryV1,
  type HistoryQueryV1,
  type ProviderDescriptorV1,
  type ProviderInstanceId,
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionConnectivity,
  type SessionObservation,
  type SessionRef,
} from '@conductable/api-v1/session'
import {
  encodeWireRequestId,
  mapServerRequestToPending,
  type TrackedServerRequest,
} from '../domain/pending-requests.js'
import {
  buildCodexCapabilities,
  buildSessionObservation,
  CODEX_SUPPORTED_CAPABILITIES,
  mapTurnsToHistoryPage,
  trackedStateFromThread,
  type TrackedSessionState,
} from '../domain/session-mapper.js'
import {
  CodexAppServerClient,
  CodexClientError,
  spawnCodexAppServer,
  type CodexTransport,
  type NotificationEnvelope,
  type ServerRequestEnvelope,
  type SpawnCodexOptions,
  type TraceFrame,
} from '../infra/app-server-client.js'
import type { ThreadListResponse } from '../infra/protocol/v2/ThreadListResponse.js'
import type { TurnStatus } from '../infra/protocol/v2/TurnStatus.js'
import { executeCodexCommand } from './codex-commands.js'

const PROVIDER_PACKAGE_VERSION = '0.0.0'
const DEFAULT_PROVIDER_ID = asProviderInstanceId('codex:local')
const MAX_DISCOVER_PAGES = 100
const DEFAULT_CLIENT_INFO = {
  name: 'conductable-provider-codex',
  title: 'conductable codex provider',
  version: PROVIDER_PACKAGE_VERSION,
}

// Carries monotonic generations across in-process reloads for the same providerInstanceId.
const GENERATION_BY_PROVIDER = new Map<string, number>()

/** Configuration options for `CodexRuntimeProvider`. */
export interface CodexProviderOptions {
  /** Stable persisted provider instance ID; defaults to `"codex:local"`. */
  readonly providerInstanceId?: ProviderInstanceId
  /** Optional pinned Codex CLI version string reported in `describe()`. */
  readonly runtimeVersion?: string
  /** Optional default working directory for spawned threads. */
  readonly defaultCwd?: string
  /** Optional spawn options passed to `spawnCodexAppServer` when no transport factory is injected. */
  readonly spawnOptions?: SpawnCodexOptions
  /** Injected transport factory for testing with fakes without mocks. */
  readonly createTransport?: () => CodexTransport
  /** Injected clock returning ISO-8601 timestamps; defaults to `nowIsoTimestamp`. */
  readonly now?: () => IsoTimestamp
  /** Optional wire frame trace hook. */
  readonly onTrace?: (frame: TraceFrame) => void
}

function mapTurnOutcome(status: TurnStatus): 'completed' | 'interrupted' | 'failed' | 'unknown' {
  if (status === 'completed') return 'completed'
  if (status === 'interrupted') return 'interrupted'
  if (status === 'failed') return 'failed'
  return 'unknown'
}

function isCanonicalRef(providerInstanceId: ProviderInstanceId, ref: SessionRef): boolean {
  return (
    ref.providerInstanceId === providerInstanceId &&
    ref.id === toSessionId(providerInstanceId, ref.nativeId)
  )
}

/** `RuntimeProviderV1` implementation backed by a managed Codex App Server process. */
export class CodexRuntimeProvider implements RuntimeProviderV1 {
  private readonly providerInstanceId: ProviderInstanceId
  private readonly runtimeVersion: string | undefined
  private readonly defaultCwd: string | undefined
  private readonly createTransport: () => CodexTransport
  private readonly now: () => IsoTimestamp
  private readonly onTrace: ((frame: TraceFrame) => void) | undefined

  private client: CodexAppServerClient | null = null
  private generation = 0
  private incarnationId = ''
  private sequence = 0
  private connectivity: SessionConnectivity = 'disconnected'
  private readonly sessions = new Map<string, TrackedSessionState>()
  private readonly pendingRequests = new Map<string, TrackedServerRequest>()
  private readonly createReceipts = new Map<string, CommandReceiptV1<CreateSessionReceiptDataV1>>()
  private readonly inflightCreates = new Map<string, Promise<CommandReceiptV1<CreateSessionReceiptDataV1>>>()
  private readonly commandReceipts = new Map<string, CommandReceiptV1>()
  private readonly inflightCommands = new Map<string, Promise<CommandReceiptV1>>()
  private readonly listeners = new Set<(event: RuntimeEventV1) => void>()

  /** Creates a Codex provider instance; call `connect()` or let commands connect lazily. */
  constructor(options: CodexProviderOptions = {}) {
    this.providerInstanceId = options.providerInstanceId ?? DEFAULT_PROVIDER_ID
    this.runtimeVersion = options.runtimeVersion
    this.defaultCwd = options.defaultCwd
    this.createTransport = options.createTransport ?? (() => spawnCodexAppServer(options.spawnOptions))
    this.now = options.now ?? nowIsoTimestamp
    this.onTrace = options.onTrace
  }

  /** Returns the current monotonic connection generation. */
  get currentGeneration(): number {
    return this.generation
  }

  /** Returns static metadata describing this Codex provider instance. */
  describe(): ProviderDescriptorV1 {
    return {
      id: this.providerInstanceId,
      harness: 'codex',
      displayName: 'Codex App Server',
      version: PROVIDER_PACKAGE_VERSION,
      ...(this.runtimeVersion !== undefined ? { runtimeVersion: this.runtimeVersion } : {}),
      supportedCapabilities: CODEX_SUPPORTED_CAPABILITIES,
    }
  }

  /** Connects or reconnects to the App Server, advancing generation and reconciling snapshots. */
  async connect(): Promise<void> {
    if (this.client && !this.client.isClosed) return
    const isReconnect = this.generation > 0
    const nextGen = (GENERATION_BY_PROVIDER.get(this.providerInstanceId) ?? 0) + 1
    GENERATION_BY_PROVIDER.set(this.providerInstanceId, nextGen)
    this.generation = nextGen
    this.incarnationId = randomUUID()
    this.sequence = 0

    const client = new CodexAppServerClient({
      transport: this.createTransport(),
      generation: this.generation,
      ...(this.onTrace ? { onTrace: this.onTrace } : {}),
    })
    this.wireClient(client)
    this.client = client

    await client.initialize({
      clientInfo: DEFAULT_CLIENT_INFO,
      capabilities: { experimentalApi: false, requestAttestation: false },
    })
    this.connectivity = 'connected'
    this.emit({
      kind: 'provider.connectivity',
      connectivity: 'connected',
      reason: isReconnect ? 'reconnected' : 'connected',
    })

    if (isReconnect) {
      this.emit({ kind: 'provider.resyncRequired', reason: 'app_server_reconnected' })
      await this.reconcileSnapshots(client)
    }
  }

  /** Lists discoverable sessions across all native pages without waking cold threads. */
  async discover(query?: DiscoverQueryV1): Promise<Page<SessionObservation>> {
    await this.ensureConnected()
    await this.refreshThreadList()

    const items = Array.from(this.sessions.values())
      .filter((s) => !query?.lifecycle || query.lifecycle.includes(s.lifecycle))
      .filter((s) => !query?.ownership || query.ownership.includes(s.ownership))
      .filter((s) => !query?.workspaceRoot || s.workspace?.rootPath === query.workspaceRoot)
      .map((s) => this.observe(s, 'snapshot', 'authoritative'))

    const offset = query?.cursor ? Number.parseInt(query.cursor, 10) : 0
    const safeOffset = Number.isFinite(offset) && offset >= 0 ? offset : 0
    const limit = query?.limit ?? items.length
    const slice = items.slice(safeOffset, safeOffset + limit)
    const nextOffset = safeOffset + slice.length
    return nextOffset < items.length
      ? { items: slice, nextCursor: asCursor(String(nextOffset)) }
      : { items: slice }
  }

  /** Returns an authoritative observation of `ref`, or rejects with `ConductableErrorV1(NOT_FOUND)`. */
  async snapshot(ref: SessionRef): Promise<SessionObservation> {
    if (!isCanonicalRef(this.providerInstanceId, ref)) {
      throw conductableError('NOT_FOUND', `Session ref does not belong to ${this.providerInstanceId}`)
    }
    const tracked = this.sessions.get(ref.nativeId)
    if (tracked) return this.observe(tracked, 'snapshot', 'authoritative')

    await this.ensureConnected()
    const client = this.client
    if (client && !client.isClosed) {
      try {
        const res = await client.threadRead({ threadId: ref.nativeId, includeTurns: false })
        const state = trackedStateFromThread(this.providerInstanceId, res.thread)
        this.sessions.set(res.thread.id, state)
        return this.observe(state, 'snapshot', 'authoritative')
      } catch {
        // Thread does not exist on the App Server; fall through to NOT_FOUND.
      }
    }
    throw conductableError('NOT_FOUND', `Codex session not found: ${ref.nativeId}`)
  }

  /** Evaluates three-axis capabilities globally or for a specific session. */
  async capabilities(ref?: SessionRef): Promise<CapabilitySet> {
    await this.ensureConnected()
    const session = ref && isCanonicalRef(this.providerInstanceId, ref) ? this.sessions.get(ref.nativeId) : undefined
    return buildCodexCapabilities(this.providerInstanceId, this.now(), this.connectivity, session)
  }

  /** Creates a managed Codex thread, persisting `nativeId` before returning `accepted`. */
  create(input: CreateSessionInputV1): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    const validated = validateCreateSessionInput(input)
    if (!validated.ok) return Promise.resolve(this.rejected(input.requestId, validated.error))

    const reqId = validated.value.requestId
    const settled = this.createReceipts.get(reqId)
    if (settled) return Promise.resolve(settled)

    const inflight = this.inflightCreates.get(reqId)
    if (inflight) return inflight

    // Reserve in-flight promise synchronously before any await so concurrent duplicates share it.
    const promise = this.runCreate(validated.value).finally(() => {
      this.inflightCreates.delete(reqId)
    })
    this.inflightCreates.set(reqId, promise)
    return promise
  }

  /** Executes a validated `RuntimeCommandV1` against `ref` and returns an immediate receipt. */
  execute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    const validated = validateRuntimeCommand(cmd)
    if (!validated.ok) return Promise.resolve(this.rejected(cmd.requestId, validated.error))

    if (!isCanonicalRef(this.providerInstanceId, ref)) {
      return Promise.resolve(
        this.rejected(validated.value.requestId, conductableError('NOT_FOUND', 'Session ref mismatch')),
      )
    }

    const reqId = validated.value.requestId
    const settled = this.commandReceipts.get(reqId)
    if (settled) return Promise.resolve(settled)

    const inflight = this.inflightCommands.get(reqId)
    if (inflight) return inflight

    // Reserve in-flight promise synchronously before any await so concurrent duplicates share it.
    const promise = this.runExecute(ref, validated.value).finally(() => {
      this.inflightCommands.delete(reqId)
    })
    this.inflightCommands.set(reqId, promise)
    return promise
  }

  /** Reads paginated native transcript history for `ref` via `thread/read`. */
  async history(ref: SessionRef, query?: HistoryQueryV1): Promise<Page<HistoryEntryV1>> {
    if (!isCanonicalRef(this.providerInstanceId, ref)) {
      throw conductableError('NOT_FOUND', `Session ref does not belong to ${this.providerInstanceId}`)
    }
    await this.ensureConnected()
    const client = this.client
    if (!client || client.isClosed) {
      throw conductableError('UNAVAILABLE', 'Codex App Server is disconnected')
    }
    const res = await client.threadRead({ threadId: ref.nativeId, includeTurns: true })
    return mapTurnsToHistoryPage(res.thread.turns, query)
  }

  /** Subscribes to sequenced runtime events; returns an idempotent `Disposer`. */
  subscribe(emit: (event: RuntimeEventV1) => void): Disposer {
    this.listeners.add(emit)
    return () => {
      this.listeners.delete(emit)
    }
  }

  /** Disposes the owned Codex App Server process and clears active listeners. */
  async dispose(): Promise<void> {
    const active = this.client
    this.client = null
    this.listeners.clear()
    if (active) await active.dispose()
  }

  private async runCreate(
    input: CreateSessionInputV1,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    const client = await this.requireConnectedClient()
    if (!client) {
      return this.rejected(input.requestId, conductableError('UNAVAILABLE', 'Codex App Server disconnected'))
    }

    let started
    try {
      started = await client.threadStart({ cwd: input.workspace?.rootPath ?? this.defaultCwd ?? null })
    } catch (err) {
      if (err instanceof CodexClientError && (err.code === 'CLOSED' || err.code === 'WRITE_FAILED')) {
        const error = conductableError('IN_DOUBT', 'Transport closed before thread/start completed')
        const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
          requestId: input.requestId,
          status: 'in-doubt',
          error,
        }
        this.createReceipts.set(input.requestId, receipt)
        this.emit({ kind: 'command.settled', requestId: input.requestId, outcome: 'in-doubt', error })
        return receipt
      }
      throw err
    }

    const nativeId = asNativeSessionId(started.thread.id)
    const ref = makeSessionRef(this.providerInstanceId, nativeId)
    const state: TrackedSessionState = {
      ref,
      lifecycle: 'live',
      ownership: 'managed',
      activity: 'idle',
      ...(input.workspace ? { workspace: input.workspace } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
    }
    this.sessions.set(nativeId, state)

    if (input.initialPrompt !== undefined && input.initialPrompt.length > 0) {
      const turn = await client.turnStart({
        threadId: nativeId,
        input: [{ type: 'text', text: input.initialPrompt, text_elements: [] }],
      })
      state.activity = 'running'
      state.execution = {
        providerInstanceId: this.providerInstanceId,
        nativeExecutionId: turn.turn.id,
        turnId: turn.turn.id,
        generation: this.generation,
      }
    }

    const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
      requestId: input.requestId,
      status: 'accepted',
      data: state.execution ? { sessionRef: ref, execution: state.execution } : { sessionRef: ref },
    }
    this.createReceipts.set(input.requestId, receipt)
    this.emit({ kind: 'session.observed', sessionRef: ref, observation: this.observe(state, 'native-event', 'authoritative') })
    this.emit({
      kind: 'command.settled',
      sessionRef: ref,
      requestId: input.requestId,
      outcome: 'completed',
      ...(state.execution ? { execution: state.execution } : {}),
    })
    return receipt
  }

  private async runExecute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    const session = this.sessions.get(ref.nativeId)
    if (!session) {
      return this.rejected(cmd.requestId, conductableError('NOT_FOUND', `Session not found: ${ref.nativeId}`))
    }
    if (session.ownership === 'observed' && !(cmd.kind === 'resume' && cmd.adopt === true)) {
      return this.rejected(cmd.requestId, conductableError('FORBIDDEN', 'Observed session is read-only'))
    }
    const client = await this.requireConnectedClient()
    if (!client) {
      return this.rejected(cmd.requestId, conductableError('UNAVAILABLE', 'Codex App Server disconnected'))
    }

    const receipt = await executeCodexCommand(
      {
        providerInstanceId: this.providerInstanceId,
        generation: this.generation,
        pendingRequests: this.pendingRequests,
        observe: (s, src, conf) => this.observe(s, src, conf),
        emit: (partial) => this.emit(partial),
        rejected: (id, err) => this.rejected(id, err),
      },
      client,
      session,
      cmd,
    )
    if (receipt.status === 'accepted' || receipt.status === 'in-doubt') {
      this.commandReceipts.set(cmd.requestId, receipt)
    }
    return receipt
  }

  private async refreshThreadList(): Promise<void> {
    const client = this.client
    if (!client || client.isClosed) return
    try {
      let cursor: string | null = null
      for (let page = 0; page < MAX_DISCOVER_PAGES; page += 1) {
        const listed: ThreadListResponse = await client.request<ThreadListResponse>(
          'thread/list',
          cursor ? { cursor } : {},
        )
        for (const thread of listed.data) {
          const existing = this.sessions.get(thread.id)
          this.sessions.set(thread.id, trackedStateFromThread(this.providerInstanceId, thread, existing))
        }
        if (!listed.nextCursor || listed.nextCursor === cursor) break
        cursor = listed.nextCursor
      }
    } catch {
      // Fallback to locally tracked sessions if thread/list is unavailable on the transport.
    }
  }

  private wireClient(client: CodexAppServerClient): void {
    client.onNotification((ev) => this.handleNotification(ev))
    client.onServerRequest((ev) => this.handleServerRequest(ev))
    client.onClose((info) => this.handleClientClose(info.generation, info.reason))
  }

  private handleNotification(ev: NotificationEnvelope): void {
    if (ev.generation !== this.generation) return
    const n = ev.notification
    if (n.method === 'serverRequest/resolved') {
      const nativeRequestId = encodeWireRequestId(n.params.requestId)
      const tracked = this.pendingRequests.get(nativeRequestId)
      if (!tracked) return
      this.pendingRequests.delete(nativeRequestId)
      this.emit({
        kind: 'request.closed',
        sessionRef: tracked.pending.sessionRef,
        nativeRequestId,
        status: 'resolved',
        requestGeneration: tracked.pending.generation,
      })
      return
    }
    if (n.method !== 'turn/completed') return

    const session = this.sessions.get(n.params.threadId)
    // Ignore stale or duplicate completions that do not match the currently active turn.
    if (!session || session.activity !== 'running' || session.execution?.turnId !== n.params.turn.id) return

    const execution = session.execution
    session.activity = 'idle'
    delete session.execution
    this.emit({ kind: 'turn.completed', sessionRef: session.ref, execution, outcome: mapTurnOutcome(n.params.turn.status) })
    this.emit({ kind: 'session.observed', sessionRef: session.ref, observation: this.observe(session, 'native-event', 'authoritative') })
  }

  private handleServerRequest(ev: ServerRequestEnvelope): void {
    if (ev.generation !== this.generation) return
    const tracked = mapServerRequestToPending(
      this.providerInstanceId,
      ev.generation,
      ev.request,
      this.now(),
      this.incarnationId,
    )
    this.pendingRequests.set(tracked.pending.nativeRequestId, tracked)
    this.emit({ kind: 'request.opened', sessionRef: tracked.pending.sessionRef, request: tracked.pending })
  }

  private handleClientClose(closedGen: number, reason: string): void {
    if (closedGen !== this.generation) return
    this.connectivity = 'disconnected'
    const expired = Array.from(this.pendingRequests.values())
    this.pendingRequests.clear()

    for (const item of expired) {
      this.emit({
        kind: 'request.closed',
        sessionRef: item.pending.sessionRef,
        nativeRequestId: item.pending.nativeRequestId,
        status: 'expired',
        requestGeneration: item.pending.generation,
      })
    }
    for (const session of this.sessions.values()) {
      if (session.activity === 'running') {
        session.activity = 'unknown'
        delete session.execution
      }
    }
    this.emit({ kind: 'provider.connectivity', connectivity: 'disconnected', reason })
  }

  private async reconcileSnapshots(client: CodexAppServerClient): Promise<void> {
    for (const session of this.sessions.values()) {
      try {
        const res = await client.threadRead({ threadId: session.ref.nativeId, includeTurns: false })
        const reconciled = trackedStateFromThread(this.providerInstanceId, res.thread, session)
        this.sessions.set(session.ref.nativeId, reconciled)
        this.emit({
          kind: 'session.observed',
          sessionRef: reconciled.ref,
          observation: this.observe(reconciled, 'snapshot', 'authoritative'),
        })
      } catch {
        // Leave session state marked unknown/cold if thread/read fails during reconcile.
      }
    }
  }

  private async ensureConnected(): Promise<void> {
    if (!this.client || this.client.isClosed) {
      try {
        await this.connect()
      } catch {
        // Callers inspect connectivity / client state and surface UNAVAILABLE cleanly.
      }
    }
  }

  private async requireConnectedClient(): Promise<CodexAppServerClient | null> {
    await this.ensureConnected()
    return this.client && !this.client.isClosed ? this.client : null
  }

  private observe(
    session: TrackedSessionState,
    source: SessionObservation['source'],
    confidence: SessionObservation['confidence'],
  ): SessionObservation {
    const pending = Array.from(this.pendingRequests.values())
      .filter((r) => r.pending.sessionRef.nativeId === session.ref.nativeId)
      .map((r) => r.pending)
    return buildSessionObservation(session, this.connectivity, pending, this.generation, this.now(), source, confidence, this.sequence)
  }

  private rejected<T = undefined>(requestId: RequestId, error: ConductableErrorV1): CommandReceiptV1<T> {
    return { requestId, status: 'rejected', error }
  }

  private emit(partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }): void {
    const event = {
      providerInstanceId: this.providerInstanceId,
      generation: this.generation,
      sequence: ++this.sequence,
      occurredAt: this.now(),
      source: 'native-event' as const,
      confidence: 'authoritative' as const,
      ...partial,
    } as unknown as RuntimeEventV1
    for (const listener of this.listeners) listener(event)
  }
}
