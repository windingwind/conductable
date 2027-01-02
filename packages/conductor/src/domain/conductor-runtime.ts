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
import type { DecisionV1 } from '@conductable/api-v1/coordination'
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
  /** Optional callback invoked whenever the number of live subscribed bindings changes (e.g. on invalidation). */
  readonly onActiveBindingsChanged?: (activeCount: number) => void
}

/** Runtime handle returned by `createConductorRuntime`. */
export interface ConductorRuntimeHandle {
  /** Activates Decision subscriptions (call last in R08 startup order, after Stage 5 outbox readiness). */
  start(): void
  /** Enables or disables conductor automation without touching durable Decisions, tasks, or messages. */
  setEnabled(enabled: boolean): void
  /** Returns true when conductor automation is currently enabled and started. */
  isActive(): boolean
  /** Returns the number of bindings currently holding live Decision subscriptions. */
  getActiveBindingCount(): number
  /** Resolves when all currently queued event handlers have finished (for deterministic tests). */
  whenIdle(): Promise<void>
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

function deterministicSessionInitRequestId(participantId: ParticipantId, op: 'create' | 'resume'): RequestId {
  return asRequestId(`conductor_v1_${op}_${participantId}`)
}

function deterministicWakeRequestId(decision: DecisionV1): RequestId {
  return asRequestId(`conductor_v1_wake_${decision.id}_r${decision.revision}_s${decision.currentStage}`)
}

function wakeFenceKey(participantId: ParticipantId, decision: DecisionV1): string {
  return `${participantId}:${decision.id}:r${decision.revision}:s${decision.currentStage}`
}

class ConductorRuntime {
  private readonly bindings: readonly ConductorBindingConfig[]
  private readonly clock: () => IsoTimestamp
  private readonly warn: (msg: string) => void
  private readonly onActiveBindingsChanged: ((activeCount: number) => void) | undefined
  private readonly confirmedEndpoints = new Map<ParticipantId, { readonly sessionRef: SessionRef; readonly endpointRef: EndpointRef }>()
  private readonly inFlightSessions = new Map<
    ParticipantId,
    { readonly generation: number; promise: Promise<EndpointRef | undefined> }
  >()
  private readonly pendingWork = new Set<Promise<void>>()
  private readonly activeBindingIds = new Set<ParticipantId>()
  private readonly inFlightWakeKeys = new Set<string>()
  private readonly wokenStageKeys = new Set<string>()
  private disposers: Disposer[] = []
  private subscriptionGeneration = 0
  private started = false
  private enabled: boolean
  private disposed = false

  constructor(options: ConductorRuntimeOptions) {
    this.bindings = [...options.bindings]
    this.enabled = options.enabled ?? true
    this.clock = options.clock ?? (() => new Date().toISOString() as IsoTimestamp)
    this.warn = options.warn ?? (() => {})
    this.onActiveBindingsChanged = options.onActiveBindingsChanged
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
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

  getActiveBindingCount(): number {
    return this.activeBindingIds.size
  }

  async whenIdle(): Promise<void> {
    while (this.pendingWork.size > 0) {
      await Promise.all(Array.from(this.pendingWork))
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribeAll()
    this.inFlightSessions.clear()
    this.confirmedEndpoints.clear()
    this.inFlightWakeKeys.clear()
    this.wokenStageKeys.clear()
  }

  private subscribeAll(): void {
    this.unsubscribeAll()
    this.subscriptionGeneration += 1
    const gen = this.subscriptionGeneration
    try {
      for (const binding of this.bindings) {
        if (!binding.client.check().ok) continue
        const coord = binding.client.coordination
        if (!coord) continue
        const filter = {
          kinds: ['decision.opened', 'decision.escalated'] as const,
          ...(binding.scopeId !== undefined ? { scopeId: binding.scopeId } : {}),
        }
        const unsub = coord.subscribeDecisions(filter, event => {
          this.enqueueWork(this.wakeDecision(binding, event.decisionId, gen))
        })
        this.disposers.push(unsub)
        const unsubInv = binding.client.onInvalidated(() => {
          unsub()
          this.confirmedEndpoints.delete(binding.participantId)
          if (this.activeBindingIds.delete(binding.participantId)) {
            try {
              this.onActiveBindingsChanged?.(this.activeBindingIds.size)
            } catch {
              // Isolate status-observer errors during invalidation.
            }
          }
        })
        this.disposers.push(unsubInv)
        this.activeBindingIds.add(binding.participantId)
        this.enqueueWork(this.scanPendingDecisions(binding, gen))
      }
    } catch (err) {
      this.unsubscribeAll()
      throw err
    }
  }

  private unsubscribeAll(): void {
    this.subscriptionGeneration += 1
    this.inFlightSessions.clear()
    this.activeBindingIds.clear()
    const current = this.disposers
    this.disposers = []
    for (const dispose of current) {
      try {
        dispose()
      } catch {
        try {
          this.warn('conductable-conductor: subscription cleanup failed')
        } catch {
          // Isolate logger failures so remaining subscriptions always unwind.
        }
      }
    }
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

  private async scanPendingDecisions(binding: ConductorBindingConfig, gen: number): Promise<void> {
    if (!this.isCurrentGeneration(gen) || !binding.client.check().ok) return
    const coord = binding.client.coordination
    if (!coord || typeof coord.query !== 'function') return
    let cursor: Cursor | undefined
    for (;;) {
      if (!this.isCurrentGeneration(gen) || !binding.client.check().ok) return
      let page: Awaited<ReturnType<typeof coord.query<'listPendingDecisions'>>>
      try {
        page = await coord.query('listPendingDecisions', {
          status: 'pending',
          ...(binding.scopeId !== undefined ? { scopeId: binding.scopeId } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        })
      } catch {
        this.warn(`conductable-conductor: startup pending-decision scan failed for ${binding.participantId}`)
        return
      }
      if (!page.ok) {
        this.warn(
          `conductable-conductor: startup pending-decision scan unavailable for ${binding.participantId} (${page.error.code})`,
        )
        return
      }
      for (const decision of page.value.items) {
        if (!this.isCurrentGeneration(gen) || !binding.client.check().ok) return
        if (!this.isTargetStageActive(binding, decision)) continue
        await this.wakeDecision(binding, decision.id, gen)
      }
      if (!page.value.nextCursor) break
      cursor = page.value.nextCursor
    }
  }

  private async wakeDecision(
    binding: ConductorBindingConfig,
    decisionId: DecisionV1['id'],
    gen: number,
  ): Promise<void> {
    if (!this.isCurrentGeneration(gen) || !binding.client.check().ok) return
    const initial = await this.fetchLiveDecision(binding, decisionId)
    if (!this.isCurrentGeneration(gen) || !initial || !this.isTargetStageActive(binding, initial)) return

    const initialKey = wakeFenceKey(binding.participantId, initial)
    if (this.inFlightWakeKeys.has(initialKey) || this.wokenStageKeys.has(initialKey)) return

    const endpointRef = await this.resolveVerifiedEndpoint(binding, gen)
    if (!endpointRef || !this.isCurrentGeneration(gen) || !binding.client.check().ok) return

    // Re-read live Decision after session/binding I/O to ensure it has not escalated, expired, or settled.
    const latest = await this.fetchLiveDecision(binding, decisionId)
    if (
      !this.isCurrentGeneration(gen) ||
      !latest ||
      latest.revision !== initial.revision ||
      latest.currentStage !== initial.currentStage ||
      !this.isTargetStageActive(binding, latest)
    ) {
      return
    }

    const fenceKey = wakeFenceKey(binding.participantId, latest)
    if (this.inFlightWakeKeys.has(fenceKey) || this.wokenStageKeys.has(fenceKey)) return

    // Re-verify sole active primary binding immediately before enqueueing to close rotation during getDecision.
    const stillSolePrimary = await this.verifyActivePrimaryBinding(binding, endpointRef)
    if (!stillSolePrimary || !this.isCurrentGeneration(gen) || !binding.client.check().ok) {
      if (!stillSolePrimary && this.confirmedEndpoints.get(binding.participantId)?.endpointRef === endpointRef) {
        this.confirmedEndpoints.delete(binding.participantId)
      }
      return
    }

    if (this.inFlightWakeKeys.has(fenceKey) || this.wokenStageKeys.has(fenceKey)) return
    this.inFlightWakeKeys.add(fenceKey)
    try {
      const sendRes = await binding.client.messaging.command('send', {
        requestId: deterministicWakeRequestId(latest),
        to: binding.participantId,
        scopeId: latest.scopeId,
        kind: 'request',
        content: [{ kind: 'text', text: formatConductorWakePrompt(latest) }],
        delivery: 'wake',
      })
      if (sendRes.ok) {
        this.wokenStageKeys.add(fenceKey)
      } else {
        this.warn(`conductable-conductor: failed to wake ${binding.participantId} (${sendRes.error.code})`)
      }
    } finally {
      this.inFlightWakeKeys.delete(fenceKey)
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
    getActiveBindingCount: () => runtime.getActiveBindingCount(),
    whenIdle: () => runtime.whenIdle(),
    dispose: () => runtime.dispose(),
  }
}
