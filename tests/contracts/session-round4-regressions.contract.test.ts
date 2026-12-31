/**
 * Round-4 PR #15 regression tests covering:
 * - Claude Major 1: two callers using the same caller-chosen `requestId` stay isolated via `(caller, requestId)` namespace.
 * - Codex Major 2 (M3): unknown settlement ID and cross-session settlement on the same provider are ignored.
 * - Codex Major 4 (M4): superseded in-flight discovery scan A cannot overwrite newer scan B or flip readiness.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, nowIsoTimestamp } from '../../packages/api-v1/src/common/index.js'
import type { RuntimeEventV1, RuntimeProviderV1, SessionObservation } from '../../packages/api-v1/src/session/index.js'
import { createSessionService } from '../../packages/session/src/index.js'
import { createFakeProviderHarness } from './provider/fake-provider.js'

function noop(): void {}

describe('PR #15 round-4 regressions (namespaces, reservation settlement, superseded scans)', () => {
  it('Claude-M1: two callers with identical requestId and payload execute independently without cross-caller conflict or leak', async () => {
    const svc = createSessionService()
    const harness = createFakeProviderHarness({ id: 'fake:two-callers' })
    const pid = harness.provider.describe().id
    const dProv = svc.register('provider', {
      id: pid,
      apiRange: '^1.0.0',
      capabilities: harness.provider.describe().supportedCapabilities,
      implementation: harness.provider,
    })
    const detachOrg = svc.attachAuthorityAdapter({ authorize: () => ({ allowed: true }) })
    const agentA = svc.asCaller({ callerId: 'agent-a', isOwner: false })
    const agentB = svc.asCaller({ callerId: 'agent-b', isOwner: false })

    try {
      const rA = await agentA.command('create', { providerInstanceId: pid, requestId: asRequestId('req-1'), title: 'same' })
      const rB = await agentB.command('create', { providerInstanceId: pid, requestId: asRequestId('req-1'), title: 'same' })

      expect(rA.status).toBe('accepted')
      expect(rB.status).toBe('accepted')
      expect(rA.requestId).toBe('req-1')
      expect(rB.requestId).toBe('req-1')
      expect(rA.data?.sessionRef.id).not.toBe(rB.data?.sessionRef.id)

      const stA = await agentA.query('commandStatus', { requestId: asRequestId('req-1') })
      const stB = await agentB.query('commandStatus', { requestId: asRequestId('req-1') })
      expect(stA.requestId).toBe('req-1')
      expect(stB.requestId).toBe('req-1')
      await expect(svc.query('commandStatus', { requestId: asRequestId('req-1') })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    } finally {
      detachOrg()
      dProv()
      harness.dispose?.()
      svc.dispose()
    }
  })

  it('Codex-M3: ignores pre-command unknown settlement and cross-session settlement on the same provider', async () => {
    const svc = createSessionService()
    const base = createFakeProviderHarness({ id: 'fake:m3-same-prov' })
    const pid = base.provider.describe().id
    let emitFn: ((ev: RuntimeEventV1) => void) | null = null
    let lastDispatchId: ReturnType<typeof asRequestId> | undefined
    const prov: RuntimeProviderV1 = {
      ...base.provider,
      execute: async (_ref, cmd) => {
        lastDispatchId = cmd.requestId
        return { requestId: cmd.requestId, status: 'accepted' }
      },
      subscribe: fn => {
        emitFn = fn
        const baseDisp = base.provider.subscribe(fn)
        return () => {
          emitFn = null
          baseDisp()
        }
      },
    }
    const dProv = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov.describe().supportedCapabilities, implementation: prov })

    try {
      const cA = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('m3-ca') })
      const cB = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('m3-cb') })
      const refA = cA.data?.sessionRef
      const refB = cB.data?.sessionRef
      if (!refA || !refB) throw new TypeError('expected refs')

      const emit = emitFn as ((ev: RuntimeEventV1) => void) | null
      const now = nowIsoTimestamp()
      // Unmatched settlement before command exists must be ignored.
      emit?.({
        kind: 'command.settled',
        providerInstanceId: pid,
        generation: 1,
        sequence: 50,
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: refA,
        requestId: asRequestId('future-req'),
        outcome: 'completed',
      })

      await svc.command('send', { sessionId: refA.id, requestId: asRequestId('future-req'), content: 'go' })
      expect((await svc.query('commandStatus', { requestId: asRequestId('future-req') })).state).toBe('accepted')

      // Settlement carrying refB (different session of same provider) must NOT settle refA's command.
      if (!lastDispatchId) throw new TypeError('expected dispatch id')
      emit?.({
        kind: 'command.settled',
        providerInstanceId: pid,
        generation: 1,
        sequence: 51,
        occurredAt: now,
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: refB,
        requestId: lastDispatchId,
        outcome: 'completed',
      })
      expect((await svc.query('commandStatus', { requestId: asRequestId('future-req') })).state).toBe('accepted')
    } finally {
      dProv()
      base.dispose?.()
      svc.dispose()
    }
  })

  it('Codex-M4-scan: discards superseded discovery scan A after resyncRequired starts and completes scan B', async () => {
    const svc = createSessionService()
    const base = createFakeProviderHarness({ id: 'fake:m4-scan' })
    const pid = base.provider.describe().id
    let discoverCount = 0
    let releaseScanA: () => void = noop
    const scanAGate = new Promise<void>(r => { releaseScanA = r })
    let emitFn: ((ev: RuntimeEventV1) => void) | null = null
    let managedObs: SessionObservation | undefined
    let observedObs: SessionObservation | undefined

    const prov: RuntimeProviderV1 = {
      ...base.provider,
      discover: async () => {
        discoverCount += 1
        if (discoverCount === 1) return { items: [] }
        if (discoverCount === 2) {
          // Scan A: pauses and later returns stale managed ownership.
          await scanAGate
          return { items: managedObs ? [managedObs] : [] }
        }
        // Scan B: completes immediately with fresh observed ownership.
        return { items: observedObs ? [observedObs] : [] }
      },
      subscribe: fn => {
        emitFn = fn
        const baseDisp = base.provider.subscribe(fn)
        return () => {
          emitFn = null
          baseDisp()
        }
      },
    }

    const dProv = svc.register('provider', { id: pid, apiRange: '^1.0.0', capabilities: prov.describe().supportedCapabilities, implementation: prov })
    try {
      const created = await svc.command('create', { providerInstanceId: pid, requestId: asRequestId('scan-c1') })
      const ref = created.data?.sessionRef
      if (!ref) throw new TypeError('expected ref')
      const now = nowIsoTimestamp()
      managedObs = {
        ref,
        lifecycle: 'live',
        ownership: 'managed',
        activity: 'idle',
        connectivity: 'connected',
        pendingRequests: [],
        observedAt: now,
        source: 'snapshot',
        confidence: 'authoritative',
        generation: 1,
      }
      observedObs = { ...managedObs, ownership: 'observed' }

      const emit = emitFn as ((ev: RuntimeEventV1) => void) | null
      // Trigger Scan A (discoverCount=2, held open), then trigger Scan B (discoverCount=3, finishes immediately).
      emit?.({ kind: 'provider.resyncRequired', providerInstanceId: pid, generation: 1, sequence: 10, occurredAt: now, source: 'native-event', confidence: 'authoritative', reason: 'scan-a' })
      emit?.({ kind: 'provider.resyncRequired', providerInstanceId: pid, generation: 1, sequence: 11, occurredAt: now, source: 'native-event', confidence: 'authoritative', reason: 'scan-b' })
      await Promise.resolve()
      await Promise.resolve()
      expect((await svc.query('get', { sessionId: ref.id })).ownership).toBe('observed')

      // Release superseded Scan A -> must NOT overwrite Scan B's observed ownership.
      releaseScanA()
      await Promise.resolve()
      await Promise.resolve()
      expect((await svc.query('get', { sessionId: ref.id })).ownership).toBe('observed')

      const sendRes = await svc.command('send', { sessionId: ref.id, requestId: asRequestId('scan-s1'), content: 'blocked' })
      expect(sendRes.status).toBe('rejected')
      expect(sendRes.error?.code).toBe('FORBIDDEN')
    } finally {
      dProv()
      base.dispose?.()
      svc.dispose()
    }
  })
})
