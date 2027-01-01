/**
 * Routing and post-rotation decision-fencing regression tests for `@conductable/conductor`
 * (ADR-0011 §§2-5, R05 DEC-01..03, A-L1-09):
 * - Fails closed when multiple active primary bindings exist (NEW at epoch 1 + OTHER at epoch 2)
 * - Re-verifies sole active primary binding after the final `getDecision` read
 * - Does not hijack global `MessagingRegistryV1` routing; when a participant's active primary
 *   rotates after enqueue, a wake delivered to the new primary cannot complete a stale decision
 *   because `respondDecision` is fenced by live `(revision, currentStage, status)`.
 */
import { describe, expect, it } from 'vitest'
import type { BoundClientV1 } from '@conductable/api-v1/access'
import {
  asRequestId,
  conductableError,
  fail,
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
  type RespondDecisionInputV1,
} from '@conductable/api-v1/coordination'
import type { SendRequestV1 } from '@conductable/api-v1/messaging'
import type { BindingId, BindingRecordV1, EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  toSessionId,
  type SessionCommandReceiptV1,
  type SessionRef,
} from '@conductable/api-v1/session'
import { createConductorRuntime } from '../index.js'

const DSH_PID = asProviderInstanceId('provider-dsh:local')
const WORKER_TARGET: SessionRef = {
  id: toSessionId(DSH_PID, asNativeSessionId('worker-1')),
  providerInstanceId: DSH_PID,
  nativeId: asNativeSessionId('worker-1'),
}
const SCOPE = 'scope-eng' as ScopeId
const WORKER_P = 'part-worker' as ParticipantId
const LEAD_P = 'part-lead' as ParticipantId
const HUMAN_P = 'part-human-sec' as ParticipantId
const T0 = '2027-01-01T12:00:00.000Z' as IsoTimestamp
const EXP = '2027-01-01T13:00:00.000Z' as IsoTimestamp

function makeBindingRecord(participantId: ParticipantId, endpointRef: EndpointRef, epoch: number): BindingRecordV1 {
  return {
    id: `bind-${epoch}` as BindingId,
    participantId,
    endpointRef,
    primary: true,
    status: 'active',
    epoch,
    createdAt: T0,
  }
}

function makeDecision(id: string, stage = 0, revision = 0): DecisionV1 {
  return {
    id: asDecisionId(id),
    requester: WORKER_P,
    scopeId: SCOPE,
    target: WORKER_TARGET,
    nativeRequestId: 'nr-1',
    actionDigest: 'sha256:safe-digest',
    sessionGeneration: 1,
    route: [
      { stageIndex: 0, approverId: LEAD_P, kind: 'conductor', domain: 'security' },
      { stageIndex: 1, approverId: HUMAN_P, kind: 'human', domain: 'security' },
    ],
    currentStage: stage,
    revision: revision as Revision,
    expiresAt: EXP,
    status: 'pending',
    applyState: 'not-applied',
    domain: 'security',
    createdAt: T0,
    updatedAt: T0,
  }
}

interface RoutingHarness {
  readonly decisions: Map<string, DecisionV1>
  readonly activeBindings: Map<ParticipantId, BindingRecordV1[]>
  readonly outbox: SendRequestV1[]
  readonly deliveries: Array<{ readonly endpointRef: EndpointRef; readonly message: SendRequestV1 }>
  readonly client: BoundClientV1
  readonly applyAttempts: Array<{ readonly decisionId: string; readonly endpointRef: EndpointRef }>
  beforeGetDecision?: (callIndex: number) => Promise<void>
  makeClientForEndpoint(participantId: ParticipantId, endpointRef: EndpointRef): BoundClientV1
  emitDecisionEvent(ev: DecisionEventV1): void
  deliverNextToCurrentPrimary(): EndpointRef | undefined
}

function parseDeliveredWakeFields(text: string): {
  readonly decisionId: string
  readonly revision: number
  readonly stage: number
  readonly actionDigest: string
} {
  const field = (name: string): string => {
    const m = new RegExp(`(?:^|\\s)${name}=([^\\s]+)`).exec(text)
    if (!m?.[1]) throw new Error(`missing wake field: ${name}`)
    return m[1]
  }
  return {
    decisionId: field('decisionId'),
    revision: Number(field('revision')),
    stage: Number(field('stage')),
    actionDigest: field('actionDigest'),
  }
}

function createRoutingHarness(): RoutingHarness {
  const decisions = new Map<string, DecisionV1>()
  const sessions = new Map<string, SessionRef>()
  const activeBindings = new Map<ParticipantId, BindingRecordV1[]>()
  const listeners = new Set<DecisionEventListenerV1>()
  const outbox: SendRequestV1[] = []
  const deliveries: Array<{ readonly endpointRef: EndpointRef; readonly message: SendRequestV1 }> = []
  const applyAttempts: Array<{ readonly decisionId: string; readonly endpointRef: EndpointRef }> = []
  let getDecisionCalls = 0
  let seq = 0

  const makeClientForEndpoint = (participantId: ParticipantId, boundEndpointRef: EndpointRef): BoundClientV1 =>
    ({
      check: () => ok(undefined),
      onInvalidated: () => () => {},
      organization: {
        query: async (name: string, input: { participantId?: ParticipantId; endpointRef?: EndpointRef }) => {
          if (name === 'bindings' && input.participantId) {
            const all = activeBindings.get(input.participantId) ?? []
            const items = input.endpointRef ? all.filter(b => b.endpointRef === input.endpointRef) : all
            return ok({ items, total: items.length })
          }
          return ok({ items: [], total: 0 })
        },
        command: async () => ok({ replayed: false }),
        subscribe: () => () => {},
      },
      session: {
        query: async (name: string, input: { sessionId?: string }) => {
          if (name === 'get' && input.sessionId) {
            const ref = sessions.get(input.sessionId)
            return ref ? ok({ ref }) : fail(conductableError('NOT_FOUND', 'missing'))
          }
          return ok({ items: [], total: 0 })
        },
        command: async (name: string, input: Record<string, unknown>): Promise<ResultV1<SessionCommandReceiptV1>> => {
          if (name === 'create') {
            seq += 1
            const nid = asNativeSessionId(`cond-new-${seq}`)
            const sid = toSessionId(DSH_PID, nid)
            const ref: SessionRef = { id: sid, providerInstanceId: DSH_PID, nativeId: nid }
            sessions.set(sid, ref)
            return ok({
              requestId: input['requestId'] as RequestId,
              operation: 'create',
              payloadDigest: 'sha256:c' as never,
              state: 'completed',
              sessionId: sid,
              created: { sessionRef: ref, nativeState: 'created' },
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
          outbox.push(input)
          return ok({ messageId: 'm-1', deliveryIds: ['d-1'], replayed: false })
        },
        subscribe: () => () => {},
      },
      coordination: {
        query: async (name: string, input: { decisionId: string }) => {
          if (name === 'getDecision') {
            getDecisionCalls += 1
            if (harness.beforeGetDecision) await harness.beforeGetDecision(getDecisionCalls)
            const d = decisions.get(input.decisionId)
            return d ? ok(d) : fail(conductableError('NOT_FOUND', 'missing'))
          }
          return ok({ items: [], total: 0 })
        },
        command: async (name: string, input: RespondDecisionInputV1) => {
          if (name === 'respondDecision') {
            const current = decisions.get(input.decisionId)
            if (!current) return fail(conductableError('NOT_FOUND', 'decision not found'))
            if (current.status !== 'pending' || current.revision !== input.revision) {
              return fail(conductableError('CONFLICT', 'stale decision revision or status'))
            }
            if (current.actionDigest !== input.expectedActionDigest) {
              return fail(conductableError('CONFLICT', 'actionDigest mismatch'))
            }
            const stage = current.route[current.currentStage]
            if (!stage || stage.approverId !== participantId) {
              return fail(conductableError('FORBIDDEN', 'caller is not active stage approver'))
            }
            const updated: DecisionV1 = {
              ...current,
              status: input.decision.action === 'approve' ? 'approved' : 'denied',
              revision: ((current.revision as number) + 1) as Revision,
              decidedBy: participantId,
              decidedAt: T0,
            }
            decisions.set(current.id, updated)
            applyAttempts.push({ decisionId: current.id, endpointRef: boundEndpointRef })
            return ok({ decision: updated, replayed: false })
          }
          return ok({ replayed: false })
        },
        subscribe: () => () => {},
        subscribeDecisions: (_filter: DecisionEventFilterV1, listener: DecisionEventListenerV1) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    }) as unknown as BoundClientV1

  const harness: RoutingHarness = {
    decisions,
    activeBindings,
    outbox,
    deliveries,
    applyAttempts,
    client: makeClientForEndpoint(LEAD_P, 'provider-dsh:local:cond-new-1' as EndpointRef),
    makeClientForEndpoint,
    emitDecisionEvent(ev: DecisionEventV1) {
      for (const l of Array.from(listeners)) l(ev)
    },
    deliverNextToCurrentPrimary() {
      const msg = outbox.shift()
      if (!msg) return undefined
      const primaries = (activeBindings.get(msg.to) ?? [])
        .filter(b => b.status === 'active' && b.primary)
        .toSorted((a, b) => b.epoch - a.epoch)
      const chosen = primaries[0]
      if (!chosen) return undefined
      deliveries.push({ endpointRef: chosen.endpointRef, message: msg })
      return chosen.endpointRef
    },
  }
  return harness
}

describe('ConductorRuntime routing and post-rotation decision fencing', () => {
  it('fails closed when multiple active primary bindings exist (NEW epoch 1 + OTHER epoch 2)', async () => {
    const h = createRoutingHarness()
    const epNew = 'provider-dsh:local:cond-new-1' as EndpointRef
    const epOther = 'provider-dsh:local:OTHER' as EndpointRef
    h.activeBindings.set(LEAD_P, [
      makeBindingRecord(LEAD_P, epNew, 1),
      makeBindingRecord(LEAD_P, epOther, 2),
    ])
    const rt = createConductorRuntime({
      bindings: [{ participantId: LEAD_P, client: h.client, providerInstanceId: DSH_PID }],
      clock: () => T0,
    })
    try {
      rt.start()
      const d = makeDecision('dec-multi-primary')
      h.decisions.set(d.id, d)
      h.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 1,
        occurredAt: T0,
        decisionId: d.id,
        revision: 0 as Revision,
        decision: d,
      })
      await rt.whenIdle()
      expect(h.outbox).toHaveLength(0)
    } finally {
      rt.dispose()
    }
  })

  it('aborts enqueue when primary binding rotates during the final getDecision read', async () => {
    const h = createRoutingHarness()
    const epNew = 'provider-dsh:local:cond-new-1' as EndpointRef
    const epOther = 'provider-dsh:local:OTHER' as EndpointRef
    h.activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epNew, 1)])

    let markSecondGet!: () => void
    const enteredSecondGet = new Promise<void>(r => { markSecondGet = r })
    let releaseSecondGet!: () => void
    const gateSecondGet = new Promise<void>(r => { releaseSecondGet = r })
    h.beforeGetDecision = callIndex => {
      if (callIndex === 2) {
        markSecondGet()
        return gateSecondGet
      }
      return Promise.resolve()
    }

    const rt = createConductorRuntime({
      bindings: [{ participantId: LEAD_P, client: h.client, providerInstanceId: DSH_PID }],
      clock: () => T0,
    })
    try {
      rt.start()
      const d = makeDecision('dec-rotate-get')
      h.decisions.set(d.id, d)
      h.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 1,
        occurredAt: T0,
        decisionId: d.id,
        revision: 0 as Revision,
        decision: d,
      })
      await enteredSecondGet
      h.activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epOther, 2)])
      releaseSecondGet()
      await rt.whenIdle()
      expect(h.outbox).toHaveLength(0)
    } finally {
      rt.dispose()
    }
  })

  it('prevents a wake delivered to a rotated primary binding from completing a stale decision', async () => {
    const h = createRoutingHarness()
    const epNew = 'provider-dsh:local:cond-new-1' as EndpointRef
    const epOther = 'provider-dsh:local:OTHER' as EndpointRef
    h.activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epNew, 1)])

    const rt = createConductorRuntime({
      bindings: [{ participantId: LEAD_P, client: h.client, providerInstanceId: DSH_PID }],
      clock: () => T0,
    })
    try {
      rt.start()
      const d = makeDecision('dec-post-rotate-fence', 0, 0)
      h.decisions.set(d.id, d)
      h.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 1,
        occurredAt: T0,
        decisionId: d.id,
        revision: 0 as Revision,
        decision: d,
      })
      await rt.whenIdle()
      expect(h.outbox).toHaveLength(1)

      // Rotate active primary NEW -> OTHER after enqueue and advance the decision to human stage (rev 1).
      h.activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epOther, 2)])
      h.decisions.set(d.id, makeDecision('dec-post-rotate-fence', 1, 1))

      // Participant-addressed messaging delivers the wake to the participant's new primary binding (OTHER).
      expect(h.deliverNextToCurrentPrimary()).toBe(epOther)
      expect(h.deliveries).toHaveLength(1)
      const deliveredPart = h.deliveries[0]?.message.content[0]
      if (!deliveredPart || deliveredPart.kind !== 'text') throw new Error('expected text wake payload')
      const parsed = parseDeliveredWakeFields(deliveredPart.text)
      expect(parsed).toEqual({
        decisionId: d.id,
        revision: 0,
        stage: 0,
        actionDigest: d.actionDigest,
      })

      // The rotated endpoint's own bound client attempts respondDecision using the fields from the delivered wake.
      const rotatedClient = h.makeClientForEndpoint(LEAD_P, epOther)
      const coord = rotatedClient.coordination
      if (!coord) throw new Error('expected coordination view')
      const staleAttempt = await coord.command('respondDecision', {
        decisionId: asDecisionId(parsed.decisionId),
        revision: parsed.revision as Revision,
        expectedActionDigest: parsed.actionDigest,
        decision: { action: 'approve' },
        requestId: asRequestId('req-stale-after-rotate'),
      })
      expect(staleAttempt.ok).toBe(false)
      if (!staleAttempt.ok) expect(staleAttempt.error.code).toBe('CONFLICT')
      expect(h.applyAttempts).toHaveLength(0)
      expect(h.decisions.get(d.id)?.status).toBe('pending')
      expect(h.decisions.get(d.id)?.currentStage).toBe(1)
      expect(h.decisions.get(d.id)?.applyState).toBe('not-applied')
    } finally {
      rt.dispose()
    }
  })
})
