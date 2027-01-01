/**
 * M2 Integration Candidate joint gate (directive §10, L8):
 * (1) Provider event isolation over the composed real packages (`session`, `organization`,
 * `messaging`, `agent-tools`) with contract fake providers.
 *
 * Proves that provider A's events cannot mutate provider B's sessions, open/close provider B's
 * pending requests, or settle provider B's in-flight/dispatched commands — and that stale-epoch
 * emissions from an unloaded/reloaded provider are fenced.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, type CommandReceiptV1 } from '../../../packages/api-v1/src/common/index.js'
import {
  type RuntimeCommandV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  composeM2Stack,
  createE2eFakeProvider,
  unwrapOk,
  type ComposedM2Stack,
} from '../support/compose.js'

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

describe('M2 runtime joint gate: provider event isolation', () => {
  it('ignores forged session.observed, session.removed, and pending-request events from provider A targeting provider B', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-iso-sessions' })
    const provA = createE2eFakeProvider({ id: 'fake:prov-a', harness: 'fake-a', clock: stack.clock })
    const provB = createE2eFakeProvider({ id: 'fake:prov-b', harness: 'fake-b', clock: stack.clock })

    try {
      await stack.registerProvider(provA.provider)
      await stack.registerProvider(provB.provider)
      const owner = await stack.authenticateOwner()

      const createdB = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: provB.providerId,
          requestId: asRequestId('iso-create-b'),
          title: 'B original title',
        }),
      )
      const refB = createdB.created?.sessionRef
      if (!refB) throw new Error('expected created sessionRef for provider B')

      const observedEvents: RuntimeEventV1[] = []
      const unsub = owner.session.subscribe({ sessionId: refB.id }, ev => observedEvents.push(ev))

      try {
        const currentB = unwrapOk(await owner.session.query('get', { sessionId: refB.id }))

        // 1a. Provider A claims to be provider B in event.providerInstanceId and tries to overwrite B's observation.
        provA.emitRaw({
          kind: 'session.observed',
          providerInstanceId: provB.providerId,
          generation: provB.currentGeneration(),
          sequence: 9001,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refB,
          observation: { ...currentB, title: 'FORGED-BY-A-AS-B', lifecycle: 'archived' },
        })

        // 1b. Provider A uses its own providerInstanceId but embeds provider B's sessionRef/observation.
        provA.emitRaw({
          kind: 'session.observed',
          providerInstanceId: provA.providerId,
          generation: provA.currentGeneration(),
          sequence: 9002,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refB,
          observation: { ...currentB, title: 'FORGED-BY-A-OWN-ID', lifecycle: 'archived' },
        })

        // 2. Provider A tries to remove provider B's session under either providerInstanceId.
        provA.emitRaw({
          kind: 'session.removed',
          providerInstanceId: provB.providerId,
          generation: provB.currentGeneration(),
          sequence: 9003,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refB,
        })
        provA.emitRaw({
          kind: 'session.removed',
          providerInstanceId: provA.providerId,
          generation: provA.currentGeneration(),
          sequence: 9004,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refB,
        })

        // 3. Provider A tries to open a fake pending approval on provider B's session.
        provA.emitRaw({
          kind: 'request.opened',
          providerInstanceId: provB.providerId,
          generation: provB.currentGeneration(),
          sequence: 9005,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refB,
          request: {
            nativeRequestId: 'forged-req-1',
            sessionRef: refB,
            kind: 'approval',
            status: 'pending',
            actionDigest: 'sha256:forged',
            summary: 'Forged approval from A',
            generation: provB.currentGeneration(),
            createdAt: stack.clock.nowIso(),
          },
        })

        await flushMicrotasks()

        const afterForgery = unwrapOk(await owner.session.query('get', { sessionId: refB.id }))
        expect(afterForgery.title).toBe('B original title')
        expect(afterForgery.lifecycle).toBe('live')
        expect(afterForgery.ownership).toBe('managed')
        expect(afterForgery.pendingRequests).toHaveLength(0)
        expect(observedEvents).toHaveLength(0)

        // 4. Provider B legitimately opens a pending request; provider A tries to close it.
        const legitReq = provB.triggerPendingRequest(refB, {
          nativeRequestId: 'legit-req-b',
          actionDigest: 'sha256:legit-b',
          summary: 'Legitimate B approval',
        })
        await flushMicrotasks()
        expect(unwrapOk(await owner.session.query('get', { sessionId: refB.id })).pendingRequests).toHaveLength(1)

        provA.emitRaw({
          kind: 'request.closed',
          providerInstanceId: provB.providerId,
          generation: provB.currentGeneration(),
          sequence: 9006,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refB,
          nativeRequestId: legitReq.nativeRequestId,
          status: 'resolved',
          requestGeneration: legitReq.generation,
        })
        provA.emitRaw({
          kind: 'request.closed',
          providerInstanceId: provA.providerId,
          generation: provA.currentGeneration(),
          sequence: 9007,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: refB,
          nativeRequestId: legitReq.nativeRequestId,
          status: 'resolved',
          requestGeneration: legitReq.generation,
        })
        await flushMicrotasks()

        // Pending request is still open and resolves only through legitimate command on B.
        const stillOpen = unwrapOk(await owner.session.query('get', { sessionId: refB.id }))
        expect(stillOpen.pendingRequests).toHaveLength(1)
        expect(stillOpen.pendingRequests[0]?.nativeRequestId).toBe('legit-req-b')

        const resolved = unwrapOk(
          await owner.session.command('resolveRequest', {
            sessionId: refB.id,
            requestId: asRequestId('iso-resolve-b'),
            nativeRequestId: legitReq.nativeRequestId,
            actionDigest: legitReq.actionDigest,
            generation: legitReq.generation,
            decision: { action: 'approve' },
          }),
        )
        expect(resolved.state).toBe('completed')
        expect(unwrapOk(await owner.session.query('get', { sessionId: refB.id })).pendingRequests).toHaveLength(0)
      } finally {
        unsub()
      }
    } finally {
      provA.dispose()
      provB.dispose()
      await stack.dispose()
    }
  })

  it('prevents provider A from settling provider B commands even with the exact correlationId, and enforces sessionRef match', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-iso-settle' })
    const provA = createE2eFakeProvider({ id: 'fake:prov-a', harness: 'fake-a', clock: stack.clock })
    const provB = createE2eFakeProvider({ id: 'fake:prov-b', harness: 'fake-b', clock: stack.clock })

    // Wrap provider B so `send` returns `accepted` without emitting `command.settled` yet,
    // capturing the exact service-derived correlationId for forgery testing.
    const deferredCorrelations: Array<{ readonly ref: SessionRef; readonly correlationId: RuntimeCommandV1['requestId'] }> = []
    const wrappedB: RuntimeProviderV1 = {
      ...provB.provider,
      async execute(ref, cmd, opts): Promise<CommandReceiptV1> {
        if (cmd.kind === 'send') {
          deferredCorrelations.push({ ref, correlationId: cmd.requestId })
          return { requestId: cmd.requestId, status: 'accepted' }
        }
        return provB.provider.execute(ref, cmd, opts)
      },
    }

    try {
      await stack.registerProvider(provA.provider)
      await stack.registerProvider(wrappedB)
      const owner = await stack.authenticateOwner()

      const sB1 = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: provB.providerId,
          requestId: asRequestId('iso-create-b1'),
          title: 'B1',
        }),
      ).created?.sessionRef
      const sB2 = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: provB.providerId,
          requestId: asRequestId('iso-create-b2'),
          title: 'B2',
        }),
      ).created?.sessionRef
      if (!sB1 || !sB2) throw new Error('expected created sessionRefs for B1 and B2')

      const settledEvents: RuntimeEventV1[] = []
      const unsub = owner.session.subscribe({ kinds: ['command.settled'] }, ev => settledEvents.push(ev))

      try {
        const sendReceipt = unwrapOk(
          await owner.session.command('send', {
            sessionId: sB1.id,
            requestId: asRequestId('iso-send-b1'),
            content: 'hello B1',
          }),
        )
        expect(sendReceipt.state).toBe('dispatched')
        expect(deferredCorrelations).toHaveLength(1)
        const firstCorr = deferredCorrelations[0]
        if (!firstCorr) throw new Error('expected captured correlationId')
        const corrId = firstCorr.correlationId
        // Provider-facing correlationId must never leak the caller's raw requestId.
        expect(corrId).not.toBe('iso-send-b1')

        // Forgery 1: Provider A emits command.settled claiming providerInstanceId = B.
        provA.emitRaw({
          kind: 'command.settled',
          providerInstanceId: provB.providerId,
          generation: provB.currentGeneration(),
          sequence: 9101,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: sB1,
          requestId: corrId,
          outcome: 'failed',
        })

        // Forgery 2: Provider A emits command.settled under its own providerInstanceId with B's sessionRef.
        provA.emitRaw({
          kind: 'command.settled',
          providerInstanceId: provA.providerId,
          generation: provA.currentGeneration(),
          sequence: 9102,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: sB1,
          requestId: corrId,
          outcome: 'completed',
        })

        // Forgery 3: Provider A omits sessionRef altogether while supplying B's exact correlationId.
        provA.emitRaw({
          kind: 'command.settled',
          providerInstanceId: provA.providerId,
          generation: provA.currentGeneration(),
          sequence: 9103,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          requestId: corrId,
          outcome: 'completed',
        })

        // Forgery 4: Provider B itself emits command.settled with the wrong sessionRef (sB2 instead of sB1).
        provB.emitRaw({
          kind: 'command.settled',
          providerInstanceId: provB.providerId,
          generation: provB.currentGeneration(),
          sequence: 9104,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: sB2,
          requestId: corrId,
          outcome: 'failed',
        })

        await flushMicrotasks()

        // Command must remain unsettled (`dispatched`) and zero command.settled events broadcast.
        const midStatus = unwrapOk(await owner.session.query('commandStatus', { requestId: asRequestId('iso-send-b1') }))
        expect(midStatus.state).toBe('dispatched')
        expect(settledEvents).toHaveLength(0)

        // Legitimate settlement from provider B on sB1 succeeds and translates back to caller's requestId.
        provB.emitRaw({
          kind: 'command.settled',
          providerInstanceId: provB.providerId,
          generation: provB.currentGeneration(),
          sequence: 9105,
          occurredAt: stack.clock.nowIso(),
          source: 'native-event',
          confidence: 'authoritative',
          sessionRef: sB1,
          requestId: corrId,
          outcome: 'completed',
        })
        await flushMicrotasks()

        const finalStatus = unwrapOk(await owner.session.query('commandStatus', { requestId: asRequestId('iso-send-b1') }))
        expect(finalStatus.state).toBe('completed')
        expect(settledEvents).toHaveLength(1)
        expect(settledEvents[0]?.kind === 'command.settled' && settledEvents[0].requestId).toBe('iso-send-b1')
      } finally {
        unsub()
      }
    } finally {
      provA.dispose()
      provB.dispose()
      await stack.dispose()
    }
  })

  it('fences stale-epoch callbacks retained after unload/reload while allowing current-epoch updates', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-iso-epoch' })
    const provA1 = createE2eFakeProvider({ id: 'fake:prov-a', harness: 'fake-a', clock: stack.clock })
    const provA2 = createE2eFakeProvider({ id: 'fake:prov-a', harness: 'fake-a', clock: stack.clock })

    // Retain the raw callback passed by ProviderRegistry to provA1.subscribe so we can invoke it
    // directly after disposeA1() — simulating an already-queued async callback from the old epoch.
    const retainedStaleCallbacks: Array<(event: RuntimeEventV1) => void> = []
    const wrappedA1: RuntimeProviderV1 = {
      ...provA1.provider,
      subscribe(listener) {
        retainedStaleCallbacks.push(listener)
        return provA1.provider.subscribe(listener)
      },
    }

    try {
      const disposeA1 = await stack.registerProvider(wrappedA1)
      const owner = await stack.authenticateOwner()
      expect(retainedStaleCallbacks).toHaveLength(1)
      const staleCallback = retainedStaleCallbacks[0]
      if (!staleCallback) throw new Error('expected retained stale subscribe callback')

      // Unload epoch-1 instance and register a fresh epoch-2 instance under the same providerId.
      disposeA1()
      await stack.registerProvider(provA2.provider)

      const refA2 = unwrapOk(
        await owner.session.command('create', {
          providerInstanceId: provA2.providerId,
          requestId: asRequestId('iso-epoch-create-a2'),
          title: 'Epoch 2 session',
        }),
      ).created?.sessionRef
      if (!refA2) throw new Error('expected created sessionRef for epoch-2 provider')

      const current = unwrapOk(await owner.session.query('get', { sessionId: refA2.id }))

      // Invoke the retained epoch-1 registry callback directly with forged observed + removed events.
      staleCallback({
        kind: 'session.observed',
        providerInstanceId: provA1.providerId,
        generation: 1,
        sequence: 9201,
        occurredAt: stack.clock.nowIso(),
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: refA2,
        observation: { ...current, title: 'STALE-EPOCH-OVERWRITE', lifecycle: 'archived' },
      })
      staleCallback({
        kind: 'session.removed',
        providerInstanceId: provA1.providerId,
        generation: 1,
        sequence: 9202,
        occurredAt: stack.clock.nowIso(),
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: refA2,
      })
      await flushMicrotasks()

      const afterStale = unwrapOk(await owner.session.query('get', { sessionId: refA2.id }))
      expect(afterStale.title).toBe('Epoch 2 session')
      expect(afterStale.lifecycle).toBe('live')

      // Confirm the active epoch-2 callback CAN update the same projection (next sequence = 2, no gap).
      provA2.emitRaw({
        kind: 'session.observed',
        providerInstanceId: provA2.providerId,
        generation: provA2.currentGeneration(),
        sequence: 2,
        occurredAt: stack.clock.nowIso(),
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: refA2,
        observation: { ...current, title: 'Epoch 2 updated' },
      })
      await flushMicrotasks()

      const afterCurrent = unwrapOk(await owner.session.query('get', { sessionId: refA2.id }))
      expect(afterCurrent.title).toBe('Epoch 2 updated')
    } finally {
      provA1.dispose()
      provA2.dispose()
      await stack.dispose()
    }
  })
})
