/**
 * Native DSH `RuntimeProviderV1` implementation over documented DSH host services (R01, R03, R05).
 *
 * Manages native session identity (`nativeId` = DSH `SessionId`), managed/adopted/observed
 * ownership, request-idempotent command execution (including in-flight dedupe), cold history +
 * cursor pagination, lifetime-safe handle cleanup, and UUID/digest-bound volatile requests.
 */
import {
  conductableError,
  nowIsoTimestamp,
  toConductableError,
  type CommandReceiptV1,
  type Disposer,
  type PageV1,
  type RequestId,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  validateCreateSessionInput,
  validateRuntimeCommand,
  type CapabilitySet,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type DiscoverQueryV1,
  type HistoryEntryV1,
  type HistoryQueryV1,
  type NativeSessionState,
  type OwnedSessionV1,
  type ProviderDescriptorV1,
  type ProviderDispatchOptionsV1,
  type ProviderInstanceId,
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionObservation,
  type SessionRef,
} from '@conductable/api-v1/session'
import { mapDshHistoryEntry, resolveTurnOutcome } from '../domain/action-digest.js'
import { PendingRequestTracker } from '../domain/pending-requests.js'
import type {
  DshAgent,
  DshAgentHandle,
  DshHostPort,
  DshSessionEvent,
  DshPersistedSnapshot,
} from '../infra/dsh-host-port.js'
import { buildDshCapabilities, SUPPORTED_DSH_CAPABILITIES } from './dsh-capabilities.js'
import {
  makeAcceptedReceipt,
  makeDshUserMessage,
  makeRejectedReceipt,
  matchesDiscoverQuery,
  paginateItems,
  projectColdObservation,
  projectLiveObservation,
} from './dsh-observations.js'

/** Configuration options for constructing a `DshRuntimeProvider`. */
export interface DshRuntimeProviderOptions {
  /** Stable provider instance identifier; defaults to `'dsh:local'`. */
  readonly providerInstanceId?: ProviderInstanceId
  /** Reported adapter version; defaults to `'0.0.0'`. */
  readonly version?: string
  /** Optional underlying DSH host runtime version (e.g. `'0.4.1-alpha.1'`). */
  readonly runtimeVersion?: string
  /** Optional default LLM provider route passed to `agents.create` / `resume`. */
  readonly defaultLlmProvider?: string
  /** Optional default LLM model id passed to `agents.create` / `resume`. */
  readonly defaultLlmModel?: string
  /** Optional bounded wait (ms) for an observable turn start after `followup()`; defaults to 5000. */
  readonly turnStartTimeoutMs?: number
}

interface OwnedHandleRecord {
  readonly ownership: 'managed' | 'adopted'
  readonly agent: DshAgent
  /** Present when this provider created or resumed the agent; absent for non-owning live adoption. */
  readonly handle?: DshAgentHandle
  readonly cwd?: string
  readonly title?: string
}

type RuntimeEventBody = RuntimeEventV1 extends infer E
  ? E extends RuntimeEventV1
    ? Omit<E, 'providerInstanceId' | 'generation' | 'sequence' | 'occurredAt'>
    : never
  : never

interface RestoredOwnershipRecord {
  readonly ownership: 'managed' | 'adopted'
  readonly nativeState: NativeSessionState
}

interface ActiveSendRecord {
  readonly requestId: RequestId
  readonly sessionRef: SessionRef
  aborted: boolean
  settled: boolean
}

function hasObservableTurnProgress(
  events: readonly DshSessionEvent[],
  baselineSeq: number,
  messageId: string,
): boolean {
  let sawMessage = false
  for (const ev of events) {
    if (ev.seq <= baselineSeq) continue
    if (ev.type === 'turn/start') return true
    if (ev.type === 'user/message') {
      const data = ev.data as { id?: unknown; message?: { id?: unknown } } | undefined
      const id = typeof data?.id === 'string' ? data.id : typeof data?.message?.id === 'string' ? data.message.id : null
      if (id === messageId) sawMessage = true
    }
    if (sawMessage && ev.type === 'turn/end') return true
  }
  return false
}

/** Implements `RuntimeProviderV1` directly over DSH's native Cordis services. */
export class DshRuntimeProvider implements RuntimeProviderV1 {
  private readonly providerId: ProviderInstanceId
  private readonly version: string
  private readonly runtimeVersion: string | undefined
  private readonly defaultLlmProvider: string | undefined
  private readonly defaultLlmModel: string | undefined
  private readonly turnStartTimeoutMs: number
  private readonly owned = new Map<string, OwnedHandleRecord>()
  /** Ownership restored by the session service (and detached managed sessions), keyed by nativeId. */
  private readonly restoredOwnership = new Map<string, RestoredOwnershipRecord>()
  private readonly pending = new PendingRequestTracker()
  /** Tracks async `openApproval`/`openQuestion` digest computations so `snapshot`/`discover` never observe a half-open window. */
  private readonly openingRequests = new Set<Promise<unknown>>()
  private readonly listeners = new Set<(event: RuntimeEventV1) => void>()
  /** Transient correlation cache for create dispatches (business ledger lives in SessionService). */
  private readonly createCorrelation = new Map<string, CommandReceiptV1<CreateSessionReceiptDataV1>>()
  private readonly inFlightCreate = new Map<string, Promise<CommandReceiptV1<CreateSessionReceiptDataV1>>>()
  private readonly inFlightExec = new Map<string, Promise<CommandReceiptV1>>()
  /** Shared per-nativeId resume acquisition so concurrent resumes never race or lose the owning handle. */
  private readonly inFlightResume = new Map<string, Promise<CommandReceiptV1>>()
  /** Unsettled in-flight `send` commands keyed by native session id (spec p.32 crash/detach IN_DOUBT). */
  private readonly activeSends = new Map<string, Set<ActiveSendRecord>>()
  private readonly hostSubscriptions: Disposer[] = []
  private readonly turnActivityWaiters = new Map<string, Set<() => void>>()
  private generation = 1
  private sequence = 0
  private disposed = false

  constructor(
    private readonly port: DshHostPort,
    options: DshRuntimeProviderOptions = {},
  ) {
    this.providerId = options.providerInstanceId ?? asProviderInstanceId('dsh:local')
    this.version = options.version ?? '0.0.0'
    this.runtimeVersion = options.runtimeVersion
    this.defaultLlmProvider = options.defaultLlmProvider
    this.defaultLlmModel = options.defaultLlmModel
    this.turnStartTimeoutMs = options.turnStartTimeoutMs ?? 5_000
    this.bindHostEvents()
  }

  /** Returns static metadata describing this native DSH provider instance. */
  describe(): ProviderDescriptorV1 {
    return {
      id: this.providerId,
      harness: 'dsh',
      displayName: 'DeepSeek Harness (Native)',
      version: this.version,
      ...(this.runtimeVersion !== undefined ? { runtimeVersion: this.runtimeVersion } : {}),
      supportedCapabilities: SUPPORTED_DSH_CAPABILITIES,
    }
  }

  /** Evaluates global or per-session three-axis capabilities. */
  async capabilities(ref?: SessionRef): Promise<CapabilitySet> {
    if (!ref) {
      return buildDshCapabilities({ providerInstanceId: this.providerId, disposed: this.disposed })
    }
    const snap = await this.snapshot(ref)
    return buildDshCapabilities({
      providerInstanceId: this.providerId,
      disposed: this.disposed,
      sessionRef: ref,
      lifecycle: snap.lifecycle,
      ownership: snap.ownership,
    })
  }

  /** Lists live, persisted, and restored-reserved DSH sessions without waking cold agents. */
  async discover(query?: DiscoverQueryV1): Promise<PageV1<SessionObservation>> {
    try {
      if (this.openingRequests.size > 0) await Promise.allSettled(this.openingRequests)
      const byId = new Map<string, SessionObservation>()
      const persisted = await this.port.listPersistedSessions()
      for (const snap of persisted) {
        const restored = this.restoredOwnership.get(snap.id)
        if (restored && restored.nativeState === 'reserved') {
          this.restoredOwnership.set(snap.id, { ownership: restored.ownership, nativeState: 'created' })
        }
        byId.set(snap.id, projectColdObservation({
          providerId: this.providerId,
          generation: this.generation,
          disposed: this.disposed,
          snapshot: snap,
          ...(restored ? { ownership: restored.ownership, nativeState: 'created' } : {}),
        }))
      }
      for (const [nativeId, restored] of this.restoredOwnership.entries()) {
        if (restored.nativeState === 'reserved' && !byId.has(nativeId)) {
          byId.set(nativeId, projectColdObservation({
            providerId: this.providerId,
            generation: this.generation,
            disposed: this.disposed,
            snapshot: { id: nativeId },
            ownership: restored.ownership,
            nativeState: 'reserved',
          }))
        }
      }
      for (const agent of this.port.listLiveAgents()) {
        const restored = this.restoredOwnership.get(agent.id)
        if (restored && restored.nativeState === 'reserved') {
          this.restoredOwnership.set(agent.id, { ownership: restored.ownership, nativeState: 'created' })
        }
        const persistedMeta = persisted.find((p) => p.id === agent.id)
        byId.set(agent.id, this.observeLive(agent, persistedMeta))
      }
      const filtered = Array.from(byId.values()).filter((obs) => matchesDiscoverQuery(obs, query))
      return paginateItems(filtered, query)
    } catch (err) {
      throw toConductableError(err)
    }
  }

  /** Returns an authoritative observation of `ref`; rejects with `ConductableErrorV1(NOT_FOUND)` if absent. */
  async snapshot(ref: SessionRef): Promise<SessionObservation> {
    if (ref.providerInstanceId !== this.providerId) {
      throw conductableError('NOT_FOUND', `Session "${ref.nativeId}" does not belong to "${this.providerId}"`)
    }
    try {
      if (this.openingRequests.size > 0) await Promise.allSettled(this.openingRequests)
      const live = this.port.getLiveAgent(ref.nativeId)
      const persisted = await this.port.statPersistedSession(ref.nativeId)
      const restored = this.restoredOwnership.get(ref.nativeId)
      if ((live || persisted) && restored && restored.nativeState === 'reserved') {
        this.restoredOwnership.set(ref.nativeId, { ownership: restored.ownership, nativeState: 'created' })
      }
      if (live) return this.observeLive(live, persisted)
      if (persisted) {
        return projectColdObservation({
          providerId: this.providerId,
          generation: this.generation,
          disposed: this.disposed,
          snapshot: persisted,
          ...(restored ? { ownership: restored.ownership, nativeState: 'created' } : {}),
        })
      }
      if (restored && restored.nativeState === 'reserved') {
        return projectColdObservation({
          providerId: this.providerId,
          generation: this.generation,
          disposed: this.disposed,
          snapshot: { id: ref.nativeId },
          ownership: restored.ownership,
          nativeState: 'reserved',
        })
      }
    } catch (err) {
      throw toConductableError(err)
    }
    throw conductableError('NOT_FOUND', `Native DSH session "${ref.nativeId}" not found`)
  }

  /**
   * Restores persisted managed/adopted/reserved ownership after re-registration and before
   * reconciliation (M15, directive §4) so restarted sessions are not downgraded to `observed`.
   */
  async restoreOwnership(owned: readonly OwnedSessionV1[]): Promise<void> {
    if (this.disposed) throw conductableError('UNAVAILABLE', 'DSH provider is disposed')
    try {
      this.restoredOwnership.clear()
      for (const entry of owned) {
        this.restoredOwnership.set(entry.nativeId, {
          ownership: entry.ownership,
          nativeState: entry.nativeState,
        })
        const existingOwned = this.owned.get(entry.nativeId)
        if (existingOwned) {
          this.owned.set(entry.nativeId, { ...existingOwned, ownership: entry.ownership })
          continue
        }
        const live = this.port.getLiveAgent(entry.nativeId)
        if (live && !this.inFlightResume.has(entry.nativeId)) {
          this.owned.set(entry.nativeId, { ownership: entry.ownership, agent: live })
        }
      }
    } catch (err) {
      throw toConductableError(err)
    }
  }

  /** Creates a managed DSH session, flushes native identity durably, and reports `nativeState: 'created'`. */
  async create(
    input: CreateSessionInputV1,
    _options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    const validated = validateCreateSessionInput(input)
    if (!validated.ok) {
      const reqId = (input as { requestId?: RequestId } | undefined)?.requestId ?? ('' as RequestId)
      return { requestId: reqId, status: 'rejected', error: validated.error }
    }
    const existing = this.createCorrelation.get(validated.value.requestId)
    if (existing) return existing
    const pendingCreate = this.inFlightCreate.get(validated.value.requestId)
    if (pendingCreate) return await pendingCreate
    if (this.disposed) return makeRejectedReceipt(validated.value.requestId, 'UNAVAILABLE', 'DSH provider is disposed')

    const promise = this.performCreate(validated.value)
    this.inFlightCreate.set(validated.value.requestId, promise)
    try {
      return await promise
    } finally {
      this.inFlightCreate.delete(validated.value.requestId)
    }
  }

  /** Executes a validated command against `ref`, using `cmd.requestId` as a correlation key. */
  async execute(
    ref: SessionRef,
    cmd: RuntimeCommandV1,
    _options?: ProviderDispatchOptionsV1,
  ): Promise<CommandReceiptV1> {
    const validated = validateRuntimeCommand(cmd)
    if (!validated.ok) {
      const reqId = (cmd as { requestId?: RequestId } | undefined)?.requestId ?? ('' as RequestId)
      return { requestId: reqId, status: 'rejected', error: validated.error }
    }
    const inFlight = this.inFlightExec.get(validated.value.requestId)
    if (inFlight) return await inFlight
    if (this.disposed) return makeRejectedReceipt(validated.value.requestId, 'UNAVAILABLE', 'DSH provider is disposed')

    const promise = this.dispatchCommand(ref, validated.value)
    this.inFlightExec.set(validated.value.requestId, promise)
    try {
      return await promise
    } finally {
      this.inFlightExec.delete(validated.value.requestId)
    }
  }

  /** Reads durable transcript history for live or cold sessions with `cursor`/`limit` pagination. */
  async history(ref: SessionRef, query?: HistoryQueryV1): Promise<PageV1<HistoryEntryV1>> {
    await this.snapshot(ref)
    try {
      if (this.openingRequests.size > 0) await Promise.allSettled(this.openingRequests)
      const live = this.port.getLiveAgent(ref.nativeId)
      const rawEvents = live
        ? live.session.snapshotEvents()
        : await this.port.readPersistedEvents(ref.nativeId)
      const entries = rawEvents
        .map(mapDshHistoryEntry)
        .filter((item): item is HistoryEntryV1 => item !== undefined)
      return paginateItems(entries, query)
    } catch (err) {
      throw toConductableError(err)
    }
  }

  /** Subscribes to sequenced, generation-fenced runtime events; returns an idempotent `Disposer`. */
  subscribe(emit: (event: RuntimeEventV1) => void): Disposer {
    this.listeners.add(emit)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.listeners.delete(emit)
    }
  }

  /** Fences generation, expires volatile pending requests, and disposes ONLY owned handles. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const prevGen = this.generation
    this.generation += 1
    this.sequence = 0

    for (const unsub of this.hostSubscriptions.splice(0)) unsub()
    for (const closed of this.pending.expireAll()) {
      this.emitRequestClosed(closed.sessionRef, closed.nativeRequestId, 'expired', prevGen)
    }
    this.settleActiveSendsInDoubt(undefined, 'DSH provider disposed while turn was in flight')
    for (const [id, rec] of Array.from(this.owned.entries())) {
      this.owned.delete(id)
      if (rec.handle) await rec.handle.dispose()
    }
    this.createCorrelation.clear()
    this.listeners.clear()
  }

  private async performCreate(
    input: CreateSessionInputV1,
  ): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    let handle: DshAgentHandle
    try {
      handle = await this.port.createAgent({
        ...(input.workspace?.rootPath ? { cwd: input.workspace.rootPath } : {}),
        ...(this.defaultLlmProvider ? { provider: this.defaultLlmProvider } : {}),
        ...(this.defaultLlmModel ? { model: this.defaultLlmModel } : {}),
      })
    } catch (err) {
      throw toConductableError(err)
    }
    let registered = false
    try {
      if (this.disposed) return makeRejectedReceipt(input.requestId, 'UNAVAILABLE', 'DSH provider disposed during create')
      await this.port.flushSession(handle.agent.session)
      if (this.disposed) return makeRejectedReceipt(input.requestId, 'UNAVAILABLE', 'DSH provider disposed during flush')
      const ref = makeSessionRef(this.providerId, asNativeSessionId(handle.agent.id))
      this.owned.set(handle.agent.id, {
        ownership: 'managed',
        agent: handle.agent,
        handle,
        ...(input.workspace?.rootPath ? { cwd: input.workspace.rootPath } : {}),
        ...(input.title ? { title: input.title } : {}),
      })
      this.restoredOwnership.set(handle.agent.id, { ownership: 'managed', nativeState: 'created' })
      registered = true
      const receipt = makeAcceptedReceipt<CreateSessionReceiptDataV1>(input.requestId, {
        sessionRef: ref,
        nativeState: 'created',
      })
      this.createCorrelation.set(input.requestId, receipt)
      this.emitObserved(this.observeLive(handle.agent))
      if (input.initialPrompt) {
        handle.agent.followup(makeDshUserMessage(`${input.requestId}-init`, input.initialPrompt))
      }
      this.emitSettled(input.requestId, ref, 'completed')
      return receipt
    } catch (err) {
      throw toConductableError(err)
    } finally {
      if (!registered) await handle.dispose()
    }
  }

  private async dispatchCommand(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    let obs: SessionObservation
    try {
      obs = await this.snapshot(ref)
    } catch {
      return makeRejectedReceipt(cmd.requestId, 'NOT_FOUND', `Session "${ref.nativeId}" not found`)
    }
    if (this.disposed) {
      return makeRejectedReceipt(cmd.requestId, 'UNAVAILABLE', 'DSH provider is disposed')
    }
    if (cmd.kind === 'resume') return await this.handleResume(ref, obs, cmd.requestId, cmd.adopt === true)
    if (obs.ownership === 'observed') {
      return makeRejectedReceipt(cmd.requestId, 'FORBIDDEN', 'Observed DSH session is read-only; adopt before mutating')
    }
    if (cmd.kind === 'resolveRequest') return this.handleResolveRequest(ref, cmd)
    const live = this.port.getLiveAgent(ref.nativeId)
    if (!live) {
      return makeRejectedReceipt(cmd.requestId, 'UNAVAILABLE', 'Cold DSH session must be resumed before execution')
    }
    if (cmd.kind === 'send') return this.handleSend(ref, live, cmd.requestId, cmd.content)
    if (cmd.kind === 'steer') {
      live.steer(makeDshUserMessage(cmd.requestId, cmd.content))
      this.emitSettled(cmd.requestId, ref, 'completed')
      return makeAcceptedReceipt(cmd.requestId)
    }
    if (cmd.kind === 'interrupt') {
      const sends = this.activeSends.get(ref.nativeId)
      if (sends) {
        for (const send of sends) send.aborted = true
      }
      live.cancel({ kind: 'user' })
      this.notifyTurnActivity(ref.nativeId)
      this.emitSettled(cmd.requestId, ref, 'completed')
      return makeAcceptedReceipt(cmd.requestId)
    }
    return await this.handleDetach(ref, cmd.requestId)
  }

  private async handleResume(
    ref: SessionRef,
    obs: SessionObservation,
    requestId: RequestId,
    adopt: boolean,
  ): Promise<CommandReceiptV1> {
    const restored = this.restoredOwnership.get(ref.nativeId)
    if (obs.ownership === 'observed' && !restored && !adopt) {
      return makeRejectedReceipt(requestId, 'CONFLICT', 'Observed session requires explicit adopt=true before resuming')
    }
    if (this.owned.has(ref.nativeId)) {
      this.emitSettled(requestId, ref, 'completed')
      return makeAcceptedReceipt(requestId)
    }
    const pendingResume = this.inFlightResume.get(ref.nativeId)
    if (pendingResume) {
      const shared = await pendingResume
      if (this.disposed) return makeRejectedReceipt(requestId, 'UNAVAILABLE', 'DSH provider disposed during resume')
      if (shared.status === 'accepted') {
        this.emitSettled(requestId, ref, 'completed')
        return makeAcceptedReceipt(requestId)
      }
      if (shared.status === 'in-doubt') {
        this.emitSettled(requestId, ref, 'in-doubt', shared.error)
      }
      return { ...shared, requestId }
    }
    const targetOwnership: 'managed' | 'adopted' = restored?.ownership ?? (adopt ? 'adopted' : 'managed')
    const promise = this.performResume(ref, requestId, targetOwnership, restored)
    this.inFlightResume.set(ref.nativeId, promise)
    try {
      return await promise
    } finally {
      this.inFlightResume.delete(ref.nativeId)
    }
  }

  private async performResume(
    ref: SessionRef,
    requestId: RequestId,
    targetOwnership: 'managed' | 'adopted',
    restored: RestoredOwnershipRecord | undefined,
  ): Promise<CommandReceiptV1> {
    const existingLive = this.port.getLiveAgent(ref.nativeId)
    if (existingLive) {
      return this.attachExistingLive(ref, existingLive, requestId, targetOwnership)
    }
    let handle: DshAgentHandle
    let isReservedCreate = false
    try {
      const persisted = await this.port.statPersistedSession(ref.nativeId)
      if (!persisted && restored?.nativeState === 'reserved') {
        isReservedCreate = true
        handle = await this.port.createAgent({
          sessionId: ref.nativeId,
          ...(this.defaultLlmProvider ? { provider: this.defaultLlmProvider } : {}),
          ...(this.defaultLlmModel ? { model: this.defaultLlmModel } : {}),
        })
      } else {
        handle = await this.port.resumeAgent(ref.nativeId, {
          ...(this.defaultLlmProvider ? { provider: this.defaultLlmProvider } : {}),
          ...(this.defaultLlmModel ? { model: this.defaultLlmModel } : {}),
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : ''
      const isConflict = msg.includes('already registered')
      if (isConflict) {
        const racedLive = this.port.getLiveAgent(ref.nativeId)
        if (racedLive && !this.disposed) {
          return this.attachExistingLive(ref, racedLive, requestId, targetOwnership)
        }
      }
      const code = isConflict ? 'CONFLICT' : 'UNAVAILABLE'
      return makeRejectedReceipt(requestId, code, 'Failed to resume native DSH session')
    }
    let registered = false
    try {
      if (this.disposed) return makeRejectedReceipt(requestId, 'UNAVAILABLE', 'DSH provider disposed during resume')
      if (isReservedCreate) {
        try {
          await this.port.flushSession(handle.agent.session)
        } catch {
          const err = conductableError('IN_DOUBT', 'Reserved DSH session persistence could not be confirmed')
          this.emitSettled(requestId, ref, 'in-doubt', err)
          return { requestId, status: 'in-doubt', error: err }
        }
      }
      if (this.disposed) return makeRejectedReceipt(requestId, 'UNAVAILABLE', 'DSH provider disposed during resume')
      const existingOwned = this.owned.get(ref.nativeId)
      if (existingOwned) {
        if (!existingOwned.handle) {
          this.owned.set(ref.nativeId, { ...existingOwned, agent: handle.agent, handle })
          registered = true
        }
        this.emitSettled(requestId, ref, 'completed')
        return makeAcceptedReceipt(requestId)
      }
      this.restoredOwnership.set(ref.nativeId, { ownership: targetOwnership, nativeState: 'created' })
      this.owned.set(ref.nativeId, { ownership: targetOwnership, agent: handle.agent, handle })
      registered = true
      this.emitObserved(this.observeLive(handle.agent))
      this.emitSettled(requestId, ref, 'completed')
      return makeAcceptedReceipt(requestId)
    } finally {
      if (!registered) await handle.dispose()
    }
  }

  private attachExistingLive(
    ref: SessionRef,
    live: DshAgent,
    requestId: RequestId,
    ownership: 'managed' | 'adopted',
  ): CommandReceiptV1 {
    if (this.disposed) return makeRejectedReceipt(requestId, 'UNAVAILABLE', 'DSH provider is disposed')
    if (this.owned.has(ref.nativeId)) {
      this.emitSettled(requestId, ref, 'completed')
      return makeAcceptedReceipt(requestId)
    }
    this.restoredOwnership.set(ref.nativeId, { ownership, nativeState: 'created' })
    this.owned.set(ref.nativeId, { ownership, agent: live })
    this.emitObserved(this.observeLive(live))
    this.emitSettled(requestId, ref, 'completed')
    return makeAcceptedReceipt(requestId)
  }

  private handleSend(ref: SessionRef, live: DshAgent, requestId: RequestId, content: string): CommandReceiptV1 {
    if (this.disposed) return makeRejectedReceipt(requestId, 'UNAVAILABLE', 'DSH provider is disposed')
    const baselineSeq = live.session.seq
    const sendRec: ActiveSendRecord = { requestId, sessionRef: ref, aborted: false, settled: false }
    let sends = this.activeSends.get(ref.nativeId)
    if (!sends) {
      sends = new Set()
      this.activeSends.set(ref.nativeId, sends)
    }
    sends.add(sendRec)
    const message = makeDshUserMessage(requestId, content)
    live.followup(message)
    void this.awaitTurnAndSettle(ref, live, baselineSeq, message.id, sendRec, sends)
    return makeAcceptedReceipt(requestId)
  }

  private async awaitTurnAndSettle(
    ref: SessionRef,
    live: DshAgent,
    baselineSeq: number,
    messageId: string,
    sendRec: ActiveSendRecord,
    sends: Set<ActiveSendRecord>,
  ): Promise<void> {
    try {
      const startState = await this.waitForTurnStart(ref.nativeId, live, baselineSeq, messageId, sendRec)
      if (sendRec.settled || this.disposed) return
      if (startState === 'timed-out') {
        sends.delete(sendRec)
        sendRec.settled = true
        this.emitSettled(
          sendRec.requestId,
          ref,
          'in-doubt',
          conductableError('IN_DOUBT', 'DSH turn start could not be confirmed within timeout'),
        )
        return
      }
      await live.whenIdle()
      sends.delete(sendRec)
      if (sendRec.settled || this.disposed) return
      sendRec.settled = true
      const settlement = resolveTurnOutcome(live.session.snapshotEvents(), baselineSeq, messageId)
      if (settlement.outcome === 'completed' && !sendRec.aborted) {
        this.emitSettled(
          sendRec.requestId,
          ref,
          'completed',
          undefined,
          settlement.turnEndReason ? { turnEndReason: settlement.turnEndReason } : undefined,
        )
        return
      }
      if (settlement.outcome === 'in-doubt' && !sendRec.aborted) {
        this.emitSettled(
          sendRec.requestId,
          ref,
          'in-doubt',
          conductableError('IN_DOUBT', 'DSH turn settlement could not be correlated from session events'),
        )
        return
      }
      const reason = settlement.turnEndReason ?? (sendRec.aborted ? 'aborted' : 'failed')
      this.emitSettled(
        sendRec.requestId,
        ref,
        'failed',
        conductableError('UNAVAILABLE', `DSH turn ended with "${reason}"`),
        { turnEndReason: reason },
      )
    } catch {
      sends.delete(sendRec)
      if (sendRec.settled || this.disposed) return
      sendRec.settled = true
      this.emitSettled(
        sendRec.requestId,
        ref,
        'failed',
        conductableError('UNAVAILABLE', 'DSH turn execution failed'),
      )
    }
  }

  private waitForTurnStart(
    nativeId: string,
    live: DshAgent,
    baselineSeq: number,
    messageId: string,
    sendRec: ActiveSendRecord,
  ): Promise<'started' | 'aborted' | 'timed-out'> {
    const checkState = (): 'started' | 'aborted' | null => {
      if (sendRec.settled || sendRec.aborted || this.disposed) return 'aborted'
      if (live.status === 'running' || hasObservableTurnProgress(live.session.snapshotEvents(), baselineSeq, messageId)) {
        return 'started'
      }
      return null
    }
    const immediate = checkState()
    if (immediate !== null) return Promise.resolve(immediate)

    return new Promise<'started' | 'aborted' | 'timed-out'>((resolveWait) => {
      let waiters = this.turnActivityWaiters.get(nativeId)
      if (!waiters) {
        waiters = new Set()
        this.turnActivityWaiters.set(nativeId, waiters)
      }
      let done = false
      const finish = (outcome: 'started' | 'aborted' | 'timed-out') => {
        if (done) return
        done = true
        clearTimeout(timer)
        waiters?.delete(onActivity)
        if (waiters && waiters.size === 0) this.turnActivityWaiters.delete(nativeId)
        resolveWait(outcome)
      }
      const onActivity = () => {
        const state = checkState()
        if (state !== null) finish(state)
      }
      const timer = setTimeout(() => {
        const state = checkState()
        finish(state ?? 'timed-out')
      }, this.turnStartTimeoutMs)
      waiters.add(onActivity)
    })
  }

  private notifyTurnActivity(nativeId?: string): void {
    const keys = nativeId !== undefined ? [nativeId] : Array.from(this.turnActivityWaiters.keys())
    for (const key of keys) {
      const waiters = this.turnActivityWaiters.get(key)
      if (!waiters) continue
      for (const wake of Array.from(waiters)) wake()
    }
  }

  private settleActiveSendsInDoubt(nativeId: string | undefined, message: string): void {
    const err = conductableError('IN_DOUBT', message)
    const keys = nativeId !== undefined ? [nativeId] : Array.from(this.activeSends.keys())
    for (const key of keys) {
      const sends = this.activeSends.get(key)
      if (!sends) continue
      for (const sendRec of Array.from(sends)) {
        sends.delete(sendRec)
        if (sendRec.settled) continue
        sendRec.settled = true
        this.emitSettled(sendRec.requestId, sendRec.sessionRef, 'in-doubt', err)
      }
      if (sends.size === 0) this.activeSends.delete(key)
    }
    this.notifyTurnActivity(nativeId)
  }

  private async handleDetach(ref: SessionRef, requestId: RequestId): Promise<CommandReceiptV1> {
    const rec = this.owned.get(ref.nativeId)
    if (!rec) return makeRejectedReceipt(requestId, 'FORBIDDEN', 'Cannot detach a session not owned by this provider')
    this.owned.delete(ref.nativeId)
    if (rec.ownership === 'managed') {
      this.restoredOwnership.set(ref.nativeId, { ownership: 'managed', nativeState: 'created' })
    } else {
      this.restoredOwnership.delete(ref.nativeId)
    }
    for (const closed of this.pending.expireAll(ref.id)) {
      this.emitRequestClosed(closed.sessionRef, closed.nativeRequestId, 'expired', closed.generation)
    }
    this.settleActiveSendsInDoubt(ref.nativeId, 'DSH session detached while turn was in flight')
    try {
      await this.port.flushSession(rec.agent.session)
    } catch (err) {
      throw toConductableError(err)
    } finally {
      if (rec.handle) await rec.handle.dispose()
    }
    this.emitSettled(requestId, ref, 'completed')
    return makeAcceptedReceipt(requestId)
  }

  private handleResolveRequest(
    ref: SessionRef,
    cmd: Extract<RuntimeCommandV1, { kind: 'resolveRequest' }>,
  ): CommandReceiptV1 {
    const res = this.pending.resolve(ref, cmd.nativeRequestId, cmd.actionDigest, cmd.generation, cmd.decision)
    if (!res.ok) return { requestId: cmd.requestId, status: 'rejected', error: res.error }
    this.emitRequestClosed(ref, cmd.nativeRequestId, 'resolved', res.request.generation)
    this.emitSettled(cmd.requestId, ref, 'completed')
    return makeAcceptedReceipt(cmd.requestId)
  }

  private bindHostEvents(): void {
    this.hostSubscriptions.push(
      this.port.onAgentStatus((agent) => {
        if (this.disposed) return
        this.notifyTurnActivity(agent.id)
        this.emitObserved(this.observeLive(agent))
      }),
      this.port.onApprovalRequest((req) => {
        if (!this.owned.has(req.agent.id)) return undefined
        const agentId = req.agent.id
        const ref = makeSessionRef(this.providerId, asNativeSessionId(agentId))
        const gen = this.generation
        const opened = this.pending.openApproval(ref, gen, req, (closed) => {
          this.emitRequestClosed(closed.sessionRef, closed.nativeRequestId, 'expired', closed.generation)
        })
        this.openingRequests.add(opened)
        const cleanup = (): void => {
          this.openingRequests.delete(opened)
        }
        opened.then(cleanup, cleanup)
        return (async () => {
          const { pending, promise } = await opened
          if (pending.status === 'expired') return promise
          if (this.disposed || this.generation !== gen || !this.owned.has(agentId)) {
            this.pending.expire(pending.nativeRequestId)
            return 'cancelled' as const
          }
          this.emit({ kind: 'request.opened', sessionRef: ref, request: pending, source: 'native-event', confidence: 'authoritative' })
          return promise
        })()
      }),
      this.port.onUserQuestionRequest((req) => {
        if (!req.agent || !this.owned.has(req.agent.id)) return undefined
        const agentId = req.agent.id
        const ref = makeSessionRef(this.providerId, asNativeSessionId(agentId))
        const gen = this.generation
        const opened = this.pending.openQuestion(ref, gen, req, (closed) => {
          this.emitRequestClosed(closed.sessionRef, closed.nativeRequestId, 'expired', closed.generation)
        })
        this.openingRequests.add(opened)
        const cleanup = (): void => {
          this.openingRequests.delete(opened)
        }
        opened.then(cleanup, cleanup)
        return (async () => {
          const { pending, promise } = await opened
          if (pending.every((item) => item.status === 'expired')) return promise
          if (this.disposed || this.generation !== gen || !this.owned.has(agentId)) {
            for (const item of pending) this.pending.expire(item.nativeRequestId)
            return { answers: [] }
          }
          for (const item of pending) {
            this.emit({ kind: 'request.opened', sessionRef: ref, request: item, source: 'native-event', confidence: 'authoritative' })
          }
          return promise
        })()
      }),
    )
  }

  private observeLive(agent: DshAgent, persisted?: DshPersistedSnapshot): SessionObservation {
    const ownedRec = this.owned.get(agent.id)
    const ref = makeSessionRef(this.providerId, asNativeSessionId(agent.id))
    const cwd = ownedRec?.cwd ?? persisted?.cwd
    return projectLiveObservation({
      providerId: this.providerId,
      generation: this.generation,
      disposed: this.disposed,
      agent,
      ownership: ownedRec ? ownedRec.ownership : 'observed',
      pendingRequests: this.pending.listForSession(ref.id),
      ...(cwd ? { cwd } : {}),
      ...(ownedRec?.title ? { title: ownedRec.title } : {}),
    })
  }

  private emitRequestClosed(
    sessionRef: SessionRef,
    nativeRequestId: string,
    status: 'resolved' | 'expired' | 'in-doubt',
    requestGeneration: number,
  ): void {
    this.emit({
      kind: 'request.closed',
      sessionRef,
      nativeRequestId,
      status,
      requestGeneration,
      source: 'native-event',
      confidence: 'authoritative',
    })
  }

  private emitObserved(observation: SessionObservation): void {
    this.emit({
      kind: 'session.observed',
      sessionRef: observation.ref,
      observation,
      source: observation.source,
      confidence: observation.confidence,
    })
  }

  private emitSettled(
    requestId: RequestId,
    sessionRef: SessionRef,
    outcome: 'completed' | 'failed' | 'in-doubt',
    error?: ReturnType<typeof conductableError>,
    detail?: Readonly<Record<string, unknown>>,
  ): void {
    this.emit({
      kind: 'command.settled',
      sessionRef,
      requestId,
      outcome,
      ...(error !== undefined ? { error } : {}),
      ...(detail !== undefined ? { detail } : {}),
      source: 'native-event',
      confidence: 'authoritative',
    })
  }

  private emit(partial: RuntimeEventBody): void {
    const event = {
      ...partial,
      providerInstanceId: this.providerId,
      generation: this.generation,
      sequence: ++this.sequence,
      occurredAt: nowIsoTimestamp(),
    } as RuntimeEventV1
    for (const fn of Array.from(this.listeners)) fn(event)
  }
}

/** Factory creating a `DshRuntimeProvider` over an injected `DshHostPort`. */
export function createDshRuntimeProvider(
  port: DshHostPort,
  options?: DshRuntimeProviderOptions,
): DshRuntimeProvider {
  return new DshRuntimeProvider(port, options)
}
