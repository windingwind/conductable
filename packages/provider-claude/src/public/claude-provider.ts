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
  toConductableError,
  type CommandReceiptV1,
  type Disposer,
  type PageV1,
  type RequestId,
} from '@conductable/api-v1/common'
import {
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
  type OwnedSessionV1,
  type PendingRequest,
  type ProviderDescriptorV1,
  type ProviderDispatchOptionsV1,
  type ResolvedToolAttachmentV1,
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
  reconcileRequestKey,
  runRestartReconcile,
  type ClaudeRestartReconcileInput,
  type ClaudeRestartReconcileReport,
} from '../domain/restart-reconcile.js'
import {
  applyRestoredOwnership,
  ClaudeSessionStore,
  makeSessionRecord,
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
  type PersistedClaudeSession,
  type ResolvedClaudeProviderConfig,
} from '../domain/types.js'
import { evaluateCapability, matchesDiscoverQuery, rejectReceipt } from './capabilities.js'
import { routeClaudeCommand } from './command-router.js'
import { awaitBoundedInit, runClaudeTurn, type ProviderEventPayload } from './turn-runner.js'

/** `RuntimeProviderV1` adapter backed by Claude Agent SDK (or an injected test transport). */
export class ClaudeRuntimeProvider implements RuntimeProviderV1 {
  private readonly config: ResolvedClaudeProviderConfig
  private readonly store = new ClaudeSessionStore()
  private readonly gate = new PendingRequestGate()
  private readonly pendingReconcileRequests = new Map<string, PendingRequest>()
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
  async discover(query?: DiscoverQueryV1): Promise<PageV1<SessionObservation>> {
    if (this.transport.discoverPersisted) {
      let persisted
      try {
        persisted = await this.transport.discoverPersisted(query?.workspaceRoot)
      } catch (err) {
        throw toConductableError(err)
      }
      for (const item of persisted) {
        const existing = this.store.get(item.nativeId)
        if (!existing) {
          this.seedObservedSession(item.nativeId, { rootPath: item.cwd }, item.title, {
            pending: item.pending === true,
          })
        } else if (item.pending === false && !existing.hasInitializedSdk) {
          existing.hasInitializedSdk = true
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
  async create(
    input: CreateSessionInputV1,
    options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    if (!isNonEmptyString(input.requestId)) {
      return { requestId: input.requestId, status: 'rejected', error: conductableError('INVALID', 'requestId must be a non-empty string.') }
    }
    if (this.disposed) {
      return { requestId: input.requestId, status: 'rejected', error: conductableError('UNAVAILABLE', 'Provider has been disposed.') }
    }
    const existing = this.store.getCreateCorrelation(input.requestId)
    if (existing) return existing

    const record = this.createManagedRecord(input)
    if (input.initialPrompt && isNonEmptyString(input.initialPrompt)) {
      return this.createWithInitialPrompt(record, input.requestId, input.initialPrompt, options?.toolAttachment)
    }
    if (!this.transport.persistPendingSession) {
      return {
        requestId: input.requestId,
        status: 'rejected',
        error: conductableError('UNAVAILABLE', 'Provider transport cannot persist pre-turn session identity.'),
      }
    }
    try {
      await this.transport.persistPendingSession({
        nativeId: record.ref.nativeId,
        cwd: record.workspace.rootPath,
        ...(record.title !== null ? { title: record.title } : {}),
      })
    } catch {
      this.warnSafely('claude-provider persistPendingSession failed', { nativeId: record.ref.nativeId })
      return { requestId: input.requestId, status: 'rejected', error: conductableError('UNAVAILABLE', 'Failed to persist native session identity.') }
    }
    this.store.set(record)
    this.emitObserved(record, 'native-event')
    const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
      requestId: input.requestId,
      status: 'accepted',
      data: { sessionRef: record.ref, nativeState: 'reserved' },
    }
    this.store.setCreateCorrelation(input.requestId, receipt)
    this.emit({ kind: 'command.settled', requestId: input.requestId, outcome: 'completed', sessionRef: record.ref })
    return receipt
  }

  /** Executes a side-effecting command against `ref` and returns an immediate receipt. */
  async execute(
    ref: SessionRef,
    cmd: RuntimeCommandV1,
    options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1> {
    if (!isNonEmptyString(cmd.requestId)) {
      return rejectReceipt(cmd.requestId, 'INVALID', 'requestId must be a non-empty string.')
    }
    if (this.disposed) {
      return rejectReceipt(cmd.requestId, 'UNAVAILABLE', 'Provider has been disposed.')
    }
    const cached = this.store.getCommandCorrelation(cmd.requestId)
    if (cached) return cached

    const record = this.store.get(ref.nativeId)
    if (!record || record.ref.id !== ref.id) {
      return rejectReceipt(cmd.requestId, 'NOT_FOUND', 'Claude session not found.', { nativeId: ref.nativeId })
    }
    const receipt = await routeClaudeCommand(
      {
        connectivity: this.connectivity,
        gate: this.gate,
        initTimeoutMs: this.config.initTimeoutMs,
        emit: (payload, source) => this.emit(payload, source),
        emitObserved: (rec, source) => this.emitObserved(rec, source),
        expireSessionRequests: (nativeId) => this.expireSessionRequests(nativeId),
        dispatchTurn: (rec, reqId, prompt, onInit, att) => this.dispatchTurn(rec, reqId, prompt, onInit, att),
      },
      record,
      cmd,
      options?.toolAttachment,
    )
    if (receipt.status === 'accepted') this.store.setCommandCorrelation(cmd.requestId, receipt)
    return receipt
  }

  /** Restores persisted session ownership (including `reserved` sessions) after re-registration. */
  async restoreOwnership(owned: readonly OwnedSessionV1[]): Promise<void> {
    if (this.disposed) {
      throw conductableError('UNAVAILABLE', 'Provider has been disposed.')
    }
    if (owned.length === 0) return

    const persistedById = new Map<string, PersistedClaudeSession>()
    const needsDiskReconcile = owned.some((o) => !this.store.get(o.nativeId) || o.nativeState === 'reserved')
    if (this.transport.discoverPersisted && needsDiskReconcile) {
      try {
        for (const item of await this.transport.discoverPersisted()) {
          persistedById.set(item.nativeId, item)
        }
      } catch (err) {
        throw toConductableError(err)
      }
    }
    const fallbackWorkspace = this.config.defaultWorkspace ?? { rootPath: process.cwd() }
    applyRestoredOwnership(
      this.store,
      owned,
      persistedById,
      this.config.providerInstanceId,
      this.connectivity,
      fallbackWorkspace,
    )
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
  async history(ref: SessionRef, query?: HistoryQueryV1): Promise<PageV1<HistoryEntryV1>> {
    const record = this.store.get(ref.nativeId)
    if (!record || record.ref.id !== ref.id) {
      throw conductableError('NOT_FOUND', 'Claude session not found.', { nativeId: ref.nativeId })
    }
    let remote: readonly HistoryEntryV1[]
    try {
      remote = await this.transport.listHistory(record.ref.nativeId, record.workspace.rootPath)
    } catch (err) {
      throw toConductableError(err)
    }
    return paginateItems(remote.length > 0 ? remote : record.localHistory, query)
  }

  /** Registers an external/discovered session as read-only (`observed`) without taking ownership. */
  seedObservedSession(
    nativeId: string,
    workspace: WorkspaceRef,
    title?: string,
    options?: { readonly pending?: boolean },
  ): SessionRef {
    const record = makeSessionRecord({
      providerInstanceId: this.config.providerInstanceId,
      nativeId,
      workspace,
      ownership: 'observed',
      lifecycle: 'cold',
      connectivity: this.connectivity,
      hasInitializedSdk: options?.pending !== true,
      title: title ?? null,
    })
    this.store.set(record)
    return record.ref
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

  /** Executes spec p.32 restart reconcile: fence -> transcript snapshot -> pending canUseTool reconcile. */
  async reconcileAfterRestart(input?: ClaudeRestartReconcileInput): Promise<ClaudeRestartReconcileReport> {
    if (this.disposed) throw conductableError('UNAVAILABLE', 'Provider has been disposed.')
    return runRestartReconcile(
      {
        fenceForRestart: (reason) => {
          for (const req of this.gate.listPending()) this.pendingReconcileRequests.set(reconcileRequestKey(req), req)
          this.gate.expireLive()
          this.stopOwnedHandles()
          this.generation += 1
          const fencedGeneration = this.generation
          this.sequence = 0
          this.emit({ kind: 'provider.resyncRequired', reason })
          return fencedGeneration
        },
        isCurrentGeneration: (gen) => !this.disposed && this.generation === gen,
        discoverRecords: async (fencedGen, workspaceRoot) => {
          if (this.transport.discoverPersisted) {
            let persisted: readonly PersistedClaudeSession[]
            try {
              persisted = await this.transport.discoverPersisted(workspaceRoot)
            } catch (err) {
              throw toConductableError(err)
            }
            if (this.disposed || this.generation !== fencedGen) return []
            for (const item of persisted) {
              const existing = this.store.get(item.nativeId)
              if (!existing) {
                this.seedObservedSession(item.nativeId, { rootPath: item.cwd }, item.title, {
                  pending: item.pending === true,
                })
              } else if (item.pending === false && !existing.hasInitializedSdk) {
                existing.hasInitializedSdk = true
              }
            }
          }
          return this.store.values().filter((r) => !workspaceRoot || r.workspace.rootPath === workspaceRoot)
        },
        readNativeTranscript: async (record) => {
          try {
            return { readable: true, entries: await this.transport.listHistory(record.ref.nativeId, record.workspace.rootPath) }
          } catch {
            this.warnSafely('claude-provider reconcile transcript read failed', { nativeId: record.ref.nativeId })
            return { readable: false, entries: [] }
          }
        },
        emitSnapshotObservation: (record) => this.emitObserved(record, 'snapshot'),
        getPendingInvalidatedRequests: () => [...this.pendingReconcileRequests.values()],
        markReconciled: (req) => {
          this.pendingReconcileRequests.delete(reconcileRequestKey(req))
        },
        findLivePending: (nativeRequestId) =>
          this.gate.listPending().find((req) => req.nativeRequestId === nativeRequestId),
        emitRequestClosed: (sessionRef, nativeRequestId, requestGeneration, status) =>
          this.emit({ kind: 'request.closed', sessionRef, nativeRequestId, requestGeneration, status }),
      },
      input,
    )
  }

  /** Disposes the provider: stops only `managed` handles (never `observed`) and expires live requests. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.connectivity = 'disconnected'
    this.reload('provider disposed')
    this.emit({ kind: 'provider.connectivity', connectivity: 'disconnected', reason: 'provider disposed' })
    this.listeners.clear()
    this.pendingReconcileRequests.clear()
    this.store.clearCorrelations()
  }

  private createManagedRecord(input: CreateSessionInputV1): ClaudeSessionRecord {
    const workspace = input.workspace ?? this.config.defaultWorkspace ?? { rootPath: process.cwd() }
    return makeSessionRecord({
      providerInstanceId: this.config.providerInstanceId,
      nativeId: randomUUID(),
      workspace,
      ownership: 'managed',
      lifecycle: 'live',
      connectivity: this.connectivity,
      hasInitializedSdk: false,
      title: input.title ?? null,
    })
  }

  private async createWithInitialPrompt(
    record: ClaudeSessionRecord,
    requestId: RequestId,
    initialPrompt: string,
    toolAttachment?: ResolvedToolAttachmentV1,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    this.store.set(record)
    this.emitObserved(record, 'native-event')
    const initStatus = await awaitBoundedInit(this.config.initTimeoutMs, (onInit) =>
      this.dispatchTurn(record, requestId, initialPrompt, onInit, toolAttachment),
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
      data: {
        sessionRef: record.ref,
        nativeState: 'created',
        ...(record.execution ? { execution: record.execution } : {}),
      },
    }
    this.store.setCreateCorrelation(requestId, receipt)
    return receipt
  }

  private dispatchTurn(
    record: ClaudeSessionRecord,
    requestId: RequestId,
    prompt: string,
    onInit?: () => void,
    toolAttachment?: ResolvedToolAttachmentV1,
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
          void this.transport.clearPendingSession?.(rec.ref.nativeId).catch(() => {
            this.warnSafely('claude-provider clearPendingSession failed', { nativeId: rec.ref.nativeId })
          })
        },
      },
      record,
      requestId,
      prompt,
      toolAttachment,
      Boolean(onInit),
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
      record.activeTurnInitialized = false
      record.resolveActiveTurnInit?.(false)
      record.activeTurnInitPromise = null
      record.resolveActiveTurnInit = null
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

  private warnSafely(message: string, detail?: Readonly<Record<string, unknown>>): void {
    try {
      this.logger.warn(message, detail)
    } catch {
      // Best-effort diagnostic logging must never alter fallback control flow.
    }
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
