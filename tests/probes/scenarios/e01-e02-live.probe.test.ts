/**
 * Live-tier three-harness E01 and E02 scenario probes (`tests/probes/scenarios/`, ADR-0008).
 *
 * Includes deterministic control tests for correlated turn-outcome validation and bidirectional
 * (forward + reverse) E02 ring enforcement, followed by serial live runs of E01 and E02 under
 * the host lock. Reports `NOT_VERIFIED` cleanly with zero launches when isolated homes are absent.
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, nowIsoTimestamp } from '../../../packages/api-v1/src/common/index.js'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type RuntimeEventV1,
} from '../../../packages/api-v1/src/session/index.js'
import type { RingHopRecord } from '../ring/ring-preflight.js'
import {
  awaitSuccessfulSessionTurn,
  evaluateE02RingHops,
  runLiveE01,
  runLiveE02,
} from './e01-e02-live.js'

describe('Wave-2 live-tier E01 & E02 three-harness probes (DSH + Codex + Claude)', () => {
  it('controls: rejects failed/interrupted/in-doubt turn outcomes, ignores unrelated requests, and fails forward-only E02 hops', async () => {
    const pid = asProviderInstanceId('codex:control')
    const ref = makeSessionRef(pid, asNativeSessionId('sess-1'))
    const base = {
      providerInstanceId: pid,
      generation: 1,
      sequence: 1,
      occurredAt: nowIsoTimestamp(),
      source: 'native-event' as const,
      confidence: 'authoritative' as const,
    }

    // 1. Unrelated command.settled requestId is ignored; matching completed resolves.
    const listeners1 = new Set<(ev: RuntimeEventV1) => void>()
    const p1 = awaitSuccessfulSessionTurn(
      (cb) => {
        listeners1.add(cb)
        return () => listeners1.delete(cb)
      },
      { sessionId: ref.id, requestId: asRequestId('req-target'), label: 'target', timeoutMs: 2_000 },
    )
    for (const cb of listeners1) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-other'), outcome: 'failed' })
    }
    for (const cb of listeners1) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-target'), outcome: 'completed' })
    }
    await expect(p1).resolves.toEqual({ requestId: asRequestId('req-target'), outcome: 'completed' })

    // 2. Matching command.settled with outcome='in-doubt' rejects.
    const listeners2 = new Set<(ev: RuntimeEventV1) => void>()
    const p2 = awaitSuccessfulSessionTurn(
      (cb) => {
        listeners2.add(cb)
        return () => listeners2.delete(cb)
      },
      { sessionId: ref.id, requestId: asRequestId('req-indoubt'), label: 'indoubt', timeoutMs: 2_000 },
    )
    for (const cb of listeners2) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-indoubt'), outcome: 'in-doubt' })
    }
    await expect(p2).rejects.toThrow(/non-completed outcome=in-doubt/)

    // 3. turn.completed with outcome='interrupted' rejects.
    const listeners3 = new Set<(ev: RuntimeEventV1) => void>()
    const p3 = awaitSuccessfulSessionTurn(
      (cb) => {
        listeners3.add(cb)
        return () => listeners3.delete(cb)
      },
      { sessionId: ref.id, requestId: asRequestId('req-interrupted'), label: 'interrupted', timeoutMs: 2_000 },
    )
    for (const cb of listeners3) {
      cb({
        ...base,
        kind: 'turn.completed',
        sessionRef: ref,
        execution: { providerInstanceId: pid, nativeExecutionId: 'exec-1', turnId: 'turn-1', generation: 1 },
        outcome: 'interrupted',
      })
    }
    await expect(p3).rejects.toThrow(/non-completed outcome=interrupted/)

    // 3b. turn-completed mode correlates strictly to command.settled.execution:
    //     another turn B completing on the same session must NOT mask target turn A failing.
    const execA = { providerInstanceId: pid, nativeExecutionId: 'exec-A', turnId: 'turn-A', generation: 1 }
    const execB = { providerInstanceId: pid, nativeExecutionId: 'exec-B', turnId: 'turn-B', generation: 1 }
    const listeners3b = new Set<(ev: RuntimeEventV1) => void>()
    const p3b = awaitSuccessfulSessionTurn(
      (cb) => {
        listeners3b.add(cb)
        return () => listeners3b.delete(cb)
      },
      { sessionId: ref.id, requestId: asRequestId('req-turn-a-fail'), label: 'turn-a-fail', waitFor: 'turn-completed', timeoutMs: 2_000 },
    )
    for (const cb of listeners3b) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-turn-a-fail'), execution: execA, outcome: 'completed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execB, outcome: 'completed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execA, outcome: 'failed' })
    }
    await expect(p3b).rejects.toThrow(/non-completed outcome=failed/)

    // 3c. turn-completed mode positive control: unrelated turn B failing is ignored; matching turn A completing resolves.
    const listeners3c = new Set<(ev: RuntimeEventV1) => void>()
    const p3c = awaitSuccessfulSessionTurn(
      (cb) => {
        listeners3c.add(cb)
        return () => listeners3c.delete(cb)
      },
      { sessionId: ref.id, requestId: asRequestId('req-turn-a-ok'), label: 'turn-a-ok', waitFor: 'turn-completed', timeoutMs: 2_000 },
    )
    for (const cb of listeners3c) {
      cb({ ...base, kind: 'command.settled', sessionRef: ref, requestId: asRequestId('req-turn-a-ok'), execution: execA, outcome: 'completed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execB, outcome: 'failed' })
      cb({ ...base, kind: 'turn.completed', sessionRef: ref, execution: execA, outcome: 'completed' })
    }
    await expect(p3c).resolves.toEqual({ requestId: asRequestId('req-turn-a-ok'), outcome: 'completed' })

    // 4. Forward-only 6-hop E02 set MUST fail evaluateE02RingHops.
    const forwardOnly: RingHopRecord[] = [
      { direction: 'forward', kind: 'send', from: 'dsh', to: 'codex', messageId: 'm1', deliveryId: 'd1', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'reply', from: 'codex', to: 'dsh', messageId: 'm2', deliveryId: 'd2', replyTo: 'm1', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'send', from: 'codex', to: 'claude', messageId: 'm3', deliveryId: 'd3', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'reply', from: 'claude', to: 'codex', messageId: 'm4', deliveryId: 'd4', replyTo: 'm3', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'send', from: 'claude', to: 'dsh', messageId: 'm5', deliveryId: 'd5', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'forward', kind: 'reply', from: 'dsh', to: 'claude', messageId: 'm6', deliveryId: 'd6', replyTo: 'm5', observedStates: ['accepted', 'delivered', 'processed'] },
    ]
    const fwdCheck = evaluateE02RingHops(forwardOnly)
    expect(fwdCheck.ok).toBe(false)
    expect(fwdCheck.reasons.some((r) => r.includes('reverse send'))).toBe(true)

    const fullBidirectional: RingHopRecord[] = [
      ...forwardOnly,
      { direction: 'reverse', kind: 'send', from: 'dsh', to: 'claude', messageId: 'm7', deliveryId: 'd7', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'reply', from: 'claude', to: 'dsh', messageId: 'm8', deliveryId: 'd8', replyTo: 'm7', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'send', from: 'claude', to: 'codex', messageId: 'm9', deliveryId: 'd9', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'reply', from: 'codex', to: 'claude', messageId: 'm10', deliveryId: 'd10', replyTo: 'm9', observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'send', from: 'codex', to: 'dsh', messageId: 'm11', deliveryId: 'd11', replyTo: null, observedStates: ['accepted', 'delivered', 'processed'] },
      { direction: 'reverse', kind: 'reply', from: 'dsh', to: 'codex', messageId: 'm12', deliveryId: 'd12', replyTo: 'm11', observedStates: ['accepted', 'delivered', 'processed'] },
    ]
    expect(evaluateE02RingHops(fullBidirectional).ok).toBe(true)
  })

  it('E01 (live): isolates provider install, uninstall, and reload in a shared registry with retained session data', async (ctx) => {
    const res = await runLiveE01()
    if (res.status === 'NOT_VERIFIED') {
      expect(res.manifest.status).toBe('NOT_VERIFIED')
      expect(res.manifest.credentialsPresent).toBe(false)
      expect(res.releaseGateEligible).toBe(false)
      ctx.skip(res.manifest.notes)
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models).toHaveLength(3)
    expect(res.releaseGateEligible).toBe(true)
  }, 300_000)

  it('E02 (live): exchanges active messages and linked replies in both forward and reverse rings with 0 conductor relay', async (ctx) => {
    const res = await runLiveE02()
    if (res.status === 'NOT_VERIFIED') {
      expect(res.manifest.status).toBe('NOT_VERIFIED')
      expect(res.manifest.credentialsPresent).toBe(false)
      expect(res.releaseGateEligible).toBe(false)
      ctx.skip(res.manifest.notes)
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.manifest.mode).toBe('real')
    expect(res.manifest.credentialsPresent).toBe(true)
    expect(res.manifest.models).toHaveLength(3)
    expect(res.releaseGateEligible).toBe(true)
  }, 600_000)
})
