/**
 * Behavior tests for `@conductable/conductor` runtime and Cordis plugin (ADR-0011 §§2-5, R05 DEC-01..03):
 * - R08 Stage 5 readiness gate in `apply(ctx, config)` (0 subscriptions until ready; cancelled on dispose)
 * - >=2 nested DSH conductor levels with read-only active-primary binding verification (never calls bindEndpoint)
 * - Rejects `in-doubt` create receipts and unbound sessions without caching or waking
 * - Re-verifies active primary binding on cache reuse so rotation to another session never misroutes a wake
 * - Re-reads live Decision after session/binding I/O (blocks wake if escalated to human or expired in flight)
 * - Subscription generation fencing across disable/re-enable during both `create` and `bindings` queries
 * - Sanitizes `domain` so free-form prose/newlines never enter durable wake messages
 * - `onInvalidated` teardown.
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import type { BoundClientV1 } from '@conductable/api-v1/access'
import {
  ok,
  type IsoTimestamp,
  type RequestId,
  type ResultV1,
  type Revision,
} from '@conductable/api-v1/common'
import {
  asDecisionId,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionEventV1,
  type DecisionV1,
} from '@conductable/api-v1/coordination'
import type { SendRequestV1 } from '@conductable/api-v1/messaging'
import type { BindEndpointInputV1, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type SessionCommandReceiptV1,
  type SessionRef,
  type ToolAttachmentRef,
} from '@conductable/api-v1/session'
import { apply, createConductorRuntime, type ConductorBindingConfig } from '../index.js'

const DSH_PID = asProviderInstanceId('provider-dsh:local')
const WORKER_TARGET: SessionRef = {
  id: toSessionId(DSH_PID, asNativeSessionId('worker-1')),
  providerInstanceId: DSH_PID,
  nativeId: asNativeSessionId('worker-1'),
}
const SCOPE = 'scope-eng' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const DIR_P = 'part-director' as ParticipantId
const HUMAN_P = 'part-human-sec' as ParticipantId
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

interface FakeBus {
  readonly decisions: Map<string, DecisionV1>
  readonly sessions: Map<string, SessionRef>
  readonly activeBindings: Map<ParticipantId, EndpointRef>
  readonly listeners: Set<DecisionEventListenerV1>
  readonly sessionCreates: Array<{ participantId: ParticipantId; input: Record<string, unknown> }>
  readonly sessionResumes: Array<{ participantId: ParticipantId; input: Record<string, unknown> }>
  readonly bindCalls: BindEndpointInputV1[]
  readonly wakeSends: Array<{ participantId: ParticipantId; input: SendRequestV1; endpointAtSend: EndpointRef | undefined }>
  createState: SessionCommandReceiptV1['state']
  /** Simulates ADR-0006 `resolver.confirm` binding the newly created session as active primary. */
  bindOnCreate: boolean
  beforeCreate?: () => Promise<void>
  beforeBindings?: () => Promise<void>
  makeClient(participantId: ParticipantId): { client: BoundClientV1; invalidate: () => void }
  emitDecisionEvent(event: DecisionEventV1): void
}

function createFakeBus(): FakeBus {
  const decisions = new Map<string, DecisionV1>()
  const sessions = new Map<string, SessionRef>()
  const activeBindings = new Map<ParticipantId, EndpointRef>()
  const listeners = new Set<DecisionEventListenerV1>()
  const sessionCreates: Array<{ participantId: ParticipantId; input: Record<string, unknown> }> = []
  const sessionResumes: Array<{ participantId: ParticipantId; input: Record<string, unknown> }> = []
  const bindCalls: BindEndpointInputV1[] = []
  const wakeSends: Array<{ participantId: ParticipantId; input: SendRequestV1; endpointAtSend: EndpointRef | undefined }> = []
  const invalidatorsByParticipant = new Map<ParticipantId, Set<() => void>>()
  let seq = 0

  const bus: FakeBus = {
    decisions,
    sessions,
    activeBindings,
    listeners,
    sessionCreates,
    sessionResumes,
    bindCalls,
    wakeSends,
    createState: 'completed',
    bindOnCreate: true,
    makeClient(participantId: ParticipantId) {
      let valid = true
      const invListeners = new Set<() => void>()
      const invalidate = (): void => {
        if (!valid) return
        valid = false
        for (const fn of invListeners) fn()
        invListeners.clear()
      }
      let pSet = invalidatorsByParticipant.get(participantId)
      if (!pSet) {
        pSet = new Set()
        invalidatorsByParticipant.set(participantId, pSet)
      }
      pSet.add(invalidate)

      const client = {
        check: () => (valid ? ok(undefined) : { ok: false, error: { code: 'FORBIDDEN', message: 'invalidated' } }),
        onInvalidated: (fn: () => void) => {
          invListeners.add(fn)
          return () => { invListeners.delete(fn) }
        },
        organization: {
          query: async (name: string, input: { participantId?: ParticipantId; endpointRef?: EndpointRef }) => {
            if (name === 'bindings' && input.participantId) {
              if (bus.beforeBindings) await bus.beforeBindings()
              const ep = activeBindings.get(input.participantId)
              const matched = ep !== undefined && (input.endpointRef === undefined || input.endpointRef === ep)
              const items = matched ? [{ endpointRef: ep, primary: true, status: 'active' }] : []
              return ok({ items, total: items.length })
            }
            return ok({ items: [], total: 0 })
          },
          command: async (name: string, input: BindEndpointInputV1) => {
            if (name === 'bindEndpoint') {
              bindCalls.push(input)
              if (input.replaceActiveExecution) {
                for (const fn of invalidatorsByParticipant.get(input.participantId) ?? []) fn()
              }
              activeBindings.set(input.participantId, input.endpointRef)
              return ok({ requestId: input.requestId, bindingId: 'b-1', epoch: 2, replayed: false })
            }
            return ok({ replayed: false })
          },
          subscribe: () => () => {},
        },
        session: {
          query: async (name: string, input: { sessionId?: string }) => {
            if (name === 'get' && input.sessionId) {
              const ref = sessions.get(input.sessionId)
              return ref ? ok({ ref }) : { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }
            }
            return ok({ items: [], total: 0 })
          },
          command: async (name: string, input: Record<string, unknown>): Promise<ResultV1<SessionCommandReceiptV1>> => {
            if (name === 'create') {
              sessionCreates.push({ participantId, input })
              if (bus.beforeCreate) await bus.beforeCreate()
              seq += 1
              const nid = asNativeSessionId(`cond-${participantId}-${seq}`)
              const sid = toSessionId(DSH_PID, nid)
              const ref: SessionRef = { id: sid, providerInstanceId: DSH_PID, nativeId: nid }
              sessions.set(sid, ref)
              if (bus.createState === 'completed' && bus.bindOnCreate) {
                activeBindings.set(participantId, `${DSH_PID}:${nid}` as EndpointRef)
              }
              return ok({
                requestId: input['requestId'] as RequestId,
                operation: 'create',
                payloadDigest: 'sha256:c' as never,
                state: bus.createState,
                sessionId: sid,
                created: { sessionRef: ref, nativeState: 'created' },
                createdAt: T0,
                updatedAt: T0,
                replayed: false,
              })
            }
            if (name === 'resume') {
              sessionResumes.push({ participantId, input })
              return ok({
                requestId: input['requestId'] as RequestId,
                operation: 'resume',
                payloadDigest: 'sha256:r' as never,
                state: 'completed',
                sessionId: input['sessionId'] as SessionRef['id'],
                createdAt: T0,
                updatedAt: T0,
                replayed: false,
              })
            }
            return ok({
              requestId: input['requestId'] as RequestId,
              operation: name as never,
              payloadDigest: 'sha256:o' as never,
              state: 'completed',
              createdAt: T0,
              updatedAt: T0,
              replayed: false,
            })
          },
          subscribe: () => () => {},
        },
        messaging: {
          query: async () => ok({ items: [], total: 0 }),
          command: async (_name: string, input: SendRequestV1) => {
            wakeSends.push({ participantId, input, endpointAtSend: activeBindings.get(input.to) })
            return ok({ messageId: 'm-1', deliveryIds: ['d-1'], replayed: false })
          },
          subscribe: () => () => {},
        },
        coordination: {
          query: async (name: string, input: { decisionId: string }) => {
            if (name === 'getDecision') {
              const d = decisions.get(input.decisionId)
              return d ? ok(d) : { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }
            }
            return ok({ items: [], total: 0 })
          },
          command: async () => ok({ replayed: false }),
          subscribe: () => () => {},
          subscribeDecisions: (_filter: DecisionEventFilterV1, listener: DecisionEventListenerV1) => {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
        },
      } as unknown as BoundClientV1
      return { client, invalidate }
    },
    emitDecisionEvent(ev: DecisionEventV1) {
      for (const l of Array.from(listeners)) l(ev)
    },
  }
  return bus
}

function makeDecision(stage: number, rev: number, domain = 'security', id = 'dec-nested-1'): DecisionV1 {
  return {
    id: asDecisionId(id),
    requester: WORKER_P,
    scopeId: SCOPE,
    target: WORKER_TARGET,
    nativeRequestId: 'nr-1',
    actionDigest: 'sha256:safe-digest',
    sessionGeneration: 1,
    route: [
      { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', domain },
      { stageIndex: 1, approverId: DIR_P, kind: 'conductor', domain },
      { stageIndex: 2, approverId: HUMAN_P, kind: 'human', domain },
    ],
    currentStage: stage,
    revision: rev as Revision,
    expiresAt: EXP,
    status: 'pending',
    applyState: 'not-applied',
    domain,
    createdAt: T0,
    updatedAt: T0,
  }
}

describe('ConductorRuntime & Cordis plugin (R05 DEC-01..03, ADR-0011)', () => {
  it('gates Cordis apply() on Stage 5 outbox readiness and cancels cleanly if disposed before ready', async () => {
    const bus = createFakeBus()
    const lead = bus.makeClient(LEAD_P)
    let releaseReady!: () => void
    const readyPromise = new Promise<void>(r => { releaseReady = r })
    const cleanups: Array<() => void> = []
    const fakeCtx = { effect: (fn: () => () => void) => { cleanups.push(fn()) } } as unknown as Context

    apply(fakeCtx, {
      testBindings: [{ participantId: LEAD_P, client: lead.client, providerInstanceId: DSH_PID }],
      awaitOutboxReady: () => readyPromise,
    })
    expect(bus.listeners.size).toBe(0)
    releaseReady()
    await readyPromise
    await Promise.resolve()
    await Promise.resolve()
    expect(bus.listeners.size).toBe(1)
    for (const c of cleanups) c()
    expect(bus.listeners.size).toBe(0)

    let releaseReady2!: () => void
    const readyPromise2 = new Promise<void>(r => { releaseReady2 = r })
    const cleanups2: Array<() => void> = []
    apply(
      { effect: (fn: () => () => void) => { cleanups2.push(fn()) } } as unknown as Context,
      {
        testBindings: [{ participantId: LEAD_P, client: lead.client, providerInstanceId: DSH_PID }],
        awaitOutboxReady: () => readyPromise2,
      },
    )
    for (const c of cleanups2) c()
    releaseReady2()
    await readyPromise2
    await Promise.resolve()
    expect(bus.listeners.size).toBe(0)
  })

  it('verifies active primary binding without calling bindEndpoint, wakes >=2 levels, rejects in-doubt/unbound/rotated sessions, and skips human stages', async () => {
    const bus = createFakeBus()
    const dirNid = asNativeSessionId('dir-existing')
    const dirSid = toSessionId(DSH_PID, dirNid)
    bus.sessions.set(dirSid, { id: dirSid, providerInstanceId: DSH_PID, nativeId: dirNid })
    bus.activeBindings.set(DIR_P, 'provider-dsh:local:dir-existing' as EndpointRef)

    const lead = bus.makeClient(LEAD_P)
    const dir = bus.makeClient(DIR_P)
    const bindings: readonly ConductorBindingConfig[] = [
      { participantId: LEAD_P, client: lead.client, providerInstanceId: DSH_PID, toolAttachmentRef: 'att-lead' as ToolAttachmentRef },
      { participantId: DIR_P, client: dir.client, providerInstanceId: DSH_PID, sessionId: dirSid, toolAttachmentRef: 'att-dir' as ToolAttachmentRef },
    ]
    const runtime = createConductorRuntime({ bindings, clock: () => T0 })

    try {
      runtime.start()

      // In-doubt create must NOT cache or wake.
      bus.createState = 'in-doubt'
      const d0 = makeDecision(0, 0)
      bus.decisions.set(d0.id, d0)
      bus.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 1,
        occurredAt: T0,
        decisionId: d0.id,
        revision: 0 as Revision,
        decision: d0,
      })
      await runtime.whenIdle()
      expect(bus.wakeSends).toHaveLength(0)

      // Unbound completed create (activeBindings still points to OLD) must fail closed without calling bindEndpoint!
      bus.createState = 'completed'
      bus.bindOnCreate = false
      bus.activeBindings.set(LEAD_P, 'provider-dsh:local:OLD' as EndpointRef)
      bus.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 2,
        occurredAt: T0,
        decisionId: d0.id,
        revision: 0 as Revision,
        decision: d0,
      })
      await runtime.whenIdle()
      expect(bus.bindCalls).toHaveLength(0)
      expect(bus.activeBindings.get(LEAD_P)).toBe('provider-dsh:local:OLD')
      expect(lead.client.check().ok).toBe(true)
      expect(bus.wakeSends).toHaveLength(0)

      // Completed create bound by ADR-0006 confirm wakes Decision 1 AND subsequent Decision 2 without revoking client.
      bus.bindOnCreate = true
      bus.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 3,
        occurredAt: T0,
        decisionId: d0.id,
        revision: 0 as Revision,
        decision: d0,
      })
      await runtime.whenIdle()
      expect(bus.wakeSends).toHaveLength(1)
      expect(bus.wakeSends[0]?.endpointAtSend).toBe('provider-dsh:local:cond-part-lead-3')
      expect(bus.bindCalls).toHaveLength(0)
      expect(lead.client.check().ok).toBe(true)

      const d0Next = makeDecision(0, 0, 'security', 'dec-nested-2')
      bus.decisions.set(d0Next.id, d0Next)
      bus.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 4,
        occurredAt: T0,
        decisionId: d0Next.id,
        revision: 0 as Revision,
        decision: d0Next,
      })
      await runtime.whenIdle()
      expect(bus.wakeSends).toHaveLength(2)
      expect(bus.wakeSends[1]?.endpointAtSend).toBe('provider-dsh:local:cond-part-lead-3')

      // Rotation to OTHER after caching: cache reuse MUST re-verify active primary binding and NOT wake OTHER!
      bus.activeBindings.set(LEAD_P, 'provider-dsh:local:OTHER' as EndpointRef)
      const d0Rotated = makeDecision(0, 0, 'security', 'dec-nested-3')
      bus.decisions.set(d0Rotated.id, d0Rotated)
      bus.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 5,
        occurredAt: T0,
        decisionId: d0Rotated.id,
        revision: 0 as Revision,
        decision: d0Rotated,
      })
      await runtime.whenIdle()
      expect(bus.wakeSends).toHaveLength(2)
      expect(bus.bindCalls).toHaveLength(0)

      // Stage 1 (Director with pre-bound sessionId): resumes with toolAttachmentRef and wakes dir-existing.
      const d1 = makeDecision(1, 1)
      bus.decisions.set(d1.id, d1)
      bus.emitDecisionEvent({
        kind: 'decision.escalated',
        source: 'conductable-coordination',
        sequence: 6,
        occurredAt: T0,
        decisionId: d1.id,
        revision: 1 as Revision,
        fromStage: 0,
        toStage: 1,
        reason: 'escalate',
      })
      await runtime.whenIdle()
      expect(bus.sessionResumes).toHaveLength(1)
      expect(bus.sessionResumes[0]?.input['toolAttachmentRef']).toBe('att-dir')
      expect(bus.wakeSends).toHaveLength(3)
      expect(bus.wakeSends[2]?.endpointAtSend).toBe('provider-dsh:local:dir-existing')

      // Stage 2 (Human): zero additional wakes.
      const d2 = makeDecision(2, 2)
      bus.decisions.set(d2.id, d2)
      bus.emitDecisionEvent({
        kind: 'decision.escalated',
        source: 'conductable-coordination',
        sequence: 7,
        occurredAt: T0,
        decisionId: d2.id,
        revision: 2 as Revision,
        fromStage: 1,
        toStage: 2,
        reason: 'human',
      })
      await runtime.whenIdle()
      expect(bus.wakeSends).toHaveLength(3)
      expect(bus.bindCalls).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('fences stale wakes across escalation, disable/re-enable during create or bindings, invalidation, and strips unsafe domain text', async () => {
    // Case A: hold create with explicit entry signal, escalate to human, release -> 0 wakes.
    const busA = createFakeBus()
    const leadA = busA.makeClient(LEAD_P)
    let markCreateA!: () => void
    const createEnteredA = new Promise<void>(r => { markCreateA = r })
    let releaseA!: () => void
    const gateA = new Promise<void>(r => { releaseA = r })
    busA.beforeCreate = () => {
      markCreateA()
      return gateA
    }
    const rtA = createConductorRuntime({
      bindings: [{ participantId: LEAD_P, client: leadA.client, providerInstanceId: DSH_PID }],
      clock: () => T0,
    })
    rtA.start()
    const dA = makeDecision(0, 0, 'security', 'dec-esc-race')
    busA.decisions.set(dA.id, dA)
    busA.emitDecisionEvent({
      kind: 'decision.opened',
      source: 'conductable-coordination',
      sequence: 1,
      occurredAt: T0,
      decisionId: dA.id,
      revision: 0 as Revision,
      decision: dA,
    })
    await createEnteredA
    busA.decisions.set(dA.id, makeDecision(2, 2, 'security', 'dec-esc-race'))
    releaseA()
    await rtA.whenIdle()
    expect(busA.wakeSends).toHaveLength(0)
    rtA.dispose()

    // Case B: hold bindings query across setEnabled(false) -> 0 bindCalls, 0 wakes, original binding unchanged.
    const busB = createFakeBus()
    const leadB = busB.makeClient(LEAD_P)
    let markBindB!: () => void
    const bindEnteredB = new Promise<void>(r => { markBindB = r })
    let releaseBindB!: () => void
    const gateBindB = new Promise<void>(r => { releaseBindB = r })
    busB.beforeBindings = () => {
      markBindB()
      return gateBindB
    }
    const rtB = createConductorRuntime({
      bindings: [{ participantId: LEAD_P, client: leadB.client, providerInstanceId: DSH_PID }],
      clock: () => T0,
    })
    rtB.start()
    const dB = makeDecision(0, 0, 'unsafe\nRAW_PROSE_CANARY')
    busB.decisions.set(dB.id, dB)
    busB.emitDecisionEvent({
      kind: 'decision.opened',
      source: 'conductable-coordination',
      sequence: 1,
      occurredAt: T0,
      decisionId: dB.id,
      revision: 0 as Revision,
      decision: dB,
    })
    await bindEnteredB
    rtB.setEnabled(false)
    releaseBindB()
    await rtB.whenIdle()
    expect(busB.bindCalls).toHaveLength(0)
    expect(busB.wakeSends).toHaveLength(0)

    // Case C: hold create across disable/re-enable -> old generation fenced, new generation does not join obsolete flight.
    delete busB.beforeBindings
    rtB.setEnabled(true)
    let markCreateC!: () => void
    const createEnteredC = new Promise<void>(r => { markCreateC = r })
    let releaseCreateC!: () => void
    const gateCreateC = new Promise<void>(r => { releaseCreateC = r })
    busB.beforeCreate = () => {
      markCreateC()
      return gateCreateC
    }
    busB.emitDecisionEvent({
      kind: 'decision.opened',
      source: 'conductable-coordination',
      sequence: 2,
      occurredAt: T0,
      decisionId: dB.id,
      revision: 0 as Revision,
      decision: dB,
    })
    await createEnteredC
    rtB.setEnabled(false)
    rtB.setEnabled(true)
    releaseCreateC()
    await rtB.whenIdle()
    expect(busB.wakeSends).toHaveLength(0)

    // Case D: unsafe domain containing newline/canary text is stripped from durable wake prompt.
    delete busB.beforeCreate
    busB.emitDecisionEvent({
      kind: 'decision.opened',
      source: 'conductable-coordination',
      sequence: 3,
      occurredAt: T0,
      decisionId: dB.id,
      revision: 0 as Revision,
      decision: dB,
    })
    await rtB.whenIdle()
    expect(busB.wakeSends).toHaveLength(1)
    const promptText = busB.wakeSends[0]?.input.content[0]?.kind === 'text' ? busB.wakeSends[0].input.content[0].text : ''
    expect(promptText).not.toContain('RAW_PROSE_CANARY')
    expect(promptText).not.toContain('\n')

    // Case E: onInvalidated tears down subscription immediately.
    leadB.invalidate()
    expect(busB.listeners.size).toBe(0)
    rtB.dispose()
  })
})
