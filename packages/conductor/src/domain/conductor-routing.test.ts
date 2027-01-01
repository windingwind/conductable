/**
 * Dispatch-time endpoint-pinning and rotation regression tests for `@conductable/conductor`
 * (ADR-0011 §§2-5, R05 DEC-01..03):
 * - Fails closed when multiple active primary bindings exist (NEW at epoch 1 + OTHER at epoch 2)
 * - Re-verifies sole active primary binding after the final `getDecision` read
 * - Registers an `EndpointRoutingPolicyV1` via `MessagingRegistryV1` so a post-enqueue rotation
 *   (after `messaging.command('send')` commits, before worker dispatch) parks the wake (`deferred`)
 *   and never delivers to `OTHER` on the transport.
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
import type {
  EndpointAddressV1,
  EndpointRoutingPolicyV1,
  MessagingRegistryV1,
  SendRequestV1,
} from '@conductable/api-v1/messaging'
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

function makeDecision(id: string): DecisionV1 {
  return {
    id: asDecisionId(id),
    requester: WORKER_P,
    scopeId: SCOPE,
    target: WORKER_TARGET,
    nativeRequestId: 'nr-1',
    actionDigest: 'sha256:safe-digest',
    sessionGeneration: 1,
    route: [{ stageIndex: 0, approverId: LEAD_P, kind: 'conductor', domain: 'security' }],
    currentStage: 0,
    revision: 0 as Revision,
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
  readonly transportDeliveries: Array<{ readonly address: EndpointAddressV1; readonly wake: boolean }>
  readonly messagingRegistry: MessagingRegistryV1
  readonly client: BoundClientV1
  beforeGetDecision?: (callIndex: number) => Promise<void>
  emitDecisionEvent(ev: DecisionEventV1): void
  processOnce(): 'idle' | 'deferred' | 'delivered'
}

function createRoutingHarness(): RoutingHarness {
  const decisions = new Map<string, DecisionV1>()
  const sessions = new Map<string, SessionRef>()
  const activeBindings = new Map<ParticipantId, BindingRecordV1[]>()
  const listeners = new Set<DecisionEventListenerV1>()
  const outbox: SendRequestV1[] = []
  const transportDeliveries: Array<{ readonly address: EndpointAddressV1; readonly wake: boolean }> = []
  let activePolicy: EndpointRoutingPolicyV1 | undefined
  let getDecisionCalls = 0
  let seq = 0

  const messagingRegistry: MessagingRegistryV1 = {
    register(kind: string, item: unknown) {
      if (kind === 'endpointPolicy') {
        activePolicy = item as EndpointRoutingPolicyV1
        return () => {
          if (activePolicy === item) activePolicy = undefined
        }
      }
      return () => {}
    },
  } as MessagingRegistryV1

  const harness: RoutingHarness = {
    decisions,
    activeBindings,
    outbox,
    transportDeliveries,
    messagingRegistry,
    client: {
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
            return ref ? ok({ ref }) : { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }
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
    } as unknown as BoundClientV1,
    emitDecisionEvent(ev: DecisionEventV1) {
      for (const l of Array.from(listeners)) l(ev)
    },
    processOnce() {
      const msg = outbox.shift()
      if (!msg) return 'idle'
      const bindings = activeBindings.get(msg.to) ?? []
      const candidates = activePolicy
        ? activePolicy.select({
            participantId: msg.to,
            scopeId: msg.scopeId,
            activeBindings: bindings,
            urgency: msg.delivery,
          })
        : []
      const chosen = candidates[0]
      if (!chosen) return 'deferred'
      transportDeliveries.push({ address: chosen.address, wake: msg.delivery === 'wake' })
      return 'delivered'
    },
  }
  return harness
}

describe('ConductorRuntime dispatch-time endpoint pinning & rotation guards', () => {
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
      messagingRegistry: h.messagingRegistry,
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
      expect(h.processOnce()).toBe('idle')
      expect(h.transportDeliveries).toHaveLength(0)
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
      messagingRegistry: h.messagingRegistry,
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
      // Rotate NEW -> OTHER while second getDecision is pending.
      h.activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epOther, 2)])
      releaseSecondGet()
      await rt.whenIdle()
      expect(h.outbox).toHaveLength(0)
      expect(h.transportDeliveries).toHaveLength(0)
    } finally {
      rt.dispose()
    }
  })

  it('parks a committed wake at worker dispatch if NEW is replaced by OTHER after enqueue, and delivers to NEW when unchanged', async () => {
    const h = createRoutingHarness()
    const epNew = 'provider-dsh:local:cond-new-1' as EndpointRef
    const epOther = 'provider-dsh:local:OTHER' as EndpointRef
    h.activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epNew, 1)])

    const rt = createConductorRuntime({
      bindings: [{ participantId: LEAD_P, client: h.client, providerInstanceId: DSH_PID }],
      messagingRegistry: h.messagingRegistry,
      clock: () => T0,
    })
    try {
      rt.start()
      const d1 = makeDecision('dec-post-enqueue-ok')
      h.decisions.set(d1.id, d1)
      h.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 1,
        occurredAt: T0,
        decisionId: d1.id,
        revision: 0 as Revision,
        decision: d1,
      })
      await rt.whenIdle()
      expect(h.outbox).toHaveLength(1)
      expect(h.processOnce()).toBe('delivered')
      expect(h.transportDeliveries).toHaveLength(1)
      expect(h.transportDeliveries[0]?.address.conversationId).toBe('cond-new-1')

      // Enqueue a second wake while NEW is sole primary, then rotate NEW -> OTHER before worker.processOnce().
      const d2 = makeDecision('dec-post-enqueue-rotate')
      h.decisions.set(d2.id, d2)
      h.emitDecisionEvent({
        kind: 'decision.opened',
        source: 'conductable-coordination',
        sequence: 2,
        occurredAt: T0,
        decisionId: d2.id,
        revision: 0 as Revision,
        decision: d2,
      })
      await rt.whenIdle()
      expect(h.outbox).toHaveLength(1)

      h.activeBindings.set(LEAD_P, [makeBindingRecord(LEAD_P, epOther, 2)])
      expect(h.processOnce()).toBe('deferred')
      // Recording transport must still have only the first delivery to cond-new-1, zero deliveries to OTHER.
      expect(h.transportDeliveries).toHaveLength(1)
    } finally {
      rt.dispose()
    }
  })
})
