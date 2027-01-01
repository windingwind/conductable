/**
 * Event-driven `@conductable/conductor` runtime using ordinary native DSH sessions (ADR-0011 §§2-5,
 * R05 DEC-01..03, spec pp.12, 26, 28, 32). Optional and disable-able: holds zero business truth,
 * never relays peer messages, and acts strictly through authenticated `BoundClientV1` views.
 */
import type { BoundClientV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  type Cursor,
  type Disposer,
  type IsoTimestamp,
  type RequestId,
} from '@conductable/api-v1/common'
import type { DecisionEventV1, DecisionV1 } from '@conductable/api-v1/coordination'
import type {
  EndpointAddressV1,
  EndpointCandidateV1,
  EndpointProviderId,
  EndpointRoutingContextV1,
  EndpointRoutingPolicyId,
  EndpointRoutingPolicyV1,
  MessagingRegistryV1,
} from '@conductable/api-v1/messaging'
import type { EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type {
  ProviderInstanceId,
  SessionId,
  SessionRef,
  ToolAttachmentRef,
  WorkspaceRef,
} from '@conductable/api-v1/session'

const SAFE_DOMAIN_LABEL = /^[A-Za-z0-9._-]{1,64}$/

/** One configured conductor level binding (ordinary DSH session acting as manager/worker). */
export interface ConductorBindingConfig {
  /** Stable organization participant representing this conductor level. */
  readonly participantId: ParticipantId
  /** Authenticated `BoundClientV1` bound to this conductor participant's endpoint. */
  readonly client: BoundClientV1
  /** Target provider instance (typically `'provider-dsh:local'`). */
  readonly providerInstanceId: ProviderInstanceId
  /** Optional existing session ID to resume/adopt instead of creating a new DSH session. */
  readonly sessionId?: SessionId
  /** When `true` with `sessionId`, passes `adopt: true` on `session.command('resume', ...)`. */
  readonly adopt?: boolean
  /** Optional ADR-0006 tool attachment ref granting scoped decision/session tools. */
  readonly toolAttachmentRef?: ToolAttachmentRef
  /** Optional workspace reference for newly created conductor sessions. */
  readonly workspace?: WorkspaceRef
  /** Optional human-readable session title. */
  readonly title?: string
  /** Optional scope filter restricting which Decision events this conductor subscribes to. */
  readonly scopeId?: ScopeId
}

/** Configuration options for `createConductorRuntime`. */
export interface ConductorRuntimeOptions {
  /** Configured conductor level bindings (supports arbitrary nesting depth, >=2 levels for DEC-01). */
  readonly bindings: readonly ConductorBindingConfig[]
  /** Initial enabled state; defaults to `true`. Disabling leaves manual approvals fully functional. */
  readonly enabled?: boolean
  /** Optional injected wall-clock ISO timestamp source for expiry checks before waking. */
  readonly clock?: () => IsoTimestamp
  /** Optional warning logger for non-fatal wake/session errors. */
  readonly warn?: (message: string) => void
  /**
   * Optional messaging registry used to register the conductor's dispatch-time `endpointPolicy`
   * so post-enqueue binding rotations park the wake instead of misrouting to another endpoint.
   */
  readonly messagingRegistry?: MessagingRegistryV1
  /** Optional fallback `EndpointRoutingPolicyV1` for non-conductor participants. */
  readonly fallbackEndpointPolicy?: EndpointRoutingPolicyV1
}

/** Runtime handle returned by `createConductorRuntime`. */
export interface ConductorRuntimeHandle {
  /** Activates Decision subscriptions (call last in R08 startup order, after Stage 5 outbox readiness). */
  start(): void
  /** Enables or disables conductor automation without touching durable Decisions, tasks, or messages. */
  setEnabled(enabled: boolean): void
  /** Returns true when conductor automation is currently enabled and started. */
  isActive(): boolean
  /** Resolves when all currently queued event handlers have finished (for deterministic tests). */
  whenIdle(): Promise<void>
  /**
   * Builds a dispatch-time `EndpointRoutingPolicyV1` that pins managed conductor participants to their
   * sole confirmed active primary endpoint and parks deliveries (returns `[]`) on rotation or ambiguity.
   */
  createEndpointRoutingPolicy(fallback?: EndpointRoutingPolicyV1): EndpointRoutingPolicyV1
  /** Unsubscribes all listeners and releases runtime handles cleanly. */
  dispose(): void
}

/** Builds a secret-free wake prompt carrying only opaque IDs, digests, and sanitized labels (ADR-0011 §5). */
export function formatConductorWakePrompt(decision: DecisionV1): string {
  const parts = [
    `Pending decision requires review.`,
    `decisionId=${decision.id}`,
    `revision=${decision.revision}`,
    `stage=${decision.currentStage}`,
    `scopeId=${decision.scopeId}`,
    `targetSessionId=${decision.target.id}`,
    `actionDigest=${decision.actionDigest}`,
  ]
  if (decision.domain !== undefined && SAFE_DOMAIN_LABEL.test(decision.domain)) {
    parts.push(`domain=${decision.domain}`)
  }
  return parts.join(' ')
}

function sessionEndpointRef(ref: SessionRef): EndpointRef {
  return `${ref.providerInstanceId}:${ref.nativeId}` as EndpointRef
}

function parseEndpointAddress(endpointRef: EndpointRef): EndpointAddressV1 | undefined {
  const parts = endpointRef.split(':')
  const providerId = parts[0]
  const accountId = parts[1]
  if (!providerId || !accountId) return undefined
  return {
    providerId: providerId as EndpointProviderId,
    accountId,
    ...(parts[2] ? { conversationId: parts[2] } : {}),
    ...(parts[3] ? { threadId: parts[3] } : {}),
  }
}

function selectDefaultCandidates(context: EndpointRoutingContextV1): readonly EndpointCandidateV1[] {
  const active = context.activeBindings
    .filter(b => b.status === 'active')
    .toSorted((a, b) => Number(b.primary) - Number(a.primary) || b.epoch - a.epoch)
  const candidates: EndpointCandidateV1[] = []
  const seen = new Set<string>()
  for (const b of active) {
    const address = parseEndpointAddress(b.endpointRef)
    if (!address || seen.has(b.endpointRef)) continue
    seen.add(b.endpointRef)
    candidates.push({ endpointRef: b.endpointRef, address })
  }
  return candidates
}

function deterministicSessionInitRequestId(participantId: ParticipantId, op: 'create' | 'resume'): RequestId {
  return asRequestId(`conductor_v1_${op}_${participantId}`)
}

function deterministicWakeRequestId(decision: DecisionV1): RequestId {
  return asRequestId(`conductor_v1_wake_${decision.id}_r${decision.revision}_s${decision.currentStage}`)
}

class ConductorRuntime {
  private readonly bindings: readonly ConductorBindingConfig[]
  private readonly managedParticipants: ReadonlySet<ParticipantId>
  private readonly clock: () => IsoTimestamp
  private readonly warn: (msg: string) => void
  private readonly messagingRegistry?: MessagingRegistryV1
  private readonly fallbackEndpointPolicy?: EndpointRoutingPolicyV1
  private readonly confirmedEndpoints = new Map<ParticipantId, { readonly sessionRef: SessionRef; readonly endpointRef: EndpointRef }>()
  private readonly inFlightSessions = new Map<
    ParticipantId,
    { readonly generation: number; promise: Promise<EndpointRef | undefined> }
  >()
  private readonly pendingWork = new Set<Promise<void>>()
  private disposers: Disposer[] = []
  private policyDisposer?: Disposer
  private subscriptionGeneration = 0
  private started = false
  private enabled: boolean
  private disposed = false

  constructor(options: ConductorRuntimeOptions) {
    this.bindings = [...options.bindings]
    this.managedParticipants = new Set(this.bindings.map(b => b.participantId))
    this.enabled = options.enabled ?? true
    this.clock = options.clock ?? (() => new Date().toISOString() as IsoTimestamp)
    this.warn = options.warn ?? (() => {})
    if (options.messagingRegistry !== undefined) this.messagingRegistry = options.messagingRegistry
    if (options.fallbackEndpointPolicy !== undefined) this.fallbackEndpointPolicy = options.fallbackEndpointPolicy
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    if (this.messagingRegistry && !this.policyDisposer) {
      this.policyDisposer = this.messagingRegistry.register(
        'endpointPolicy',
        this.createEndpointRoutingPolicy(this.fallbackEndpointPolicy),
      )
    }
    if (this.enabled) this.subscribeAll()
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) return
    this.enabled = enabled
    if (!this.started) return
    if (enabled) {
      this.subscribeAll()
    } else {
      this.unsubscribeAll()
    }
  }

  isActive(): boolean {
    return !this.disposed && this.started && this.enabled
  }

  async whenIdle(): Promise<void> {
    while (this.pendingWork.size > 0) {
      await Promise.all(Array.from(this.pendingWork))
    }
  }

  createEndpointRoutingPolicy(fallback?: EndpointRoutingPolicyV1): EndpointRoutingPolicyV1 {
    return {
      id: 'conductable-conductor:endpoint-pin' as EndpointRoutingPolicyId,
      select: (context: EndpointRoutingContextV1): readonly EndpointCandidateV1[] => {
        if (!this.managedParticipants.has(context.participantId)) {
          return fallback ? fallback.select(context) : selectDefaultCandidates(context)
        }
        const expected = this.confirmedEndpoints.get(context.participantId)?.endpointRef
        if (!expected) return []
        const primaries = context.activeBindings.filter(b => b.status === 'active' && b.primary)
        if (primaries.length !== 1 || primaries[0]?.endpointRef !== expected) return []
        const address = parseEndpointAddress(expected)
        return address ? [{ endpointRef: expected, address }] : []
      },
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeAll()
    this.policyDisposer?.()
    delete this.policyDisposer
    this.inFlightSessions.clear()
    this.confirmedEndpoints.clear()
  }

  private subscribeAll(): void {
    this.unsubscribeAll()
    this.subscriptionGeneration += 1
    const gen = this.subscriptionGeneration
    for (const binding of this.bindings) {
      if (!binding.client.check().ok) continue
      const coord = binding.client.coordination
      if (!coord) continue
      const filter = {
        kinds: ['decision.opened', 'decision.escalated'] as const,
        ...(binding.scopeId !== undefined ? { scopeId: binding.scopeId } : {}),
      }
      const unsub = coord.subscribeDecisions(filter, event => {
        this.enqueueWork(this.handleEvent(binding, event, gen))
      })
      const unsubInv = binding.client.onInvalidated(() => {
        unsub()
        this.confirmedEndpoints.delete(binding.participantId)
      })
      this.disposers.push(() => {
        unsub()
        unsubInv()
      })
    }
  }

  private unsubscribeAll(): void {
    this.subscriptionGeneration += 1
    this.inFlightSessions.clear()
    for (const dispose of this.disposers) dispose()
    this.disposers = []
  }

  private isCurrentGeneration(gen: number): boolean {
    return this.isActive() && this.subscriptionGeneration === gen
  }

  private enqueueWork(work: Promise<void>): void {
    const tracked = work
      .catch(() => {
        this.warn('conductable-conductor: event handler failed')
      })
      .finally(() => {
        this.pendingWork.delete(tracked)
      })
    this.pendingWork.add(tracked)
  }

  private isTargetStageActive(binding: ConductorBindingConfig, decision: DecisionV1): boolean {
    if (decision.status !== 'pending') return false
    if (Date.parse(decision.expiresAt) <= Date.parse(this.clock())) return false
    const stage = decision.route[decision.currentStage]
    return stage?.kind === 'conductor' && stage.approverId === binding.participantId
  }

  private async handleEvent(binding: ConductorBindingConfig, event: DecisionEventV1, gen: number): Promise<void> {
    if (!this.isCurrentGeneration(gen) || !binding.client.check().ok) return
    const initial = await this.fetchLiveDecision(binding, event.decisionId)
    if (!this.isCurrentGeneration(gen) || !initial || !this.isTargetStageActive(binding, initial)) return

    const endpointRef = await this.resolveVerifiedEndpoint(binding, gen)
    if (!endpointRef || !this.isCurrentGeneration(gen) || !binding.client.check().ok) return

    // Re-read live Decision after session/binding I/O to ensure it has not escalated, expired, or settled.
    const latest = await this.fetchLiveDecision(binding, event.decisionId)
    if (
      !this.isCurrentGeneration(gen) ||
      !latest ||
      latest.revision !== initial.revision ||
      latest.currentStage !== initial.currentStage ||
      !this.isTargetStageActive(binding, latest)
    ) {
      return
    }

    // Re-verify sole active primary binding immediately before enqueueing to close rotation during getDecision.
    const stillSolePrimary = await this.verifyActivePrimaryBinding(binding, endpointRef)
    if (!stillSolePrimary || !this.isCurrentGeneration(gen) || !binding.client.check().ok) {
      if (!stillSolePrimary && this.confirmedEndpoints.get(binding.participantId)?.endpointRef === endpointRef) {
        this.confirmedEndpoints.delete(binding.participantId)
      }
      return
    }

    const sendRes = await binding.client.messaging.command('send', {
      requestId: deterministicWakeRequestId(latest),
      to: binding.participantId,
      scopeId: latest.scopeId,
      kind: 'request',
      content: [{ kind: 'text', text: formatConductorWakePrompt(latest) }],
      delivery: 'wake',
    })
    if (!sendRes.ok) {
      this.warn(`conductable-conductor: failed to wake ${binding.participantId} (${sendRes.error.code})`)
    }
  }

  private async fetchLiveDecision(binding: ConductorBindingConfig, decisionId: DecisionV1['id']): Promise<DecisionV1 | undefined> {
    const coord = binding.client.coordination
    if (!coord) return undefined
    const res = await coord.query('getDecision', { decisionId })
    return res.ok ? res.value : undefined
  }

  private async resolveVerifiedEndpoint(binding: ConductorBindingConfig, gen: number): Promise<EndpointRef | undefined> {
    const known = this.confirmedEndpoints.get(binding.participantId)
    if (known) {
      // Re-verify active primary binding on cache reuse so rotation to another session never misroutes a wake.
      const stillBound = await this.verifyActivePrimaryBinding(binding, known.endpointRef)
      if (!stillBound) {
        if (this.confirmedEndpoints.get(binding.participantId)?.endpointRef === known.endpointRef) {
          this.confirmedEndpoints.delete(binding.participantId)
        }
        return undefined
      }
      return this.isCurrentGeneration(gen) && binding.client.check().ok ? known.endpointRef : undefined
    }
    return this.ensureConfirmedEndpoint(binding, gen)
  }

  private ensureConfirmedEndpoint(binding: ConductorBindingConfig, gen: number): Promise<EndpointRef | undefined> {
    const existing = this.inFlightSessions.get(binding.participantId)
    if (existing && existing.generation === gen) return existing.promise

    const entry: { readonly generation: number; promise: Promise<EndpointRef | undefined> } = {
      generation: gen,
      promise: Promise.resolve(undefined),
    }
    entry.promise = Promise.resolve()
      .then(async () => {
        if (!this.isCurrentGeneration(gen) || !binding.client.check().ok) return undefined
        const sessionRef = await this.createOrResumeSession(binding)
        if (!sessionRef || !this.isCurrentGeneration(gen) || !binding.client.check().ok) return undefined
        const endpointRef = sessionEndpointRef(sessionRef)
        const bound = await this.verifyActivePrimaryBinding(binding, endpointRef)
        if (!bound || !this.isCurrentGeneration(gen) || !binding.client.check().ok) return undefined
        this.confirmedEndpoints.set(binding.participantId, { sessionRef, endpointRef })
        return endpointRef
      })
      .finally(() => {
        if (this.inFlightSessions.get(binding.participantId) === entry) {
          this.inFlightSessions.delete(binding.participantId)
        }
      })

    this.inFlightSessions.set(binding.participantId, entry)
    return entry.promise
  }

  private async createOrResumeSession(binding: ConductorBindingConfig): Promise<SessionRef | undefined> {
    if (binding.sessionId !== undefined) {
      const res = await binding.client.session.command('resume', {
        sessionId: binding.sessionId,
        requestId: deterministicSessionInitRequestId(binding.participantId, 'resume'),
        ...(binding.adopt !== undefined ? { adopt: binding.adopt } : {}),
        ...(binding.toolAttachmentRef !== undefined ? { toolAttachmentRef: binding.toolAttachmentRef } : {}),
      })
      if (!res.ok || res.value.state !== 'completed') return undefined
      const got = await binding.client.session.query('get', { sessionId: binding.sessionId })
      return got.ok ? got.value.ref : undefined
    }

    const res = await binding.client.session.command('create', {
      providerInstanceId: binding.providerInstanceId,
      requestId: deterministicSessionInitRequestId(binding.participantId, 'create'),
      ...(binding.workspace !== undefined ? { workspace: binding.workspace } : {}),
      ...(binding.title !== undefined ? { title: binding.title } : {}),
      ...(binding.toolAttachmentRef !== undefined ? { toolAttachmentRef: binding.toolAttachmentRef } : {}),
    })
    if (!res.ok || res.value.state !== 'completed') return undefined
    if (res.value.created?.sessionRef) return res.value.created.sessionRef
    if (res.value.sessionId) {
      const got = await binding.client.session.query('get', { sessionId: res.value.sessionId })
      return got.ok ? got.value.ref : undefined
    }
    return undefined
  }

  private async verifyActivePrimaryBinding(binding: ConductorBindingConfig, endpointRef: EndpointRef): Promise<boolean> {
    const primaries: EndpointRef[] = []
    let cursor: Cursor | undefined
    for (;;) {
      const listed = await binding.client.organization.query('bindings', {
        participantId: binding.participantId,
        status: 'active',
        ...(cursor !== undefined ? { cursor } : {}),
      })
      if (!listed.ok) {
        this.warn(`conductable-conductor: failed to verify active bindings for ${binding.participantId} (${listed.error.code})`)
        return false
      }
      for (const item of listed.value.items) {
        if (item.status === 'active' && item.primary) primaries.push(item.endpointRef)
      }
      if (!listed.value.nextCursor) break
      cursor = listed.value.nextCursor
    }
    if (primaries.length === 1 && primaries[0] === endpointRef) return true
    this.warn(`conductable-conductor: endpoint ${endpointRef} is not the sole active primary binding for ${binding.participantId}`)
    return false
  }
}

/** Creates an optional, disable-able `@conductable/conductor` runtime handle (ADR-0011). */
export function createConductorRuntime(options: ConductorRuntimeOptions): ConductorRuntimeHandle {
  const runtime = new ConductorRuntime(options)
  return {
    start: () => runtime.start(),
    setEnabled: enabled => runtime.setEnabled(enabled),
    isActive: () => runtime.isActive(),
    whenIdle: () => runtime.whenIdle(),
    createEndpointRoutingPolicy: fallback => runtime.createEndpointRoutingPolicy(fallback),
    dispose: () => runtime.dispose(),
  }
}
