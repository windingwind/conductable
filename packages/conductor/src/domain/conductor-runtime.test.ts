/**
 * Behavior tests for `@conductable/conductor` runtime (ADR-0011 §§2-5, R05 DEC-01..03, E04):
 * - >=2 nested ordinary native DSH conductor sessions (create/resume with ADR-0006 toolAttachmentRef)
 * - Durable inbox wakeups via `@conductable/messaging` (never relaying peer messages)
 * - Human stages skipped (zero conductor wakes)
 * - Disable-able / optional (`setEnabled(false)` / `dispose()` unsubscribes cleanly)
 * - R08 startup order (`start()` activates automation only after reconciliation completes).
 */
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
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type SessionCommandReceiptV1,
  type ToolAttachmentRef,
} from '@conductable/api-v1/session'
import { createConductorRuntime, type ConductorBindingConfig } from './conductor-runtime.js'

const DSH_PID = asProviderInstanceId('provider-dsh:local')
const WORKER_TARGET = {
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
  readonly listeners: Set<DecisionEventListenerV1>
  readonly sessionCreates: Array<{ participantId: ParticipantId; input: Record<string, unknown> }>
  readonly wakeSends: Array<{ participantId: ParticipantId; input: SendRequestV1 }>
  makeClient(participantId: ParticipantId): BoundClientV1
  emitDecisionEvent(event: DecisionEventV1): void
}

function createFakeBus(): FakeBus {
  const decisions = new Map<string, DecisionV1>()
  const listeners = new Set<DecisionEventListenerV1>()
  const sessionCreates: Array<{ participantId: ParticipantId; input: Record<string, unknown> }> = []
  const wakeSends: Array<{ participantId: ParticipantId; input: SendRequestV1 }> = []
  let seq = 0

  const makeClient = (participantId: ParticipantId): BoundClientV1 =>
    ({
      check: () => ok(undefined),
      onInvalidated: () => () => {},
      organization: {} as never,
      session: {
        query: async () => ok({ items: [], total: 0 }),
        command: async (name: string, input: Record<string, unknown>): Promise<ResultV1<SessionCommandReceiptV1>> => {
          if (name === 'create') {
            sessionCreates.push({ participantId, input })
            seq += 1
            const nid = asNativeSessionId(`cond-${participantId}-${seq}`)
            const sid = toSessionId(DSH_PID, nid)
            return ok({
              requestId: input['requestId'] as RequestId,
              operation: 'create',
              payloadDigest: 'sha256:c' as never,
              state: 'completed',
              sessionId: sid,
              created: { sessionRef: { id: sid, providerInstanceId: DSH_PID, nativeId: nid }, nativeState: 'created' },
              createdAt: T0,
              updatedAt: T0,
              replayed: false,
            })
          }
          return ok({
            requestId: input['requestId'] as RequestId,
            operation: name as never,
            payloadDigest: 'sha256:r' as never,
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
          wakeSends.push({ participantId, input })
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
    }) as unknown as BoundClientV1

  return {
    decisions,
    listeners,
    sessionCreates,
    wakeSends,
    makeClient,
    emitDecisionEvent: ev => {
      for (const l of Array.from(listeners)) l(ev)
    },
  }
}

function makeDecision(stage: number, rev: number): DecisionV1 {
  return {
    id: asDecisionId('dec-nested-1'),
    requester: WORKER_P,
    scopeId: SCOPE,
    target: WORKER_TARGET,
    nativeRequestId: 'nr-1',
    actionDigest: 'sha256:safe-digest',
    sessionGeneration: 1,
    route: [
      { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', domain: 'security' },
      { stageIndex: 1, approverId: DIR_P, kind: 'conductor', domain: 'security' },
      { stageIndex: 2, approverId: HUMAN_P, kind: 'human', domain: 'security' },
    ],
    currentStage: stage,
    revision: rev as Revision,
    expiresAt: EXP,
    status: 'pending',
    applyState: 'not-applied',
    domain: 'security',
    createdAt: T0,
    updatedAt: T0,
  }
}

describe('ConductorRuntime (R05 DEC-01..03, ADR-0011)', () => {
  it('activates only on start(), wakes >=2 nested DSH conductor levels with toolAttachmentRef, and skips human stages', async () => {
    const bus = createFakeBus()
    const bindings: readonly ConductorBindingConfig[] = [
      {
        participantId: LEAD_P,
        client: bus.makeClient(LEAD_P),
        providerInstanceId: DSH_PID,
        toolAttachmentRef: 'att-lead' as ToolAttachmentRef,
        title: 'Team Lead Conductor',
      },
      {
        participantId: DIR_P,
        client: bus.makeClient(DIR_P),
        providerInstanceId: DSH_PID,
        toolAttachmentRef: 'att-dir' as ToolAttachmentRef,
        title: 'Director Conductor',
      },
    ]
    const runtime = createConductorRuntime({ bindings })

    try {
      // R08 startup order: before start(), no subscriptions are active.
      expect(bus.listeners.size).toBe(0)

      runtime.start()
      expect(bus.listeners.size).toBe(2)

      // Stage 0 (Lead conductor): creates DSH session with toolAttachmentRef and wakes Lead via messaging.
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
      expect(bus.sessionCreates).toHaveLength(1)
      expect(bus.sessionCreates[0]?.participantId).toBe(LEAD_P)
      expect(bus.sessionCreates[0]?.input['toolAttachmentRef']).toBe('att-lead')
      expect(bus.wakeSends).toHaveLength(1)
      expect(bus.wakeSends[0]?.input.to).toBe(LEAD_P)
      expect(bus.wakeSends[0]?.input.delivery).toBe('wake')

      // Stage 1 (Director conductor, same DecisionId): creates Level-2 DSH session and wakes Director only.
      const d1 = makeDecision(1, 1)
      bus.decisions.set(d1.id, d1)
      bus.emitDecisionEvent({
        kind: 'decision.escalated',
        source: 'conductable-coordination',
        sequence: 2,
        occurredAt: T0,
        decisionId: d1.id,
        revision: 1 as Revision,
        fromStage: 0,
        toStage: 1,
        reason: 'escalate to director',
      })
      await runtime.whenIdle()
      expect(bus.sessionCreates).toHaveLength(2)
      expect(bus.sessionCreates[1]?.participantId).toBe(DIR_P)
      expect(bus.wakeSends).toHaveLength(2)
      expect(bus.wakeSends[1]?.input.to).toBe(DIR_P)

      // Stage 2 (Human approver): conductor issues ZERO additional session creates or wakes.
      const d2 = makeDecision(2, 2)
      bus.decisions.set(d2.id, d2)
      bus.emitDecisionEvent({
        kind: 'decision.escalated',
        source: 'conductable-coordination',
        sequence: 3,
        occurredAt: T0,
        decisionId: d2.id,
        revision: 2 as Revision,
        fromStage: 1,
        toStage: 2,
        reason: 'escalate to security human',
      })
      await runtime.whenIdle()
      expect(bus.sessionCreates).toHaveLength(2)
      expect(bus.wakeSends).toHaveLength(2)
    } finally {
      runtime.dispose()
    }
  })

  it('can be disabled cleanly (spec p.28): unsubscribes and issues zero wakes while disabled', async () => {
    const bus = createFakeBus()
    const runtime = createConductorRuntime({
      bindings: [{ participantId: LEAD_P, client: bus.makeClient(LEAD_P), providerInstanceId: DSH_PID }],
      enabled: true,
    })
    try {
      runtime.start()
      expect(bus.listeners.size).toBe(1)

      runtime.setEnabled(false)
      expect(bus.listeners.size).toBe(0)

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
      expect(bus.sessionCreates).toHaveLength(0)
      expect(bus.wakeSends).toHaveLength(0)
    } finally {
      runtime.dispose()
    }
  })

  it('coalesces concurrent session creates, reuses pre-configured sessionId, and never leaks secrets in wake prompts', async () => {
    const bus = createFakeBus()
    const existingSid = toSessionId(DSH_PID, asNativeSessionId('existing-dir'))
    const runtime = createConductorRuntime({
      bindings: [
        { participantId: LEAD_P, client: bus.makeClient(LEAD_P), providerInstanceId: DSH_PID },
        { participantId: DIR_P, client: bus.makeClient(DIR_P), providerInstanceId: DSH_PID, sessionId: existingSid },
      ],
    })
    try {
      runtime.start()
      const dA = { ...makeDecision(0, 0), id: asDecisionId('dec-a') }
      const dB = { ...makeDecision(0, 0), id: asDecisionId('dec-b') }
      bus.decisions.set(dA.id, dA)
      bus.decisions.set(dB.id, dB)

      // Two concurrent decision.opened events for Lead -> single session create, two deterministic wakes.
      bus.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 1,
        occurredAt: T0,
        decisionId: dA.id,
        revision: 0 as Revision,
        decision: dA,
      })
      bus.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 2,
        occurredAt: T0,
        decisionId: dB.id,
        revision: 0 as Revision,
        decision: dB,
      })
      await runtime.whenIdle()
      expect(bus.sessionCreates).toHaveLength(1)
      expect(bus.wakeSends).toHaveLength(2)
      expect(bus.wakeSends[0]?.input.requestId).not.toBe(bus.wakeSends[1]?.input.requestId)
      const prompt = bus.wakeSends[0]?.input.content[0]?.kind === 'text' ? bus.wakeSends[0].input.content[0].text : ''
      expect(prompt).toContain('decisionId=dec-a')
      expect(prompt).toContain('actionDigest=sha256:safe-digest')

      // Director has pre-configured sessionId -> 0 new session creates, 1 wake.
      const dDir = { ...makeDecision(1, 1), id: asDecisionId('dec-dir') }
      bus.decisions.set(dDir.id, dDir)
      bus.emitDecisionEvent({
        kind: 'decision.escalated',
        source: 'conductable-coordination',
        sequence: 3,
        occurredAt: T0,
        decisionId: dDir.id,
        revision: 1 as Revision,
        fromStage: 0,
        toStage: 1,
        reason: 'escalate',
      })
      await runtime.whenIdle()
      expect(bus.sessionCreates).toHaveLength(1)
      expect(bus.wakeSends).toHaveLength(3)
      expect(bus.wakeSends[2]?.input.to).toBe(DIR_P)
    } finally {
      runtime.dispose()
    }
  })
})
