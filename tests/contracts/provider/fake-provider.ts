/**
 * Test-only in-memory fake RuntimeProviderV1 used exclusively to validate `runProviderContractSuite`.
 * Never report fake-provider results as real provider evidence (AGENTS.md).
 */
import {
  conductableError,
  nowIsoTimestamp,
  type CommandReceiptV1,
  type Disposer,
  type Page,
} from '../../../packages/api-v1/src/common/index.js'
import {
  SESSION_CAPABILITIES,
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  validateCreateSessionInput,
  validateRuntimeCommand,
  type CapabilitySet,
  type CapabilityState,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type DiscoverQueryV1,
  type PendingRequest,
  type ProviderDescriptorV1,
  type ProviderInstanceId,
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionObservation,
  type SessionRef,
  type WorkspaceRef,
} from '../../../packages/api-v1/src/session/index.js'
import type { ProviderContractHarness } from './suite.js'

interface FakeSessionState {
  observation: SessionObservation
  readonly pending: Map<string, PendingRequest>
}

/** Optional configuration for `createFakeProviderHarness`. */
export interface FakeProviderOptions {
  /** Provider instance identifier; defaults to `'fake:contract-test'`. */
  readonly id?: string
  /** Optional workspace reference passed through to the harness. */
  readonly workspace?: WorkspaceRef
  /** Advertise `session.createEmpty` (pre-allocated native ids); defaults to true. When false, prompt-less creates are rejected `UNSUPPORTED` before any reservation. */
  readonly createEmpty?: boolean
}

function buildCapabilityMap(isObserved: boolean): Record<string, CapabilityState> {
  const map: Record<string, CapabilityState> = {}
  for (const cap of SESSION_CAPABILITIES) {
    const mutating = cap !== 'session.discover' && cap !== 'session.history'
    map[cap] = { supported: true, available: true, authorized: !(isObserved && mutating) }
  }
  return map
}

function filterObservations(items: SessionObservation[], query?: DiscoverQueryV1): SessionObservation[] {
  let out = items
  if (query?.lifecycle && query.lifecycle.length > 0) {
    const set = new Set(query.lifecycle)
    out = out.filter(i => set.has(i.lifecycle))
  }
  if (query?.ownership && query.ownership.length > 0) {
    const set = new Set(query.ownership)
    out = out.filter(i => set.has(i.ownership))
  }
  if (query?.workspaceRoot) out = out.filter(i => i.workspace?.rootPath === query.workspaceRoot)
  if (query?.limit !== undefined) out = out.slice(0, query.limit)
  return out
}

class FakeProviderRuntime {
  readonly providerId: ProviderInstanceId
  readonly generation = 1
  private sequence = 0
  private nextNativeSeq = 0
  private nextRequestSeq = 0
  private readonly sessions = new Map<string, FakeSessionState>()
  private readonly createLedger = new Map<string, CommandReceiptV1<CreateSessionReceiptDataV1>>()
  private readonly commandLedger = new Map<string, CommandReceiptV1>()
  private readonly listeners = new Set<(event: RuntimeEventV1) => void>()

  constructor(id: string, readonly createEmpty: boolean) {
    this.providerId = asProviderInstanceId(id)
  }

  private nextSeq(): number {
    this.sequence += 1
    return this.sequence
  }

  private emit(event: RuntimeEventV1): void {
    for (const listener of Array.from(this.listeners)) listener(event)
  }

  private snapshotState(state: FakeSessionState): SessionObservation {
    return {
      ...state.observation,
      pendingRequests: [...state.pending.values()],
      observedAt: nowIsoTimestamp(),
      source: 'snapshot',
      confidence: 'authoritative',
      generation: this.generation,
    }
  }

  describe(): ProviderDescriptorV1 {
    return {
      id: this.providerId,
      harness: 'fake',
      displayName: 'Fake Contract Provider (test-only)',
      version: '0.0.0-test',
      runtimeVersion: 'fake-1.0.0',
      supportedCapabilities: SESSION_CAPABILITIES.filter(cap => this.createEmpty || cap !== 'session.createEmpty'),
    }
  }

  async discover(query?: DiscoverQueryV1): Promise<Page<SessionObservation>> {
    const items = filterObservations([...this.sessions.values()].map(s => this.snapshotState(s)), query)
    return { items, total: items.length }
  }

  async snapshot(ref: SessionRef): Promise<SessionObservation> {
    const state = this.sessions.get(ref.id)
    if (!state) throw conductableError('NOT_FOUND', `Session not found: ${ref.id}`)
    return this.snapshotState(state)
  }

  async capabilities(ref?: SessionRef): Promise<CapabilitySet> {
    const isObserved = ref ? this.sessions.get(ref.id)?.observation.ownership === 'observed' : false
    const capabilities = buildCapabilityMap(isObserved)
    const observedAt = nowIsoTimestamp()
    return ref
      ? { providerInstanceId: this.providerId, sessionRef: ref, capabilities, observedAt }
      : { providerInstanceId: this.providerId, capabilities, observedAt }
  }

  async create(input: CreateSessionInputV1): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    const validated = validateCreateSessionInput(input)
    if (!validated.ok) {
      return { requestId: (input?.requestId ?? 'invalid') as CreateSessionInputV1['requestId'], status: 'rejected', error: validated.error }
    }
    if (!this.createEmpty && validated.value.initialPrompt === undefined) {
      return {
        requestId: validated.value.requestId,
        status: 'rejected',
        error: conductableError('UNSUPPORTED', 'create without initialPrompt requires session.createEmpty'),
      }
    }
    const existing = this.createLedger.get(validated.value.requestId)
    if (existing) return existing

    this.nextNativeSeq += 1
    const ref = makeSessionRef(this.providerId, asNativeSessionId(`fake-sess-${this.nextNativeSeq}`))
    const now = nowIsoTimestamp()
    const observation: SessionObservation = {
      ref,
      lifecycle: 'live',
      ownership: 'managed',
      activity: 'idle',
      connectivity: 'connected',
      pendingRequests: [],
      observedAt: now,
      source: 'native-event',
      confidence: 'authoritative',
      generation: this.generation,
      ...(validated.value.workspace ? { workspace: validated.value.workspace } : {}),
      ...(validated.value.title !== undefined ? { title: validated.value.title } : {}),
      ...(validated.value.metadata ? { metadata: validated.value.metadata } : {}),
    }
    this.sessions.set(ref.id, { observation, pending: new Map() })
    const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = { requestId: validated.value.requestId, status: 'accepted', data: { sessionRef: ref } }
    this.createLedger.set(validated.value.requestId, receipt)
    this.emit({
      kind: 'session.observed',
      providerInstanceId: this.providerId,
      generation: this.generation,
      sequence: this.nextSeq(),
      occurredAt: now,
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: ref,
      observation,
    })
    return receipt
  }

  private resolvePending(
    ref: SessionRef,
    state: FakeSessionState,
    cmd: Extract<RuntimeCommandV1, { kind: 'resolveRequest' }>,
    ledgerKey: string,
  ): CommandReceiptV1 {
    const req = state.pending.get(cmd.nativeRequestId)
    if (!req || req.status !== 'pending') {
      return { requestId: cmd.requestId, status: 'rejected', error: conductableError('EXPIRED', `Pending request not active: ${cmd.nativeRequestId}`) }
    }
    if (req.generation !== cmd.generation) {
      return { requestId: cmd.requestId, status: 'rejected', error: conductableError('EXPIRED', 'Request generation mismatch') }
    }
    if (req.actionDigest !== cmd.actionDigest) {
      return { requestId: cmd.requestId, status: 'rejected', error: conductableError('CONFLICT', 'Request actionDigest mismatch') }
    }
    state.pending.delete(req.nativeRequestId)
    const receipt: CommandReceiptV1 = { requestId: cmd.requestId, status: 'accepted' }
    this.commandLedger.set(ledgerKey, receipt)
    this.emit({
      kind: 'request.closed',
      providerInstanceId: this.providerId,
      generation: this.generation,
      sequence: this.nextSeq(),
      occurredAt: nowIsoTimestamp(),
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: ref,
      nativeRequestId: req.nativeRequestId,
      status: 'resolved',
      requestGeneration: req.generation,
    })
    return receipt
  }

  async execute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    const validated = validateRuntimeCommand(cmd)
    if (!validated.ok) {
      return { requestId: (cmd?.requestId ?? 'invalid') as RuntimeCommandV1['requestId'], status: 'rejected', error: validated.error }
    }
    const ledgerKey = `${ref.id}:${validated.value.kind}:${validated.value.requestId}`
    const existing = this.commandLedger.get(ledgerKey)
    if (existing) return existing

    const state = this.sessions.get(ref.id)
    if (!state) return { requestId: validated.value.requestId, status: 'rejected', error: conductableError('NOT_FOUND', `Session not found: ${ref.id}`) }
    if (state.observation.ownership === 'observed' && validated.value.kind !== 'resume') {
      return { requestId: validated.value.requestId, status: 'rejected', error: conductableError('FORBIDDEN', 'Observed sessions are read-only') }
    }
    if (validated.value.kind === 'resolveRequest') return this.resolvePending(ref, state, validated.value, ledgerKey)

    const now = nowIsoTimestamp()
    const receipt: CommandReceiptV1 = { requestId: validated.value.requestId, status: 'accepted' }
    this.commandLedger.set(ledgerKey, receipt)
    if (validated.value.kind === 'detach') state.observation = { ...state.observation, lifecycle: 'cold', activity: 'idle', observedAt: now }
    if (validated.value.kind === 'resume') {
      state.observation = {
        ...state.observation,
        lifecycle: 'live',
        ownership: validated.value.adopt ? 'adopted' : state.observation.ownership,
        observedAt: now,
      }
    }
    this.emit({
      kind: 'command.settled',
      providerInstanceId: this.providerId,
      generation: this.generation,
      sequence: this.nextSeq(),
      occurredAt: now,
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: ref,
      requestId: validated.value.requestId,
      outcome: 'completed',
    })
    return receipt
  }

  subscribe(listener: (event: RuntimeEventV1) => void): Disposer {
    this.listeners.add(listener)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.listeners.delete(listener)
    }
  }

  seedObservedSession(): SessionRef {
    this.nextNativeSeq += 1
    const ref = makeSessionRef(this.providerId, asNativeSessionId(`fake-observed-${this.nextNativeSeq}`))
    this.sessions.set(ref.id, {
      observation: {
        ref,
        lifecycle: 'live',
        ownership: 'observed',
        activity: 'idle',
        connectivity: 'connected',
        pendingRequests: [],
        observedAt: nowIsoTimestamp(),
        source: 'snapshot',
        confidence: 'high',
        generation: this.generation,
      },
      pending: new Map(),
    })
    return ref
  }

  triggerPendingRequest(ref: SessionRef): PendingRequest {
    const state = this.sessions.get(ref.id)
    if (!state) throw conductableError('NOT_FOUND', `Session not found: ${ref.id}`)
    this.nextRequestSeq += 1
    const now = nowIsoTimestamp()
    const req: PendingRequest = {
      nativeRequestId: `fake-req-${this.nextRequestSeq}`,
      sessionRef: ref,
      kind: 'approval',
      status: 'pending',
      actionDigest: `sha256:fake-action-${this.nextRequestSeq}`,
      summary: 'Fake approval request',
      generation: this.generation,
      createdAt: now,
    }
    state.pending.set(req.nativeRequestId, req)
    this.emit({
      kind: 'request.opened',
      providerInstanceId: this.providerId,
      generation: this.generation,
      sequence: this.nextSeq(),
      occurredAt: now,
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: ref,
      request: req,
    })
    return req
  }

  dispose(): void {
    this.listeners.clear()
    this.sessions.clear()
    this.createLedger.clear()
    this.commandLedger.clear()
  }
}

/** Creates a fresh in-memory fake `ProviderContractHarness` for contract-suite self-testing. */
export function createFakeProviderHarness(options?: FakeProviderOptions): ProviderContractHarness {
  const runtime = new FakeProviderRuntime(options?.id ?? 'fake:contract-test', options?.createEmpty ?? true)
  const provider: RuntimeProviderV1 = {
    describe: () => runtime.describe(),
    discover: q => runtime.discover(q),
    snapshot: ref => runtime.snapshot(ref),
    capabilities: ref => runtime.capabilities(ref),
    create: input => runtime.create(input),
    execute: (ref, cmd) => runtime.execute(ref, cmd),
    subscribe: listener => runtime.subscribe(listener),
  }
  return {
    provider,
    ...(options?.workspace ? { workspace: options.workspace } : {}),
    seedObservedSession: () => runtime.seedObservedSession(),
    triggerPendingRequest: ref => runtime.triggerPendingRequest(ref),
    dispose: () => runtime.dispose(),
  }
}
