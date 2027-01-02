/**
 * Codex App Server adapter implementing `RuntimeProviderV1` over a managed stdio child process.
 *
 * Maintains a stable `providerInstanceId`, monotonic connection `generation` carried across
 * reloads per provider ID, unique connection incarnations, lossless wire request IDs,
 * in-flight command deduplication, and snapshot reconciliation on reconnect (spec pp.20, 24-25).
 */
import { randomUUID } from 'node:crypto'
import {
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type ConductableErrorV1,
  type Disposer,
  type IsoTimestamp,
  type PageV1,
  type RequestId,
} from '@conductable/api-v1/common'
import {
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
  type OwnedSessionV1,
  type ProviderDescriptorV1,
  type ProviderDispatchOptionsV1,
  type ProviderInstanceId,
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionConnectivity,
  type SessionObservation,
  type SessionRef,
} from '@conductable/api-v1/session'
import { mapCodexErrorToV1 } from '../domain/error-mapper.js'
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
  spawnCodexAppServer,
  type CodexTransport,
  type NotificationEnvelope,
  type ServerRequestEnvelope,
  type SpawnCodexOptions,
  type TraceFrame,
} from '../infra/app-server-client.js'
import { executeCodexCommand } from './codex-commands.js'
import { executeCreateSession } from './codex-create.js'
import {
  mapTurnOutcome,
  paginateDiscoveredSessions,
  reconcileUnknownActiveCompletion,
  refreshAllNativeThreads,
} from './codex-discovery.js'
import { reconcileAfterRestart, type UnconfirmedApprovalResolution } from './codex-reconcile.js'

const PROVIDER_PACKAGE_VERSION = '0.0.0'
const DEFAULT_PROVIDER_ID = asProviderInstanceId('codex:local')
const DEFAULT_CLIENT_INFO = {
  name: 'conductable-provider-codex',
  title: 'conductable codex provider',
  version: PROVIDER_PACKAGE_VERSION,
}

const MAX_TRANSIENT_CREATE_CORRELATIONS = 64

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

function isCanonicalRef(providerInstanceId: ProviderInstanceId, ref: SessionRef): boolean {
  return (
    ref.providerInstanceId === providerInstanceId &&
    ref.id === toSessionId(providerInstanceId, ref.nativeId)
  )
}

interface InFlightServerRequest {
  readonly promise: Promise<void>
  cancelled: boolean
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
  private initializingClient: CodexAppServerClient | null = null
  private connectPromise: Promise<void> | null = null
  private initialized = false
  private disposeEpoch = 0
  private generation = 0
  private incarnationId = ''
  private sequence = 0
  private connectivity: SessionConnectivity = 'disconnected'
  private readonly sessions = new Map<string, TrackedSessionState>()
  private readonly pendingRequests = new Map<string, TrackedServerRequest>()
  private readonly inFlightServerRequests = new Map<string, InFlightServerRequest>()
  private readonly deferredStartupRequests = new Map<string, TrackedServerRequest>()
  private readonly unconfirmedApprovals = new Map<string, UnconfirmedApprovalResolution>()
  private readonly pendingReconcileApprovals = new Map<string, UnconfirmedApprovalResolution>()
  // Bounded transient correlation cache for create retries (not a business ledger; cleared on dispose).
  private readonly recentCreateCorrelation = new Map<string, CommandReceiptV1<CreateSessionReceiptDataV1>>()
  private readonly inflightCreates = new Map<string, Promise<CommandReceiptV1<CreateSessionReceiptDataV1>>>()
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

  /** Connects or reconnects to the App Server, serializing concurrent callers until reconciled. */
  connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise
    if (this.client && !this.client.isClosed && this.initialized) return Promise.resolve()

    const promise = this.runConnect().finally(() => {
      this.connectPromise = null
    })
    this.connectPromise = promise
    return promise
  }

  private async runConnect(): Promise<void> {
    const startDisposeEpoch = this.disposeEpoch
    const isReconnect = this.generation > 0
    const nextGen = (GENERATION_BY_PROVIDER.get(this.providerInstanceId) ?? 0) + 1
    GENERATION_BY_PROVIDER.set(this.providerInstanceId, nextGen)
    this.generation = nextGen
    this.incarnationId = randomUUID()
    this.sequence = 0
    this.initialized = false
    this.cancelAllInFlightServerRequests()
    this.deferredStartupRequests.clear()

    const client = new CodexAppServerClient({
      transport: this.createTransport(),
      generation: this.generation,
      ...(this.onTrace ? { onTrace: this.onTrace } : {}),
    })
    this.initializingClient = client
    this.wireClient(client)

    try {
      await client.initialize({
        clientInfo: DEFAULT_CLIENT_INFO,
        capabilities: { experimentalApi: false, requestAttestation: false },
      })
    } catch (err) {
      this.cancelAllInFlightServerRequests()
      this.deferredStartupRequests.clear()
      await client.dispose()
      throw mapCodexErrorToV1(err, 'initialize')
    } finally {
      if (this.initializingClient === client) this.initializingClient = null
    }

    if (this.disposeEpoch !== startDisposeEpoch || client.isClosed) {
      this.cancelAllInFlightServerRequests()
      this.deferredStartupRequests.clear()
      await client.dispose()
      throw conductableError('UNAVAILABLE', 'Codex provider was disposed during initialization')
    }

    this.client = client
    this.connectivity = 'connected'
    this.emit({
      kind: 'provider.connectivity',
      connectivity: 'connected',
      reason: isReconnect ? 'reconnected' : 'connected',
    })

    const needsReconcile =
      isReconnect || this.sessions.size > 0 || this.pendingReconcileApprovals.size > 0
    if (needsReconcile) {
      this.emit({
        kind: 'provider.resyncRequired',
        reason: isReconnect ? 'app_server_reconnected' : 'provider_restarted_reconcile',
      })
      try {
        await reconcileAfterRestart(
          client,
          this.providerInstanceId,
          this.sessions,
          this.pendingReconcileApprovals,
          (s, src, conf) => this.observe(s, src, conf),
          (partial) => this.emit(partial),
        )
      } catch (err) {
        this.cancelAllInFlightServerRequests()
        this.deferredStartupRequests.clear()
        throw err
      }
    }

    if (this.disposeEpoch !== startDisposeEpoch || client.isClosed) {
      this.cancelAllInFlightServerRequests()
      this.deferredStartupRequests.clear()
      await client.dispose()
      throw conductableError('UNAVAILABLE', 'Codex provider closed during restart reconciliation')
    }
    this.initialized = true
    const deferred = Array.from(this.deferredStartupRequests.values())
    this.deferredStartupRequests.clear()
    for (const tracked of deferred) {
      if (this.disposeEpoch !== startDisposeEpoch || client.isClosed) break
      this.pendingRequests.set(tracked.pending.nativeRequestId, tracked)
      this.emit({ kind: 'request.opened', sessionRef: tracked.pending.sessionRef, request: tracked.pending })
    }
  }

  /** Lists discoverable sessions across all native pages without waking cold threads. */
  async discover(query?: DiscoverQueryV1): Promise<PageV1<SessionObservation>> {
    await this.ensureConnected()
    await refreshAllNativeThreads(this.client, this.providerInstanceId, this.sessions)
    await this.flushInFlightServerRequests()
    return paginateDiscoveredSessions(this.sessions.values(), query, (s) =>
      this.observe(s, 'snapshot', 'authoritative'),
    )
  }

  /** Returns an authoritative observation of `ref`, or rejects with `ConductableErrorV1(NOT_FOUND)`. */
  async snapshot(ref: SessionRef): Promise<SessionObservation> {
    if (!isCanonicalRef(this.providerInstanceId, ref)) {
      throw conductableError('NOT_FOUND', `Session ref does not belong to ${this.providerInstanceId}`)
    }
    await this.flushInFlightServerRequests()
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
  create(
    input: CreateSessionInputV1,
    options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    const validated = validateCreateSessionInput(input)
    if (!validated.ok) return Promise.resolve(this.rejected(input.requestId, validated.error))

    const reqId = validated.value.requestId
    const correlated = this.recentCreateCorrelation.get(reqId)
    if (correlated) return Promise.resolve(correlated)

    const inflight = this.inflightCreates.get(reqId)
    if (inflight) return inflight

    // Reserve in-flight promise synchronously before any await so concurrent duplicates share it.
    const promise = this.runCreate(validated.value, options).finally(() => {
      this.inflightCreates.delete(reqId)
    })
    this.inflightCreates.set(reqId, promise)
    return promise
  }

  /** Executes a validated `RuntimeCommandV1` against `ref` and returns an immediate receipt. */
  execute(
    ref: SessionRef,
    cmd: RuntimeCommandV1,
    options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1> {
    const validated = validateRuntimeCommand(cmd)
    if (!validated.ok) return Promise.resolve(this.rejected(cmd.requestId, validated.error))

    if (!isCanonicalRef(this.providerInstanceId, ref)) {
      return Promise.resolve(
        this.rejected(validated.value.requestId, conductableError('NOT_FOUND', 'Session ref mismatch')),
      )
    }

    const reqId = validated.value.requestId
    const inflight = this.inflightCommands.get(reqId)
    if (inflight) return inflight

    // Reserve in-flight promise synchronously before any await so concurrent duplicates share it.
    const promise = this.runExecute(ref, validated.value, options).finally(() => {
      this.inflightCommands.delete(reqId)
    })
    this.inflightCommands.set(reqId, promise)
    return promise
  }

  /** Restores persisted managed/adopted ownership (including reserved sessions) before reconciliation. */
  async restoreOwnership(owned: readonly OwnedSessionV1[]): Promise<void> {
    for (const entry of owned) {
      const existing = this.sessions.get(entry.nativeId)
      if (existing) {
        existing.ownership = entry.ownership
        existing.nativeState = entry.nativeState
      } else {
        this.sessions.set(entry.nativeId, {
          ref: makeSessionRef(this.providerInstanceId, entry.nativeId),
          lifecycle: 'cold',
          ownership: entry.ownership,
          activity: 'idle',
          nativeState: entry.nativeState,
        })
      }
    }
  }

  /** Reads paginated native transcript history for `ref` via `thread/read`. */
  async history(ref: SessionRef, query?: HistoryQueryV1): Promise<PageV1<HistoryEntryV1>> {
    if (!isCanonicalRef(this.providerInstanceId, ref)) {
      throw conductableError('NOT_FOUND', `Session ref does not belong to ${this.providerInstanceId}`)
    }
    await this.ensureConnected()
    const client = this.client
    if (!client || client.isClosed || !this.initialized) {
      throw conductableError('UNAVAILABLE', 'Codex App Server is disconnected')
    }
    try {
      const res = await client.threadRead({ threadId: ref.nativeId, includeTurns: true })
      return mapTurnsToHistoryPage(res.thread.turns, query)
    } catch (err) {
      throw mapCodexErrorToV1(err, 'history')
    }
  }

  /** Subscribes to sequenced runtime events; returns an idempotent `Disposer`. */
  subscribe(emit: (event: RuntimeEventV1) => void): Disposer {
    this.listeners.add(emit)
    return () => { this.listeners.delete(emit) }
  }

  /** Disposes any live or initializing Codex App Server process and clears active listeners. */
  async dispose(): Promise<void> {
    this.disposeEpoch += 1
    this.initialized = false
    const active = this.client
    const initializing = this.initializingClient
    this.client = null
    this.initializingClient = null
    this.recentCreateCorrelation.clear()
    this.cancelAllInFlightServerRequests()
    this.deferredStartupRequests.clear()
    this.listeners.clear()
    if (active) await active.dispose()
    if (initializing && initializing !== active) await initializing.dispose()
  }

  private recordCreateCorrelation(
    requestId: RequestId,
    receipt: CommandReceiptV1<CreateSessionReceiptDataV1>,
  ): void {
    this.recentCreateCorrelation.set(requestId, receipt)
    if (this.recentCreateCorrelation.size > MAX_TRANSIENT_CREATE_CORRELATIONS) {
      const oldest = this.recentCreateCorrelation.keys().next().value
      if (oldest !== undefined) this.recentCreateCorrelation.delete(oldest)
    }
  }

  private async runCreate(
    input: CreateSessionInputV1,
    options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    const client = await this.requireConnectedClient()
    if (!client) {
      return this.rejected(input.requestId, conductableError('UNAVAILABLE', 'Codex App Server disconnected'))
    }
    return executeCreateSession(
      {
        providerInstanceId: this.providerInstanceId,
        generation: this.generation,
        defaultCwd: this.defaultCwd,
        sessions: this.sessions,
        now: this.now,
        recordCreateCorrelation: (id, receipt) => this.recordCreateCorrelation(id, receipt),
        observe: (s, src, conf) => this.observe(s, src, conf),
        emit: (partial) => this.emit(partial),
      },
      client,
      input,
      options,
    )
  }

  private async runExecute(
    ref: SessionRef,
    cmd: RuntimeCommandV1,
    options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1> {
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
    if (cmd.kind === 'resolveRequest') {
      await this.flushInFlightServerRequests()
    }

    return executeCodexCommand(
      {
        providerInstanceId: this.providerInstanceId,
        generation: this.generation,
        pendingRequests: this.pendingRequests,
        getSession: (nativeId) => this.sessions.get(nativeId),
        onApprovalDispatched: (res) => {
          this.unconfirmedApprovals.set(res.tracked.pending.nativeRequestId, res)
        },
        observe: (s, src, conf) => this.observe(s, src, conf),
        emit: (partial) => this.emit(partial),
        rejected: (id, err) => this.rejected(id, err),
      },
      client,
      session,
      cmd,
      options,
    )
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
      const unconfirmed = this.unconfirmedApprovals.get(nativeRequestId)
      if (unconfirmed) {
        this.unconfirmedApprovals.delete(nativeRequestId)
        this.emit({
          kind: 'request.closed',
          sessionRef: unconfirmed.tracked.pending.sessionRef,
          nativeRequestId,
          status: 'resolved',
          requestGeneration: unconfirmed.tracked.pending.generation,
        })
        this.emit({
          kind: 'command.settled',
          sessionRef: unconfirmed.tracked.pending.sessionRef,
          requestId: unconfirmed.requestId,
          outcome: 'completed',
        })
        return
      }
      const inFlight = this.inFlightServerRequests.get(nativeRequestId)
      if (inFlight) {
        inFlight.cancelled = true
        this.inFlightServerRequests.delete(nativeRequestId)
        return
      }
      if (this.deferredStartupRequests.delete(nativeRequestId)) {
        return
      }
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

    for (const [reqId, res] of Array.from(this.unconfirmedApprovals.entries())) {
      if (
        res.tracked.pending.sessionRef.nativeId === n.params.threadId &&
        res.tracked.turnId === n.params.turn.id
      ) {
        this.unconfirmedApprovals.delete(reqId)
        this.emit({
          kind: 'request.closed',
          sessionRef: res.tracked.pending.sessionRef,
          nativeRequestId: reqId,
          status: 'resolved',
          requestGeneration: res.tracked.pending.generation,
        })
        this.emit({
          kind: 'command.settled',
          sessionRef: res.tracked.pending.sessionRef,
          requestId: res.requestId,
          outcome: 'completed',
        })
      }
    }

    const session = this.sessions.get(n.params.threadId)
    if (!session) return

    if (session.execution) {
      // Preserve strict mismatch guard when a local active turn ID is known.
      if (session.activity !== 'running' || session.execution.turnId !== n.params.turn.id) return
      const execution = session.execution
      session.activity = 'idle'
      delete session.execution
      this.emit({ kind: 'turn.completed', sessionRef: session.ref, execution, outcome: mapTurnOutcome(n.params.turn.status) })
      this.emit({ kind: 'session.observed', sessionRef: session.ref, observation: this.observe(session, 'native-event', 'authoritative') })
      return
    }

    // Active session with unknown local execution (e.g., discovered active or reconciled after reconnect):
    // reconcile authoritatively via thread/read instead of leaving it stuck running.
    if (session.activity === 'running') {
      void reconcileUnknownActiveCompletion(
        this.client,
        this.generation,
        () => this.generation,
        this.providerInstanceId,
        this.sessions,
        session.ref.nativeId,
        n.params.turn.id,
        n.params.turn.status,
        (s) => this.observe(s, 'snapshot', 'authoritative'),
        (partial) => this.emit(partial),
      )
    }
  }

  private cancelAllInFlightServerRequests(): void {
    for (const entry of this.inFlightServerRequests.values()) entry.cancelled = true
    this.inFlightServerRequests.clear()
  }

  private async flushInFlightServerRequests(): Promise<void> {
    if (this.inFlightServerRequests.size === 0) return
    await Promise.allSettled(Array.from(this.inFlightServerRequests.values(), (entry) => entry.promise))
  }

  private handleServerRequest(ev: ServerRequestEnvelope): void {
    if (ev.generation !== this.generation) return
    const epoch = this.disposeEpoch
    const nativeRequestId = encodeWireRequestId(ev.request.id)
    const previous = this.inFlightServerRequests.get(nativeRequestId)
    if (previous) previous.cancelled = true

    const entry: InFlightServerRequest = {
      promise: Promise.resolve(),
      cancelled: false,
    }
    const task = mapServerRequestToPending(
      this.providerInstanceId,
      ev.generation,
      ev.request,
      this.now(),
      this.incarnationId,
    ).then(
      (tracked) => {
        if (entry.cancelled || this.inFlightServerRequests.get(nativeRequestId) !== entry) return
        this.inFlightServerRequests.delete(nativeRequestId)
        if (epoch !== this.disposeEpoch || ev.generation !== this.generation) return
        const activeClient = this.client ?? this.initializingClient
        if (!activeClient || activeClient.isClosed) return
        if (!this.initialized) {
          this.deferredStartupRequests.set(tracked.pending.nativeRequestId, tracked)
          return
        }
        this.pendingRequests.set(tracked.pending.nativeRequestId, tracked)
        this.emit({ kind: 'request.opened', sessionRef: tracked.pending.sessionRef, request: tracked.pending })
      },
      (err) => {
        if (entry.cancelled || this.inFlightServerRequests.get(nativeRequestId) !== entry) return
        this.inFlightServerRequests.delete(nativeRequestId)
        if (epoch !== this.disposeEpoch || ev.generation !== this.generation) return
        const activeClient = this.client ?? this.initializingClient
        const errName = err instanceof Error ? err.name : 'Error'
        console.error(
          `[provider-codex] rejected native request intake (digest failure): provider=${this.providerInstanceId} gen=${ev.generation} nativeRequestId=${nativeRequestId} method=${ev.request.method} error=${errName}`,
        )
        if (activeClient && !activeClient.isClosed) {
          try {
            activeClient.failServerRequest(
              ev.request.id,
              ev.generation,
              -32602,
              'Invalid approval request payload: action digest computation failed',
            )
          } catch {
            // Client closed or request already settled while digest failed.
          }
        }
      },
    )
    const trackedEntry: InFlightServerRequest = Object.assign(entry, { promise: task })
    this.inFlightServerRequests.set(nativeRequestId, trackedEntry)
  }

  private handleClientClose(closedGen: number, reason: string): void {
    if (closedGen !== this.generation) return
    this.initialized = false
    this.connectivity = 'disconnected'
    const expired = Array.from(this.pendingRequests.values())
    this.pendingRequests.clear()
    this.cancelAllInFlightServerRequests()
    this.deferredStartupRequests.clear()
    for (const [reqId, res] of this.unconfirmedApprovals.entries()) {
      this.pendingReconcileApprovals.set(reqId, res)
    }
    this.unconfirmedApprovals.clear()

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
      this.emit({
        kind: 'session.observed',
        sessionRef: session.ref,
        observation: this.observe(session, 'native-event', 'authoritative'),
      })
    }
    this.emit({ kind: 'provider.connectivity', connectivity: 'disconnected', reason })
  }

  private async ensureConnected(): Promise<void> {
    if (this.connectPromise) {
      try { await this.connectPromise } catch { /* Callers surface UNAVAILABLE cleanly. */ }
      return
    }
    if (this.client && !this.client.isClosed && this.initialized) return
    try { await this.connect() } catch { /* Callers surface UNAVAILABLE cleanly. */ }
  }

  private async requireConnectedClient(): Promise<CodexAppServerClient | null> {
    await this.ensureConnected()
    return this.client && !this.client.isClosed && this.initialized ? this.client : null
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
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Isolate failing public subscribers so connect and other subscribers remain unaffected.
      }
    }
  }
}
