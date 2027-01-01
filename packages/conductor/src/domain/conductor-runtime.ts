/**
 * Event-driven `@conductable/conductor` runtime using ordinary native DSH sessions (ADR-0011 §§2-5,
 * R05 DEC-01..03, spec pp.12, 26, 28, 32). Optional and disable-able: holds zero business truth,
 * never relays peer messages, and acts strictly through authenticated `BoundClientV1` views.
 */
import type { BoundClientV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  type Disposer,
  type RequestId,
} from '@conductable/api-v1/common'
import type { DecisionEventV1, DecisionV1 } from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { ProviderInstanceId, SessionId, ToolAttachmentRef, WorkspaceRef } from '@conductable/api-v1/session'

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
  /** Optional warning logger for non-fatal wake/session errors. */
  readonly warn?: (message: string) => void
}

/** Runtime handle returned by `createConductorRuntime`. */
export interface ConductorRuntimeHandle {
  /** Activates Decision subscriptions (call last in R08 startup order, after reconciliation). */
  start(): void
  /** Enables or disables conductor automation without touching durable Decisions, tasks, or messages. */
  setEnabled(enabled: boolean): void
  /** Returns true when conductor automation is currently enabled and started. */
  isActive(): boolean
  /** Resolves when all currently queued event handlers have finished (for deterministic tests). */
  whenIdle(): Promise<void>
  /** Unsubscribes all listeners and releases runtime handles cleanly. */
  dispose(): void
}

/** Builds a secret-free wake prompt carrying only opaque identifiers and digests (ADR-0011 §5). */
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
  if (decision.domain !== undefined) parts.push(`domain=${decision.domain}`)
  return parts.join(' ')
}

function deterministicSessionInitRequestId(participantId: ParticipantId): RequestId {
  return asRequestId(`conductor_v1_session_${participantId}`)
}

function deterministicWakeRequestId(decision: DecisionV1): RequestId {
  return asRequestId(`conductor_v1_wake_${decision.id}_r${decision.revision}_s${decision.currentStage}`)
}

class ConductorRuntime {
  private readonly bindings: readonly ConductorBindingConfig[]
  private readonly warn: (msg: string) => void
  private readonly sessionIds = new Map<ParticipantId, SessionId>()
  private readonly inFlightSessions = new Map<ParticipantId, Promise<SessionId | undefined>>()
  private readonly pendingWork = new Set<Promise<void>>()
  private disposers: Disposer[] = []
  private started = false
  private enabled: boolean
  private disposed = false

  constructor(options: ConductorRuntimeOptions) {
    this.bindings = [...options.bindings]
    this.enabled = options.enabled ?? true
    this.warn = options.warn ?? (() => {})
    for (const b of this.bindings) {
      if (b.sessionId) this.sessionIds.set(b.participantId, b.sessionId)
    }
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
  }

  private subscribeAll(): void {
    this.unsubscribeAll()
    for (const binding of this.bindings) {
      const coord = binding.client.coordination
      if (!coord) continue
      const filter = {
        kinds: ['decision.opened', 'decision.escalated'] as const,
        ...(binding.scopeId !== undefined ? { scopeId: binding.scopeId } : {}),
      }
      const unsub = coord.subscribeDecisions(filter, event => {
        this.enqueueWork(this.handleEvent(binding, event))
      })
      const unsubInv = binding.client.onInvalidated(() => {
        unsub()
      })
      this.disposers.push(() => {
        unsub()
        unsubInv()
      })
    }
  }

  private unsubscribeAll(): void {
    for (const dispose of this.disposers) dispose()
    this.disposers = []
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

  private async handleEvent(binding: ConductorBindingConfig, event: DecisionEventV1): Promise<void> {
    if (!this.isActive() || !binding.client.check().ok) return
    const decision = await this.resolveDecision(binding, event)
    if (!decision || decision.status !== 'pending') return

    const activeStage = decision.route[decision.currentStage]
    if (!activeStage || activeStage.kind !== 'conductor' || activeStage.approverId !== binding.participantId) {
      return
    }

    const sessionId = await this.ensureConductorSession(binding)
    if (!sessionId || !this.isActive()) return

    const sendRes = await binding.client.messaging.command('send', {
      requestId: deterministicWakeRequestId(decision),
      to: binding.participantId,
      scopeId: decision.scopeId,
      kind: 'request',
      content: [{ kind: 'text', text: formatConductorWakePrompt(decision) }],
      delivery: 'wake',
    })
    if (!sendRes.ok) {
      this.warn(`conductable-conductor: failed to wake ${binding.participantId} (${sendRes.error.code})`)
    }
  }

  private async resolveDecision(binding: ConductorBindingConfig, event: DecisionEventV1): Promise<DecisionV1 | undefined> {
    if (event.kind === 'decision.opened') return event.decision
    const coord = binding.client.coordination
    if (!coord) return undefined
    const res = await coord.query('getDecision', { decisionId: event.decisionId })
    return res.ok ? res.value : undefined
  }

  private ensureConductorSession(binding: ConductorBindingConfig): Promise<SessionId | undefined> {
    const known = this.sessionIds.get(binding.participantId)
    if (known) return Promise.resolve(known)
    const existing = this.inFlightSessions.get(binding.participantId)
    if (existing) return existing

    const flight = Promise.resolve()
      .then(async () => {
        if (!this.isActive() || !binding.client.check().ok) return undefined
        const reqId = deterministicSessionInitRequestId(binding.participantId)
        const res = await binding.client.session.command('create', {
          providerInstanceId: binding.providerInstanceId,
          requestId: reqId,
          ...(binding.workspace !== undefined ? { workspace: binding.workspace } : {}),
          ...(binding.title !== undefined ? { title: binding.title } : {}),
          ...(binding.toolAttachmentRef !== undefined ? { toolAttachmentRef: binding.toolAttachmentRef } : {}),
        })
        if (!res.ok) {
          this.warn(`conductable-conductor: failed to create DSH session for ${binding.participantId} (${res.error.code})`)
          return undefined
        }
        const sid = res.value.sessionId ?? res.value.created?.sessionRef.id
        if (sid) this.sessionIds.set(binding.participantId, sid)
        return sid
      })
      .finally(() => {
        if (this.inFlightSessions.get(binding.participantId) === flight) {
          this.inFlightSessions.delete(binding.participantId)
        }
      })

    this.inFlightSessions.set(binding.participantId, flight)
    return flight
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
    dispose: () => runtime.dispose(),
  }
}
