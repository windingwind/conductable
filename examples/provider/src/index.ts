/**
 * @conductable/example-provider — third-party runtime provider example built strictly on
 * `@conductable/api-v1` and `@deepseek-ai/cordis` (R07 / EXT-01, COMP-02, COMP-03, ADR-0009).
 *
 * Demonstrates:
 * - Zero imports of `@conductable/session` or any other conductable implementation package.
 * - Implementing `RuntimeProviderV1` (`describe`, `discover`, `snapshot`, `capabilities`,
 *   `create`, `execute`, `restoreOwnership`, `subscribe`, `history`).
 * - Registering through `SessionRegistryV1.register('provider', spec)` with `apiRange: '^1.0.0'`
 *   and cleanly disposing/fencing on Cordis plugin unload.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  asIsoTimestamp,
  conductableError,
  type CommandReceiptV1,
  type Cursor,
  type Disposer,
  type PageV1,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type CapabilitySet,
  type CapabilityState,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type DiscoverQueryV1,
  type ExecutionRef,
  type HistoryEntryV1,
  type HistoryQueryV1,
  type NativeSessionState,
  type OwnedSessionV1,
  type PendingRequest,
  type ProviderDescriptorV1,
  type ProviderRegistrationV1,
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionCapability,
  type SessionLifecycle,
  type SessionObservation,
  type SessionOwnership,
  type SessionRef,
  type SessionRegistryV1,
} from '@conductable/api-v1/session'

export const name = 'conductable-example-provider'
export const inject = ['conductableSessionV1'] as const

/** Default provider instance identifier for `@conductable/example-provider`. */
export const EXAMPLE_PROVIDER_ID = asProviderInstanceId('example:default')

/** Default `@conductable/api-v1/session` semver range declared on registration. */
export const EXAMPLE_PROVIDER_API_RANGE = '^1.0.0'

/** Static capability set implemented by `ExampleRuntimeProvider`. */
export const EXAMPLE_PROVIDER_CAPABILITIES: readonly SessionCapability[] = [
  'session.discover',
  'session.create',
  'session.createEmpty',
  'session.resume',
  'session.send',
  'session.interrupt',
  'session.detach',
  'session.history',
  'request.approval',
]

/** Configuration options for `ExampleRuntimeProvider` and plugin registration. */
export interface ExampleProviderConfig {
  /** Stable provider instance ID (defaults to `example:default`). */
  readonly id?: string
  /** Human-readable display name. */
  readonly displayName?: string
  /** Semver range declared on `ProviderRegistrationV1.apiRange` (defaults to `'^1.0.0'`). */
  readonly apiRange?: string
  /** Optional deterministic clock for tests. */
  readonly now?: () => number
}

interface StoredSession {
  ref: SessionRef
  lifecycle: SessionLifecycle
  ownership: SessionOwnership
  activity: 'idle' | 'running'
  nativeState: NativeSessionState
  title?: string
  workspace?: CreateSessionInputV1['workspace']
  history: HistoryEntryV1[]
  pendingRequests: PendingRequest[]
  turnCounter: number
}

/**
 * In-memory reference implementation of `RuntimeProviderV1` illustrating the full v1 provider
 * contract without depending on any conductable implementation package.
 */
export class ExampleRuntimeProvider implements RuntimeProviderV1 {
  readonly #id = EXAMPLE_PROVIDER_ID
  readonly #displayName: string
  readonly #now: () => number
  readonly #sessions = new Map<string, StoredSession>()
  readonly #listeners = new Set<(event: RuntimeEventV1) => void>()
  #generation = 1
  #sequence = 0
  #sessionCounter = 0
  #disposed = false

  constructor(config: ExampleProviderConfig = {}) {
    if (config.id) this.#id = asProviderInstanceId(config.id)
    this.#displayName = config.displayName ?? 'Conductable Example Provider'
    this.#now = config.now ?? Date.now
  }

  describe(): ProviderDescriptorV1 {
    return {
      id: this.#id,
      harness: 'example',
      displayName: this.#displayName,
      version: '0.0.0',
      runtimeVersion: 'example-runtime 1.0.0',
      supportedCapabilities: EXAMPLE_PROVIDER_CAPABILITIES,
    }
  }

  async discover(query: DiscoverQueryV1 = {}): Promise<PageV1<SessionObservation>> {
    let items = [...this.#sessions.values()].map((s) => this.#toObservation(s))
    if (query.lifecycle && query.lifecycle.length > 0) {
      const allowed = new Set(query.lifecycle)
      items = items.filter((s) => allowed.has(s.lifecycle))
    }
    if (query.ownership && query.ownership.length > 0) {
      const allowed = new Set(query.ownership)
      items = items.filter((s) => allowed.has(s.ownership))
    }
    if (query.workspaceRoot) {
      items = items.filter((s) => s.workspace?.rootPath === query.workspaceRoot)
    }
    return this.#paginate(items, query)
  }

  async snapshot(ref: SessionRef): Promise<SessionObservation> {
    const stored = this.#requireSession(ref)
    return this.#toObservation(stored)
  }

  async capabilities(ref?: SessionRef): Promise<CapabilitySet> {
    const stored = ref ? this.#requireSession(ref) : undefined
    const isLive = stored ? stored.lifecycle === 'live' : true
    const capabilities: Record<string, CapabilityState> = {}
    for (const cap of EXAMPLE_PROVIDER_CAPABILITIES) {
      const available = cap === 'session.send' || cap === 'session.interrupt' ? isLive : true
      capabilities[cap] = {
        supported: true,
        available,
        authorized: true,
        ...(available ? {} : { reason: 'session is not live' }),
      }
    }
    return {
      providerInstanceId: this.#id,
      ...(ref ? { sessionRef: ref } : {}),
      capabilities,
      observedAt: this.#isoNow(),
    }
  }

  async create(input: CreateSessionInputV1): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    this.#assertNotDisposed()
    this.#sessionCounter += 1
    while (this.#sessions.has(asNativeSessionId(`example-native-${this.#sessionCounter}`))) {
      this.#sessionCounter += 1
    }
    const nativeId = asNativeSessionId(`example-native-${this.#sessionCounter}`)
    const ref = makeSessionRef(this.#id, nativeId)
    const hasPrompt = typeof input.initialPrompt === 'string' && input.initialPrompt.length > 0
    const stored: StoredSession = {
      ref,
      lifecycle: 'live',
      ownership: 'managed',
      activity: 'idle',
      nativeState: hasPrompt ? 'created' : 'reserved',
      ...(input.title ? { title: input.title } : {}),
      ...(input.workspace ? { workspace: input.workspace } : {}),
      history: [],
      pendingRequests: [],
      turnCounter: 0,
    }
    this.#sessions.set(nativeId, stored)

    if (hasPrompt && input.initialPrompt) {
      this.#recordTurn(stored, input.initialPrompt)
    }
    this.#emit({
      kind: 'session.observed',
      observation: this.#toObservation(stored),
      sessionRef: ref,
    })

    return {
      requestId: input.requestId,
      status: 'accepted',
      data: {
        sessionRef: ref,
        nativeState: stored.nativeState,
      },
    }
  }

  async execute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    this.#assertNotDisposed()
    const stored = this.#requireSession(ref)
    if (cmd.kind === 'detach') {
      stored.lifecycle = 'cold'
      stored.activity = 'idle'
      this.#emit({ kind: 'session.observed', observation: this.#toObservation(stored), sessionRef: stored.ref })
      return { requestId: cmd.requestId, status: 'accepted' }
    }
    if (cmd.kind === 'resume') {
      stored.lifecycle = 'live'
      if (cmd.adopt && stored.ownership === 'observed') stored.ownership = 'adopted'
      this.#emit({ kind: 'session.observed', observation: this.#toObservation(stored), sessionRef: stored.ref })
      return { requestId: cmd.requestId, status: 'accepted' }
    }
    if (cmd.kind === 'send') {
      if (stored.lifecycle !== 'live') {
        throw conductableError('CONFLICT', 'cannot send to a non-live session; resume first')
      }
      stored.nativeState = 'created'
      const turnId = this.#recordTurn(stored, cmd.content)
      const execution: ExecutionRef = {
        providerInstanceId: this.#id,
        nativeExecutionId: turnId,
        turnId,
        generation: this.#generation,
      }
      this.#emit({
        kind: 'turn.completed',
        sessionRef: stored.ref,
        execution,
        outcome: 'completed',
      })
      this.#emit({
        kind: 'command.settled',
        requestId: cmd.requestId,
        outcome: 'completed',
        execution,
        sessionRef: stored.ref,
      })
      return { requestId: cmd.requestId, status: 'accepted' }
    }
    if (cmd.kind === 'interrupt') {
      stored.activity = 'idle'
      this.#emit({
        kind: 'command.settled',
        requestId: cmd.requestId,
        outcome: 'completed',
        sessionRef: stored.ref,
      })
      return { requestId: cmd.requestId, status: 'accepted' }
    }
    if (cmd.kind === 'resolveRequest') {
      const idx = stored.pendingRequests.findIndex((r) => r.nativeRequestId === cmd.nativeRequestId)
      if (idx < 0) {
        throw conductableError('NOT_FOUND', `pending request ${cmd.nativeRequestId} not found`)
      }
      const req = stored.pendingRequests[idx]!
      if (
        req.actionDigest !== cmd.actionDigest ||
        req.generation !== cmd.generation ||
        req.generation !== this.#generation
      ) {
        throw conductableError('CONFLICT', 'stale approval digest or generation rejected')
      }
      stored.pendingRequests.splice(idx, 1)
      this.#emit({
        kind: 'request.closed',
        sessionRef: stored.ref,
        nativeRequestId: req.nativeRequestId,
        status: 'resolved',
        requestGeneration: req.generation,
      })
      return { requestId: cmd.requestId, status: 'accepted' }
    }
    throw conductableError('UNSUPPORTED', `unsupported command kind: ${cmd.kind}`)
  }

  async restoreOwnership(owned: readonly OwnedSessionV1[]): Promise<void> {
    for (const item of owned) {
      const existing = this.#sessions.get(item.nativeId)
      if (existing) {
        existing.ownership = item.ownership
        existing.nativeState = item.nativeState
      } else {
        const ref = makeSessionRef(this.#id, item.nativeId)
        this.#sessions.set(item.nativeId, {
          ref,
          lifecycle: 'cold',
          ownership: item.ownership,
          activity: 'idle',
          nativeState: item.nativeState,
          history: [],
          pendingRequests: [],
          turnCounter: 0,
        })
      }
    }
  }

  subscribe(emit: (event: RuntimeEventV1) => void): Disposer {
    this.#listeners.add(emit)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.#listeners.delete(emit)
    }
  }

  async history(ref: SessionRef, query: HistoryQueryV1 = {}): Promise<PageV1<HistoryEntryV1>> {
    const stored = this.#requireSession(ref)
    return this.#paginate(stored.history, query)
  }

  /** Helper for tests/demos to simulate a native approval request on a session. */
  openPendingRequest(ref: SessionRef, summary: string, actionDigest: string): PendingRequest {
    const stored = this.#requireSession(ref)
    const req: PendingRequest = {
      nativeRequestId: `example-req-${this.#sequence + 1}`,
      sessionRef: stored.ref,
      kind: 'approval',
      status: 'pending',
      actionDigest,
      summary,
      generation: this.#generation,
      createdAt: this.#isoNow(),
    }
    stored.pendingRequests.push(req)
    this.#emit({ kind: 'request.opened', request: req, sessionRef: stored.ref })
    return req
  }

  /** Advances provider generation, invalidates pending requests, and marks provider disposed. */
  dispose(): void {
    this.#disposed = true
    this.#generation += 1
    for (const stored of this.#sessions.values()) {
      stored.pendingRequests = []
    }
    this.#listeners.clear()
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw conductableError('UNAVAILABLE', 'provider instance has been disposed')
    }
  }

  #paginate<T>(items: readonly T[], query: { readonly limit?: number; readonly cursor?: string }): PageV1<T> {
    let offset = 0
    if (query.cursor !== undefined) {
      if (!/^\d+$/.test(query.cursor)) {
        throw conductableError('INVALID', `invalid pagination cursor: ${query.cursor}`)
      }
      offset = Number(query.cursor)
    }
    if (query.limit !== undefined && (!Number.isSafeInteger(query.limit) || query.limit < 1)) {
      throw conductableError('INVALID', `invalid pagination limit: ${String(query.limit)} (must be a positive integer)`)
    }
    const limit = query.limit ?? items.length
    const page = items.slice(offset, offset + limit)
    const nextOffset = offset + page.length
    return nextOffset < items.length
      ? { items: page, nextCursor: String(nextOffset) as Cursor }
      : { items: page }
  }

  #isoNow() {
    return asIsoTimestamp(new Date(this.#now()).toISOString())
  }

  #requireSession(ref: SessionRef): StoredSession {
    if (ref.providerInstanceId !== this.#id) {
      throw conductableError('NOT_FOUND', `session ${ref.nativeId} does not belong to provider ${this.#id}`)
    }
    const stored = this.#sessions.get(ref.nativeId)
    if (!stored || stored.ref.id !== ref.id) {
      throw conductableError('NOT_FOUND', `session ${ref.nativeId} not found`)
    }
    return stored
  }

  #recordTurn(stored: StoredSession, prompt: string): string {
    stored.turnCounter += 1
    const turnId = `turn-${stored.turnCounter}`
    const now = this.#isoNow()
    stored.history.push(
      { id: `${turnId}-u`, role: 'user', content: prompt, createdAt: now, turnId },
      { id: `${turnId}-a`, role: 'assistant', content: `example-ack: ${prompt}`, createdAt: now, turnId },
    )
    return turnId
  }

  #toObservation(stored: StoredSession): SessionObservation {
    return {
      ref: stored.ref,
      lifecycle: stored.lifecycle,
      ownership: stored.ownership,
      activity: stored.activity,
      connectivity: 'connected',
      ...(stored.workspace ? { workspace: stored.workspace } : {}),
      nativeState: stored.nativeState,
      pendingRequests: [...stored.pendingRequests],
      ...(stored.title ? { title: stored.title } : {}),
      observedAt: this.#isoNow(),
      source: 'snapshot',
      confidence: 'authoritative',
      generation: this.#generation,
      sequence: this.#sequence,
    }
  }

  #emit(
    payload:
      | { kind: 'session.observed'; observation: SessionObservation; sessionRef: SessionRef }
      | { kind: 'turn.completed'; sessionRef: SessionRef; execution: ExecutionRef; outcome: 'completed' }
      | { kind: 'command.settled'; requestId: RuntimeCommandV1['requestId']; outcome: 'completed'; execution?: ExecutionRef; sessionRef: SessionRef }
      | { kind: 'request.opened'; request: PendingRequest; sessionRef: SessionRef }
      | { kind: 'request.closed'; sessionRef: SessionRef; nativeRequestId: string; status: 'resolved'; requestGeneration: number },
  ): void {
    this.#sequence += 1
    const event: RuntimeEventV1 = {
      ...payload,
      providerInstanceId: this.#id,
      generation: this.#generation,
      sequence: this.#sequence,
      occurredAt: this.#isoNow(),
      source: 'native-event',
      confidence: 'authoritative',
    }
    for (const listener of this.#listeners) {
      listener(event)
    }
  }
}

/** Builds a `ProviderRegistrationV1` descriptor ready for `SessionRegistryV1.register('provider', spec)`. */
export function buildExampleProviderRegistration(
  provider: ExampleRuntimeProvider,
  config: ExampleProviderConfig = {},
): ProviderRegistrationV1 {
  const desc = provider.describe()
  return {
    id: desc.id,
    apiRange: config.apiRange ?? EXAMPLE_PROVIDER_API_RANGE,
    capabilities: desc.supportedCapabilities,
    namespace: name,
    implementation: provider,
  }
}

interface SessionHostContext extends Context {
  conductableSessionV1: SessionRegistryV1
}

/**
 * Cordis plugin entrypoint registering `ExampleRuntimeProvider` through the public v1
 * `SessionRegistryV1` facade only. Cleans up registration and provider state on dispose.
 */
export function apply(ctx: Context, config: ExampleProviderConfig = {}): void {
  const registry = (ctx as SessionHostContext).conductableSessionV1
  const provider = new ExampleRuntimeProvider(config)
  const disposeRegistration = registry.register('provider', buildExampleProviderRegistration(provider, config))
  ctx.effect(() => () => {
    disposeRegistration()
    provider.dispose()
  })
}
