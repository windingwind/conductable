/**
 * `ClaudeRuntimeProvider` implementing `RuntimeProviderV1` for Claude Code (R01, R03; spec pp.20-25).
 *
 * Pins the allocated UUID as Claude Code's `sessionId` on the first turn so `SessionRef` stays
 * stable across rediscovery and restarts; enforces generation fencing, ownership, and dispose rejection.
 */
import { randomUUID } from 'node:crypto'
import {
  conductableError,
  isNonEmptyString,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type Disposer,
  type Page,
  type RequestId,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  makeSessionRef,
  SESSION_CAPABILITIES,
  type CapabilitySet,
  type CapabilityState,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type DiscoverQueryV1,
  type ExecutionRef,
  type HistoryEntryV1,
  type HistoryQueryV1,
  type ObservationSource,
  type ProviderDescriptorV1,
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionConnectivity,
  type SessionObservation,
  type SessionRef,
  type WorkspaceRef,
} from '@conductable/api-v1/session'
import { PendingRequestGate } from '../domain/pending-requests.js'
import {
  ClaudeSessionStore,
  paginateItems,
  toSessionObservation,
  type ClaudeSessionRecord,
} from '../domain/session-store.js'
import {
  CLAUDE_PROVIDER_VERSION,
  CLAUDE_RUNTIME_VERSION,
  CLAUDE_SUPPORTED_CAPABILITIES,
  NOOP_LOGGER,
  resolveClaudeConfig,
  type ClaudeLogger,
  type ClaudeProviderConfig,
  type ClaudeRuntimeTransport,
  type ResolvedClaudeProviderConfig,
} from '../domain/types.js'
import { evaluateCapability, matchesDiscoverQuery, rejectReceipt } from './capabilities.js'
import { awaitBoundedInit, runClaudeTurn, type ProviderEventPayload } from './turn-runner.js'

/** `RuntimeProviderV1` adapter backed by Claude Agent SDK (or an injected test transport). */
export class ClaudeRuntimeProvider implements RuntimeProviderV1 {
  private readonly config: ResolvedClaudeProviderConfig
  private readonly store = new ClaudeSessionStore()
  private readonly gate = new PendingRequestGate()
  private readonly listeners = new Set<(event: RuntimeEventV1) => void>()
  private generation = 1
  private sequence = 0
  private connectivity: SessionConnectivity = 'connected'
  private disposed = false

  constructor(
    private readonly transport: ClaudeRuntimeTransport,
    config?: ClaudeProviderConfig,
    private readonly logger: ClaudeLogger = NOOP_LOGGER,
  ) {
    this.config = resolveClaudeConfig(config)
  }

  /** Returns the current monotonic provider generation (used for fencing tests and diagnostics). */
  get currentGeneration(): number {
    return this.generation
  }

  /** Returns the latest event sequence number emitted within the current generation. */
  get currentSequence(): number {
    return this.sequence
  }

  /** Returns static metadata describing this Claude Code provider instance. */
  describe(): ProviderDescriptorV1 {
    return {
      id: this.config.providerInstanceId,
      harness: 'claude',
      displayName: this.config.displayName,
      version: CLAUDE_PROVIDER_VERSION,
      runtimeVersion: CLAUDE_RUNTIME_VERSION,
      supportedCapabilities: [...CLAUDE_SUPPORTED_CAPABILITIES],
    }
  }

  /** Lists discoverable sessions matching `query` without waking cold agents. */
  async discover(query?: DiscoverQueryV1): Promise<Page<SessionObservation>> {
    if (this.transport.discoverPersisted) {
      const persisted = await this.transport.discoverPersisted(query?.workspaceRoot)
      for (const item of persisted) {
        if (!this.store.get(item.nativeId)) {
          this.seedObservedSession(item.nativeId, { rootPath: item.cwd }, item.title, {
            pending: item.pending === true,
          })
        }
      }
    }
    const items = this.store
      .values()
      .filter((r) => matchesDiscoverQuery(r, query))
      .map((r) => toSessionObservation(r, this.gate.listPending(r.ref.nativeId), this.generation, undefined))
    return paginateItems(items, query)
  }

  /** Returns an authoritative observation of `ref`; rejects with `ConductableErrorV1(NOT_FOUND)` if absent. */
  async snapshot(ref: SessionRef): Promise<SessionObservation> {
    const record = this.store.get(ref.nativeId)
    if (!record || record.ref.id !== ref.id) {
      throw conductableError('NOT_FOUND', 'Claude session not found.', {
        providerInstanceId: this.config.providerInstanceId,
        nativeId: ref.nativeId,
      })
    }
    return toSessionObservation(record, this.gate.listPending(record.ref.nativeId), this.generation, undefined)
  }

  /** Evaluates three-axis capabilities globally or for a specific session `ref`. */
  async capabilities(ref?: SessionRef): Promise<CapabilitySet> {
    const record = ref ? this.store.get(ref.nativeId) : undefined
    const capabilities: Record<string, CapabilityState> = {}
    for (const cap of SESSION_CAPABILITIES) {
      capabilities[cap] = evaluateCapability(cap, this.connectivity, this.disposed, record)
    }
    return {
      providerInstanceId: this.config.providerInstanceId,
      ...(ref ? { sessionRef: ref } : {}),
      capabilities,
      observedAt: nowIsoTimestamp(),
    }
  }

  /** Creates a managed session, persisting native identity before returning `accepted`. */
  async create(input: CreateSessionInputV1): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    if (!isNonEmptyString(input.requestId)) {
      return { requestId: input.requestId, status: 'rejected', error: conductableError('INVALID', 'requestId must be a non-empty string.') }
    }
    if (this.disposed) {
      return { requestId: input.requestId, status: 'rejected', error: conductableError('UNAVAILABLE', 'Provider has been disposed.') }
    }
    const existing = this.store.getCreateReceipt(input.requestId)
    if (existing) return existing

    const record = this.createManagedRecord(input)
    if (input.initialPrompt && isNonEmptyString(input.initialPrompt)) {
      return this.createWithInitialPrompt(record, input.requestId, input.initialPrompt)
    }
    if (this.transport.persistPendingSession) {
      try {
        await this.transport.persistPendingSession({
          nativeId: record.ref.nativeId,
          cwd: record.workspace.rootPath,
          ...(record.title !== null ? { title: record.title } : {}),
        })
      } catch {
        return { requestId: input.requestId, status: 'rejected', error: conductableError('UNAVAILABLE', 'Failed to persist native session identity.') }
      }
    }
    this.store.set(record)
    this.emitObserved(record, 'native-event')
    const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
      requestId: input.requestId,
      status: 'accepted',
      data: { sessionRef: record.ref },
    }
    this.store.setCreateReceipt(input.requestId, receipt)
    this.emit({ kind: 'command.settled', requestId: input.requestId, outcome: 'completed', sessionRef: record.ref })
    return receipt
  }

  /** Executes a side-effecting command against `ref` and returns an immediate receipt. */
  async execute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    if (!isNonEmptyString(cmd.requestId)) {
      return rejectReceipt(cmd.requestId, 'INVALID', 'requestId must be a non-empty string.')
    }
    if (this.disposed) {
      return rejectReceipt(cmd.requestId, 'UNAVAILABLE', 'Provider has been disposed.')
    }
    const cached = this.store.getCommandReceipt(cmd.requestId)
    if (cached) return cached

    const record = this.store.get(ref.nativeId)
    if (!record || record.ref.id !== ref.id) {
      return rejectReceipt(cmd.requestId, 'NOT_FOUND', 'Claude session not found.', { nativeId: ref.nativeId })
    }
    const receipt = await this.routeCommand(record, cmd)
    if (receipt.status === 'accepted') this.store.setCommandReceipt(cmd.requestId, receipt)
    return receipt
  }

  /** Subscribes to generation-fenced, strictly sequenced runtime events; returns an idempotent Disposer. */
  subscribe(emit: (event: RuntimeEventV1) => void): Disposer {
    this.listeners.add(emit)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(emit)
    }
  }

  /** Reads paginated native transcript history via the transport (falling back to local turn cache). */
  async history(ref: SessionRef, query?: HistoryQueryV1): Promise<Page<HistoryEntryV1>> {
    const record = this.store.get(ref.nativeId)
    if (!record || record.ref.id !== ref.id) {
      throw conductableError('NOT_FOUND', 'Claude session not found.', { nativeId: ref.nativeId })
    }
    const remote = await this.transport.listHistory(record.ref.nativeId, record.workspace.rootPath)
    return paginateItems(remote.length > 0 ? remote : record.localHistory, query)
  }

  /** Registers an external/discovered session as read-only (`observed`) without taking ownership. */
  seedObservedSession(
    nativeId: string,
    workspace: WorkspaceRef,
    title?: string,
    options?: { readonly pending?: boolean },
  ): SessionRef {
    const ref = makeSessionRef(this.config.providerInstanceId, asNativeSessionId(nativeId))
    this.store.set({
      ref,
      hasInitializedSdk: options?.pending !== true,
      lifecycle: 'cold',
      ownership: 'observed',
      activity: 'idle',
      connectivity: this.connectivity,
      workspace,
      title: title ?? null,
      execution: null,
      activeRequestId: null,
      activeTurn: null,
      turnCounter: 0,
      localHistory: [],
    })
    return ref
  }

  /** Fences the current generation, expires volatile live requests, and stops owned handles only. */
  reload(reason = 'provider reload'): void {
    for (const item of this.gate.expireLive()) {
      this.emit({
        kind: 'request.closed',
        sessionRef: item.sessionRef,
        nativeRequestId: item.nativeRequestId,
        status: 'expired',
        requestGeneration: item.requestGeneration,
      })
    }
    this.stopOwnedHandles()
    this.generation += 1
    this.sequence = 0
    this.emit({ kind: 'provider.resyncRequired', reason })
  }

  /** Disposes the provider: stops only `managed` handles (never `observed`) and expires live requests. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.connectivity = 'disconnected'
    this.reload('provider disposed')
    this.emit({ kind: 'provider.connectivity', connectivity: 'disconnected', reason: 'provider disposed' })
    this.listeners.clear()
  }

  private createManagedRecord(input: CreateSessionInputV1): ClaudeSessionRecord {
    const workspace = input.workspace ?? this.config.defaultWorkspace ?? { rootPath: process.cwd() }
    const ref = makeSessionRef(this.config.providerInstanceId, asNativeSessionId(randomUUID()))
    return {
      ref,
      hasInitializedSdk: false,
      lifecycle: 'live',
      ownership: 'managed',
      activity: 'idle',
      connectivity: this.connectivity,
      workspace,
      title: input.title ?? null,
      execution: null,
      activeRequestId: null,
      activeTurn: null,
      turnCounter: 0,
      localHistory: [],
    }
  }

  private async routeCommand(record: ClaudeSessionRecord, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    if (cmd.kind === 'steer') {
      return rejectReceipt(cmd.requestId, 'UNSUPPORTED', 'Claude Code does not support mid-turn steer.')
    }
    if (record.ownership === 'observed' && !(cmd.kind === 'resume' && cmd.adopt === true)) {
      return rejectReceipt(cmd.requestId, 'FORBIDDEN', 'Observed sessions are read-only; adopt explicitly first.')
    }
    switch (cmd.kind) {
      case 'resume':
        return this.handleResume(record, cmd.requestId, cmd.adopt === true)
      case 'send':
        return this.handleSend(record, cmd.requestId, cmd.content)
      case 'interrupt':
        return this.handleInterrupt(record, cmd.requestId, cmd.execution)
      case 'detach':
        return this.handleDetach(record, cmd.requestId)
      case 'resolveRequest':
        return this.handleResolveRequest(record, cmd)
    }
  }

  private handleResume(record: ClaudeSessionRecord, requestId: RequestId, adopt: boolean): CommandReceiptV1 {
    if (record.ownership === 'observed' && adopt) record.ownership = 'adopted'
    record.lifecycle = 'live'
    record.connectivity = this.connectivity
    this.emitObserved(record, 'native-event')
    this.emit({ kind: 'command.settled', requestId, outcome: 'completed', sessionRef: record.ref })
    return { requestId, status: 'accepted' }
  }

  private handleSend(record: ClaudeSessionRecord, requestId: RequestId, content: string): CommandReceiptV1 {
    if (!isNonEmptyString(content)) {
      return rejectReceipt(requestId, 'INVALID', 'send content must be a non-empty string.')
    }
    if (record.activity === 'running') {
      return rejectReceipt(requestId, 'CONFLICT', 'A turn is already running on this session.')
    }
    record.lifecycle = 'live'
    void this.dispatchTurn(record, requestId, content)
    return { requestId, status: 'accepted' }
  }

  private async handleInterrupt(
    record: ClaudeSessionRecord,
    requestId: RequestId,
    targetExecution?: ExecutionRef,
  ): Promise<CommandReceiptV1> {
    if (!record.activeTurn || !record.execution) {
      return rejectReceipt(requestId, 'UNAVAILABLE', 'No active Claude turn to interrupt.', {
        nativeId: record.ref.nativeId,
      })
    }
    if (targetExecution && targetExecution.nativeExecutionId !== record.execution.nativeExecutionId) {
      return rejectReceipt(requestId, 'CONFLICT', 'Target execution is not the active Claude turn.', {
        nativeId: record.ref.nativeId,
      })
    }
    await record.activeTurn.interrupt()
    this.emit({ kind: 'command.settled', requestId, outcome: 'completed', sessionRef: record.ref })
    return { requestId, status: 'accepted' }
  }

  private handleDetach(record: ClaudeSessionRecord, requestId: RequestId): CommandReceiptV1 {
    this.expireSessionRequests(record.ref.nativeId)
    const inFlightRequestId = record.activeRequestId
    const inFlightExecution = record.execution
    if (record.activeTurn) {
      record.activeTurn.close()
      record.activeTurn = null
    }
    record.execution = null
    record.activeRequestId = null
    record.activity = 'idle'
    record.lifecycle = 'cold'
    if (inFlightRequestId && inFlightExecution) {
      const abortErr = conductableError('UNAVAILABLE', 'Turn aborted because session was detached.', {
        nativeId: record.ref.nativeId,
      })
      this.emit({ kind: 'turn.completed', sessionRef: record.ref, execution: inFlightExecution, outcome: 'interrupted', error: abortErr })
      this.emit({
        kind: 'command.settled',
        requestId: inFlightRequestId,
        outcome: 'failed',
        execution: inFlightExecution,
        error: abortErr,
        sessionRef: record.ref,
      })
    }
    this.emitObserved(record, 'native-event')
    this.emit({ kind: 'command.settled', requestId, outcome: 'completed', sessionRef: record.ref })
    return { requestId, status: 'accepted' }
  }

  private handleResolveRequest(
    record: ClaudeSessionRecord,
    cmd: Extract<RuntimeCommandV1, { readonly kind: 'resolveRequest' }>,
  ): CommandReceiptV1 {
    const res = this.gate.resolveLive(record.ref, cmd.nativeRequestId, cmd.actionDigest, cmd.generation, cmd.decision)
    if (!res.ok) return { requestId: cmd.requestId, status: 'rejected', error: res.error }
    this.emit({
      kind: 'request.closed',
      sessionRef: res.closed.sessionRef,
      nativeRequestId: res.closed.nativeRequestId,
      status: res.closed.status,
      requestGeneration: res.closed.requestGeneration,
    })
    this.emitObserved(record, 'native-event')
    this.emit({ kind: 'command.settled', requestId: cmd.requestId, outcome: 'completed', sessionRef: record.ref })
    return { requestId: cmd.requestId, status: 'accepted' }
  }

  private async createWithInitialPrompt(
    record: ClaudeSessionRecord,
    requestId: RequestId,
    initialPrompt: string,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    this.store.set(record)
    this.emitObserved(record, 'native-event')
    const initStatus = await awaitBoundedInit(this.config.initTimeoutMs, (onInit) =>
      this.dispatchTurn(record, requestId, initialPrompt, onInit),
    )
    if (initStatus !== 'confirmed') {
      return {
        requestId,
        status: 'in-doubt',
        error: conductableError('IN_DOUBT', 'Initial Claude turn did not confirm session persistence in time.', {
          nativeId: record.ref.nativeId,
          reason: initStatus,
        }),
      }
    }
    const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
      requestId,
      status: 'accepted',
      data: { sessionRef: record.ref, ...(record.execution ? { execution: record.execution } : {}) },
    }
    this.store.setCreateReceipt(requestId, receipt)
    return receipt
  }

  private dispatchTurn(
    record: ClaudeSessionRecord,
    requestId: RequestId,
    prompt: string,
    onInit?: () => void,
  ): Promise<void> {
    return runClaudeTurn(
      {
        providerInstanceId: this.config.providerInstanceId,
        generation: this.generation,
        transport: this.transport,
        gate: this.gate,
        logger: this.logger,
        isCurrentTurn: (rec, turnGen, execution) => this.isCurrentTurn(rec, turnGen, execution),
        emit: (payload, source) => this.emit(payload, source),
        emitObserved: (rec, source) => this.emitObserved(rec, source),
        expireSessionRequests: (nativeId) => this.expireSessionRequests(nativeId),
        onInitConfirmed: (rec) => {
          onInit?.()
          void this.transport.clearPendingSession?.(rec.ref.nativeId).catch(() => undefined)
        },
      },
      record,
      requestId,
      prompt,
    )
  }

  private isCurrentTurn(record: ClaudeSessionRecord, turnGen: number, execution: ExecutionRef): boolean {
    return !this.disposed && this.generation === turnGen && record.execution === execution
  }

  private stopOwnedHandles(): void {
    for (const record of this.store.values()) {
      if (record.ownership === 'observed') continue
      if (record.activeTurn) {
        record.activeTurn.close()
        record.activeTurn = null
      }
      record.execution = null
      record.activeRequestId = null
      record.activity = 'idle'
      if (record.ownership === 'managed') {
        record.lifecycle = 'cold'
      }
    }
  }

  private expireSessionRequests(nativeId: string): void {
    for (const item of this.gate.expireLive(nativeId)) {
      this.emit({
        kind: 'request.closed',
        sessionRef: item.sessionRef,
        nativeRequestId: item.nativeRequestId,
        status: 'expired',
        requestGeneration: item.requestGeneration,
      })
    }
  }

  private emitObserved(record: ClaudeSessionRecord, source: ObservationSource): void {
    const seq = this.sequence + 1
    const observation = toSessionObservation(
      record,
      this.gate.listPending(record.ref.nativeId),
      this.generation,
      seq,
      source,
      source === 'hook' ? 'low' : 'authoritative',
    )
    this.emit({ kind: 'session.observed', observation, sessionRef: record.ref }, source)
  }

  private emit(payload: ProviderEventPayload, source: ObservationSource = 'native-event'): void {
    this.sequence += 1
    const event = {
      providerInstanceId: this.config.providerInstanceId,
      generation: this.generation,
      sequence: this.sequence,
      occurredAt: nowIsoTimestamp(),
      source,
      confidence: source === 'hook' ? 'low' : 'authoritative',
      ...payload,
    } as RuntimeEventV1
    for (const listener of Array.from(this.listeners)) listener(event)
  }
}
