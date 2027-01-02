/**
 * Unit and fake-port tests for the DSH ADR-0011 Decision bridge (R05 `DEC-03`) and RFC 8785
 * canonical action-digest parity with `@conductable/provider-codex`.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  asRequestId,
  asRevision,
  canonicalJson,
  computeActionDigest as computeSharedActionDigest,
  conductableError,
  fail,
  ok,
  toIsoTimestamp,
  type Disposer,
  type JsonValue,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  asDecisionId,
  type DecisionEventV1,
  type DecisionId,
  type DecisionV1,
  type RequestDecisionInputV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  asSessionId,
  type PendingRequest,
  type RuntimeEventV1,
  type SessionClientV1,
} from '@conductable/api-v1/session'
import { computeActionDigest } from '../domain/action-digest.js'
import {
  adaptSessionClientToDecisionSessionPort,
  createDshDecisionBridge,
  deriveStableExpiresAt,
  deterministicDshApplyRequestId,
  deterministicDshRequestDecisionId,
  mapDshPendingRequestToDecisionInput,
  type DshApplyDispatchResult,
  type DshApproverApplyPort,
  type DshDecisionCoordinationPort,
  type DshDecisionSessionPort,
} from './dsh-decision-bridge.js'

const PROVIDER_ID = asProviderInstanceId('dsh:local')
const FOREIGN_PROVIDER_ID = asProviderInstanceId('codex:local')
const SESSION_ID = asSessionId('sess-dsh-1')
const SCOPE_ID = 'scope-team-1' as ScopeId
const OWNER_ID = 'human:alice' as ParticipantId
const NOW = toIsoTimestamp(Date.parse('2027-01-01T12:00:00.000Z'))
const FUTURE = toIsoTimestamp(Date.parse('2027-01-01T12:10:00.000Z'))
const PAST = toIsoTimestamp(Date.parse('2027-01-01T11:50:00.000Z'))

function makePending(overrides: Partial<PendingRequest> = {}): PendingRequest {
  const detail = overrides.detail ?? { toolName: 'bash', callId: 'c1', arguments: { cmd: 'ls -la', cwd: '/work' } }
  const actionDigest =
    overrides.actionDigest ??
    `sha256:${createHash('sha256').update(canonicalJson({ kind: 'approval', payload: detail } as JsonValue)).digest('hex')}`
  return {
    nativeRequestId: 'dsh-appr-uuid-1',
    sessionRef: { id: SESSION_ID, providerInstanceId: PROVIDER_ID, nativeId: asNativeSessionId('native-1') },
    kind: 'approval',
    status: 'pending',
    actionDigest,
    summary: 'Approve bash',
    generation: 1,
    createdAt: NOW,
    detail,
    ...overrides,
  }
}

function makeDecision(overrides: Partial<DecisionV1> = {}): DecisionV1 {
  const pending = makePending()
  const id = overrides.id ?? asDecisionId('dec-1')
  return {
    id,
    requester: OWNER_ID,
    scopeId: SCOPE_ID,
    target: pending.sessionRef,
    nativeRequestId: pending.nativeRequestId,
    actionDigest: pending.actionDigest,
    sessionGeneration: pending.generation,
    route: [{ stageIndex: 0, approverId: OWNER_ID, kind: 'human' }],
    currentStage: 0,
    revision: asRevision(2),
    expiresAt: FUTURE,
    status: 'approved',
    applyState: 'pending',
    decision: { action: 'approve', decisionId: id },
    createdAt: NOW,
    updatedAt: NOW,
    decidedBy: OWNER_ID,
    decidedAt: NOW,
    ...overrides,
  }
}

async function defaultResolveImpl(input: {
  requestId: ReturnType<typeof asRequestId>
}): Promise<ResultV1<DshApplyDispatchResult>> {
  return ok({ state: 'completed', receipt: { requestId: input.requestId, status: 'accepted' } })
}

function createFakePorts() {
  const sessionListeners = new Set<(ev: RuntimeEventV1) => void>()
  const decisionListeners = new Set<(ev: DecisionEventV1) => void>()
  const decisions = new Map<DecisionId, DecisionV1>()
  const requestInputs: RequestDecisionInputV1[] = []
  let nextDecNum = 1

  const coordination: DshDecisionCoordinationPort = {
    query: vi.fn(async (name: string, input: { decisionId?: DecisionId }) => {
      if (name === 'getDecision' && input.decisionId) {
        const found = decisions.get(input.decisionId)
        return found ? ok(found) : fail(conductableError('NOT_FOUND', 'Decision not found'))
      }
      return fail(conductableError('UNSUPPORTED', `Unsupported query ${name}`))
    }) as unknown as DshDecisionCoordinationPort['query'],
    command: vi.fn(async (name: string, input: RequestDecisionInputV1) => {
      if (name !== 'requestDecision') return fail(conductableError('UNSUPPORTED', `Unsupported command ${name}`))
      requestInputs.push(input)
      const id = asDecisionId(`dec-${nextDecNum++}`)
      const baseDec = makeDecision({
        id,
        target: input.target,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        sessionGeneration: input.sessionGeneration,
        scopeId: input.scopeId,
        expiresAt: input.expiresAt,
        revision: asRevision(1),
        status: 'pending',
        applyState: 'not-applied',
      })
      const { decision: _unused, ...dec } = baseDec
      decisions.set(id, dec)
      return ok({ decision: dec, receipt: { requestId: input.requestId, status: 'accepted' as const } })
    }) as unknown as DshDecisionCoordinationPort['command'],
    subscribeDecisions: vi.fn((_filter, listener) => {
      decisionListeners.add(listener)
      return () => { decisionListeners.delete(listener) }
    }),
  }

  const resolveCalls: Array<{
    sessionRef: PendingRequest['sessionRef']
    requestId: ReturnType<typeof asRequestId>
    nativeRequestId: string
    actionDigest: string
    generation: number
    decision: NonNullable<DecisionV1['decision']>
  }> = []

  let resolveImpl: (
    input: (typeof resolveCalls)[number],
  ) => Promise<ResultV1<DshApplyDispatchResult>> = defaultResolveImpl

  const applyPort: DshApproverApplyPort = {
    resolveRequest: vi.fn(async (input) => {
      resolveCalls.push(input)
      return resolveImpl(input)
    }),
  }

  const session: Pick<DshDecisionSessionPort, 'subscribe'> = {
    subscribe: vi.fn((listener) => {
      sessionListeners.add(listener)
      return () => { sessionListeners.delete(listener) }
    }),
  }

  return {
    coordination,
    session,
    applyPort,
    decisions,
    requestInputs,
    resolveCalls,
    setResolveImpl: (fn: typeof resolveImpl) => { resolveImpl = fn },
    emitSession: (ev: RuntimeEventV1) => {
      for (const l of sessionListeners) l(ev)
    },
    emitDecision: (ev: DecisionEventV1) => {
      for (const l of decisionListeners) l(ev)
    },
  }
}

describe('RFC 8785 canonical JSON and actionDigest', () => {
  it('delegates to @conductable/api-v1 computeActionDigest (RFC 8785 §3.2.3 keys, integer keys, __proto__, -0, tool arguments, and NaN/Infinity rejection)', async () => {
    const rfc8785 = {
      '\ufb33': 'hebrew-presentation',
      '😀': 'grinning-face',
      '\u20ac': 'euro',
      '\u0080': 'control',
      a: 'lower',
      A: 'upper',
      '1': 'digit',
      '\r': 'cr',
    }
    expect(await computeActionDigest('approval', rfc8785)).toBe(
      await computeSharedActionDigest({ kind: 'approval', payload: rfc8785 } as JsonValue),
    )

    // Regression: ES integer-index key enumeration must NOT reorder "10" after "2",
    // -0 normalizes to 0, and own "__proto__" keys from JSON.parse must be preserved verbatim.
    expect(await computeActionDigest('approval', { '2': 1, '10': 2, zero: -0 })).toBe(
      await computeSharedActionDigest({ kind: 'approval', payload: { '10': 2, '2': 1, zero: 0 } }),
    )
    const protoPayload = JSON.parse('{"__proto__":1}') as Record<string, unknown>
    expect(await computeActionDigest('approval', protoPayload)).toBe(
      await computeSharedActionDigest({ kind: 'approval', payload: protoPayload as JsonValue }),
    )

    // Independent SHA-256 check proving tool arguments are hashed
    const expectedCanonical =
      '{"kind":"approval","payload":{"arguments":{"10":"ten","2":"two"},"callId":"c1","reason":"run","toolName":"bash"}}'
    const independentSha = `sha256:${createHash('sha256').update(expectedCanonical).digest('hex')}`
    const digestA = await computeActionDigest('approval', {
      toolName: 'bash',
      callId: 'c1',
      reason: 'run',
      arguments: { '2': 'two', '10': 'ten' },
    })
    const digestB = await computeActionDigest('approval', {
      toolName: 'bash',
      callId: 'c1',
      reason: 'run',
      arguments: { '2': 'two', '10': 'TEN-CHANGED' },
    })
    expect(digestA).toBe(independentSha)
    expect(digestA).not.toBe(digestB)

    // Non-finite numbers (including JSON.parse overflow 1e400 -> Infinity and NaN) must be rejected,
    // never silently normalized to null.
    const overflow = JSON.parse('{"amount":1e400}') as Record<string, unknown>
    await expect(computeActionDigest('approval', overflow)).rejects.toThrow(RangeError)
    await expect(computeActionDigest('approval', { amount: Number.NaN })).rejects.toThrow(RangeError)
    await expect(computeActionDigest('approval', { amount: -Infinity })).rejects.toThrow(RangeError)
    // Explicit null remains valid and deterministic
    expect(await computeActionDigest('approval', { amount: null })).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

describe('DSH decision bridge (ADR-0011 DEC-03)', () => {
  it('maps PendingRequest deterministically and opens idempotent Decisions on request.opened', async () => {
    const fake = createFakePorts()
    const pending = makePending()
    const mapped = mapDshPendingRequestToDecisionInput(pending, {
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p, 60_000),
    })
    expect(mapped.requestId).toBe(deterministicDshRequestDecisionId(pending))
    expect(mapped.domain).toBe('bash')
    expect(mapped.expiresAt).toBe(toIsoTimestamp(Date.parse('2027-01-01T12:01:00.000Z')))

    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      now: () => NOW,
    })

    const res = await bridge.requestDecisionForPending(pending)
    expect(res.ok).toBe(true)
    expect(fake.requestInputs).toHaveLength(1)
    expect(fake.requestInputs[0]?.actionDigest).toBe(pending.actionDigest)
    expect(fake.requestInputs[0]?.sessionGeneration).toBe(pending.generation)

    // Foreign provider pending request is rejected with INVALID
    const foreign = await bridge.requestDecisionForPending(
      makePending({ sessionRef: { id: SESSION_ID, providerInstanceId: FOREIGN_PROVIDER_ID, nativeId: asNativeSessionId('n') } }),
    )
    expect(foreign.ok).toBe(false)
    if (!foreign.ok) expect(foreign.error.code).toBe('INVALID')

    bridge.dispose()
  })

  it('rejects concurrent intake payload mismatch for the same native request with CONFLICT', async () => {
    const fake = createFakePorts()
    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      now: () => NOW,
    })
    const p1 = makePending({ nativeRequestId: 'dsh-appr-race', actionDigest: 'sha256:aaa' })
    const p2 = makePending({ nativeRequestId: 'dsh-appr-race', actionDigest: 'sha256:bbb' })
    const [r1, r2] = await Promise.all([
      bridge.requestDecisionForPending(p1),
      bridge.requestDecisionForPending(p2),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.error.code).toBe('CONFLICT')
    bridge.dispose()
  })

  it('applies approved/denied Decisions with canonical apply_v1 key, replays idempotently, and rejects mutated replays', async () => {
    const fake = createFakePorts()
    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      resolveApproverApplyPort: () => ok(fake.applyPort),
      now: () => NOW,
    })
    const dec = makeDecision()
    const first = await bridge.applyDecision(dec)
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.value.kind).toBe('applied')
    expect(fake.resolveCalls).toHaveLength(1)
    expect(fake.resolveCalls[0]?.requestId).toBe(deterministicDshApplyRequestId(dec.id, dec.revision))
    expect(fake.resolveCalls[0]?.actionDigest).toBe(dec.actionDigest)
    expect(fake.resolveCalls[0]?.generation).toBe(dec.sessionGeneration)

    // Identical replay returns replayed without re-dispatching
    const replay = await bridge.applyDecision(dec)
    expect(replay.ok).toBe(true)
    if (replay.ok) expect(replay.value.kind).toBe('replayed')
    expect(fake.resolveCalls).toHaveLength(1)

    // Mutated replay for same revision fails with CONFLICT
    const mutated = await bridge.applyDecision({ ...dec, actionDigest: 'sha256:tampered' })
    expect(mutated.ok).toBe(false)
    if (!mutated.ok) expect(mutated.error.code).toBe('CONFLICT')

    // Stale lower revision fails with CONFLICT
    const staleRev = await bridge.applyDecision({ ...dec, revision: asRevision(1) })
    expect(staleRev.ok).toBe(false)
    if (!staleRev.ok) expect(staleRev.error.code).toBe('CONFLICT')

    bridge.dispose()
  })

  it('fails safe when volatile native callback is lost (request.closed, disconnect, resyncRequired, or provider EXPIRED)', async () => {
    const fake = createFakePorts()
    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      resolveApproverApplyPort: () => ok(fake.applyPort),
      now: () => NOW,
    })

    // 1. Native request closed before apply -> skipped safely, zero resolveRequest calls
    const pending1 = makePending({ nativeRequestId: 'dsh-appr-closed' })
    await bridge.requestDecisionForPending(pending1)
    fake.emitSession({
      kind: 'request.closed',
      generation: 1,
      sequence: 1,
      occurredAt: NOW,
      source: 'native-event',
      confidence: 'authoritative',
      providerInstanceId: PROVIDER_ID,
      sessionRef: pending1.sessionRef,
      nativeRequestId: pending1.nativeRequestId,
      requestGeneration: pending1.generation,
      status: 'expired',
    })
    const closedApply = await bridge.applyDecision(
      makeDecision({ id: asDecisionId('dec-closed'), nativeRequestId: pending1.nativeRequestId, actionDigest: pending1.actionDigest }),
    )
    expect(closedApply.ok).toBe(true)
    if (closedApply.ok) expect(closedApply.value.kind).toBe('skipped')
    expect(fake.resolveCalls).toHaveLength(0)

    // 2. Provider disconnect fences all open native requests across restart
    const pending2 = makePending({ nativeRequestId: 'dsh-appr-disc' })
    await bridge.requestDecisionForPending(pending2)
    fake.emitSession({
      kind: 'provider.connectivity',
      generation: 1,
      sequence: 2,
      occurredAt: NOW,
      source: 'native-event',
      confidence: 'authoritative',
      providerInstanceId: PROVIDER_ID,
      connectivity: 'disconnected',
    })
    const discApply = await bridge.applyDecision(
      makeDecision({ id: asDecisionId('dec-disc'), nativeRequestId: pending2.nativeRequestId, actionDigest: pending2.actionDigest }),
    )
    expect(discApply.ok).toBe(true)
    if (discApply.ok) expect(discApply.value.kind).toBe('skipped')
    expect(fake.resolveCalls).toHaveLength(0)

    // 3. Lost volatile callback at provider (EXPIRED) fails safe, fences key, and is NOT cached as applied
    fake.setResolveImpl(async () => fail(conductableError('EXPIRED', 'Pending native request not found')))
    const decLost = makeDecision({ id: asDecisionId('dec-lost'), nativeRequestId: 'dsh-appr-lost' })
    const lostRes = await bridge.applyDecision(decLost)
    expect(lostRes.ok).toBe(false)
    if (!lostRes.ok) expect(lostRes.error.code).toBe('EXPIRED')
    expect(fake.resolveCalls).toHaveLength(1)

    // Subsequent attempt for the same lost native request is fenced and does not hit provider again
    const retryLost = await bridge.applyDecision({ ...decLost, revision: asRevision(3) })
    expect(retryLost.ok).toBe(true)
    if (retryLost.ok) expect(retryLost.value.kind).toBe('skipped')
    expect(fake.resolveCalls).toHaveLength(1)

    bridge.dispose()
  })

  it('records IN_DOUBT without blind resend and refuses expired or inconsistent Decisions', async () => {
    const fake = createFakePorts()
    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      resolveApproverApplyPort: () => ok(fake.applyPort),
      now: () => NOW,
    })

    // Expired decision skipped
    const expRes = await bridge.applyDecision(makeDecision({ id: asDecisionId('dec-exp'), expiresAt: PAST }))
    expect(expRes.ok).toBe(true)
    if (expRes.ok) expect(expRes.value.kind).toBe('skipped')

    // Inconsistent status/action rejected with CONFLICT
    const badAct = await bridge.applyDecision(
      makeDecision({ id: asDecisionId('dec-bad'), status: 'denied', decision: { action: 'approve' } }),
    )
    expect(badAct.ok).toBe(false)
    if (!badAct.ok) expect(badAct.error.code).toBe('CONFLICT')

    // IN_DOUBT cached so replay returns in-doubt with zero blind resend
    fake.setResolveImpl(async () => fail(conductableError('IN_DOUBT', 'Outcome uncertain')))
    const decDoubt = makeDecision({ id: asDecisionId('dec-doubt'), nativeRequestId: 'dsh-appr-doubt' })
    const d1 = await bridge.applyDecision(decDoubt)
    expect(d1.ok).toBe(true)
    if (d1.ok) expect(d1.value.kind).toBe('in-doubt')
    const d2 = await bridge.applyDecision(decDoubt)
    expect(d2.ok).toBe(true)
    if (d2.ok) expect(d2.value.kind).toBe('in-doubt')
    expect(fake.resolveCalls).toHaveLength(1)

    bridge.dispose()
    const afterDispose = await bridge.applyDecision(makeDecision({ id: asDecisionId('dec-after') }))
    expect(afterDispose.ok).toBe(false)
    if (!afterDispose.ok) expect(afterDispose.error.code).toBe('UNAVAILABLE')
  })

  it('delegates apply when resolveApproverApplyPort is omitted and adapts SessionClientV1 cleanly', async () => {
    const fake = createFakePorts()
    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      now: () => NOW,
    })
    const res = await bridge.applyDecision(makeDecision())
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.kind).toBe('skipped')
    bridge.dispose()

    // SessionClientV1 adapter forwards subscribe filter and resolveRequest command
    const mockClient = {
      subscribe: vi.fn((_filter, _listener): Disposer => () => {}),
      command: vi.fn(async () => ok({ state: 'completed' as const })),
    } as unknown as SessionClientV1
    const adapted = adaptSessionClientToDecisionSessionPort(mockClient, PROVIDER_ID)
    const unsub = adapted.subscribe(() => {})
    unsub()
    const adaptedRes = await adapted.resolveRequest({
      sessionRef: makePending().sessionRef,
      requestId: asRequestId('apply_v1_dec-1_r2'),
      nativeRequestId: 'dsh-appr-1',
      actionDigest: 'sha256:abc',
      generation: 1,
      decision: { action: 'approve' },
    })
    expect(adaptedRes.ok).toBe(true)
    if (adaptedRes.ok) expect(adaptedRes.value.state).toBe('completed')
  })

  it('fences lower-revision approval against higher-revision denial across both resolver completion orders', async () => {
    // Order A: rev 3 denial starts first and holds its resolver while rev 2 approval arrives
    {
      const fake = createFakePorts()
      let releaseRev3!: () => void
      const rev3Held = new Promise<void>((r) => { releaseRev3 = r })
      const bridge = createDshDecisionBridge({
        providerInstanceId: PROVIDER_ID,
        scopeId: SCOPE_ID,
        defaultExpiresAt: (p) => deriveStableExpiresAt(p),
        coordination: fake.coordination,
        session: fake.session,
        resolveApproverApplyPort: async (dec) => {
          if (dec.revision === asRevision(3)) await rev3Held
          return ok(fake.applyPort)
        },
        now: () => NOW,
      })

      const rev3Deny = makeDecision({
        id: asDecisionId('dec-race-a'),
        revision: asRevision(3),
        status: 'denied',
        decision: { action: 'deny', decisionId: asDecisionId('dec-race-a') },
      })
      const rev2Approve = makeDecision({
        id: asDecisionId('dec-race-a'),
        revision: asRevision(2),
        status: 'approved',
        decision: { action: 'approve', decisionId: asDecisionId('dec-race-a') },
      })

      const p3 = bridge.applyDecision(rev3Deny)
      await Promise.resolve()
      const r2 = await bridge.applyDecision(rev2Approve)
      releaseRev3()
      const r3 = await p3

      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.error.code).toBe('CONFLICT')
      expect(r3.ok).toBe(true)
      expect(fake.resolveCalls).toHaveLength(1)
      expect(fake.resolveCalls[0]?.decision.action).toBe('deny')
      bridge.dispose()
    }

    // Order B: rev 2 approval starts first and holds its resolver while rev 3 denial completes
    {
      const fake = createFakePorts()
      let releaseRev2!: () => void
      const rev2Held = new Promise<void>((r) => { releaseRev2 = r })
      const bridge = createDshDecisionBridge({
        providerInstanceId: PROVIDER_ID,
        scopeId: SCOPE_ID,
        defaultExpiresAt: (p) => deriveStableExpiresAt(p),
        coordination: fake.coordination,
        session: fake.session,
        resolveApproverApplyPort: async (dec) => {
          if (dec.revision === asRevision(2)) await rev2Held
          return ok(fake.applyPort)
        },
        now: () => NOW,
      })

      const rev2Approve = makeDecision({
        id: asDecisionId('dec-race-b'),
        revision: asRevision(2),
        status: 'approved',
        decision: { action: 'approve', decisionId: asDecisionId('dec-race-b') },
      })
      const rev3Deny = makeDecision({
        id: asDecisionId('dec-race-b'),
        revision: asRevision(3),
        status: 'denied',
        decision: { action: 'deny', decisionId: asDecisionId('dec-race-b') },
      })

      const p2 = bridge.applyDecision(rev2Approve)
      await Promise.resolve()
      const r3 = await bridge.applyDecision(rev3Deny)
      releaseRev2()
      const r2 = await p2

      expect(r3.ok).toBe(true)
      expect(r2.ok).toBe(false)
      if (!r2.ok) expect(r2.error.code).toBe('CONFLICT')
      expect(fake.resolveCalls).toHaveLength(1)
      expect(fake.resolveCalls[0]?.decision.action).toBe('deny')
      bridge.dispose()
    }
  })

  it('fences restored Decisions without local request.opened when provider disconnects or requires resync mid-apply', async () => {
    for (const kind of ['resync', 'disconnect'] as const) {
      const fake = createFakePorts()
      let releaseResolver!: () => void
      const resolverHeld = new Promise<void>((r) => { releaseResolver = r })
      const bridge = createDshDecisionBridge({
        providerInstanceId: PROVIDER_ID,
        scopeId: SCOPE_ID,
        defaultExpiresAt: (p) => deriveStableExpiresAt(p),
        coordination: fake.coordination,
        session: fake.session,
        resolveApproverApplyPort: async () => {
          await resolverHeld
          return ok(fake.applyPort)
        },
        now: () => NOW,
      })

      // Fresh bridge with NO prior requestDecisionForPending / request.opened
      const pendingApply = bridge.applyDecision(makeDecision({ id: asDecisionId(`dec-restored-${kind}`) }))
      await Promise.resolve()
      if (kind === 'resync') {
        fake.emitSession({
          kind: 'provider.resyncRequired',
          generation: 2,
          sequence: 1,
          occurredAt: NOW,
          source: 'native-event',
          confidence: 'authoritative',
          providerInstanceId: PROVIDER_ID,
          reason: 'restarted',
        })
      } else {
        fake.emitSession({
          kind: 'provider.connectivity',
          generation: 2,
          sequence: 1,
          occurredAt: NOW,
          source: 'native-event',
          confidence: 'authoritative',
          providerInstanceId: PROVIDER_ID,
          connectivity: 'disconnected',
        })
      }
      releaseResolver()
      const res = await pendingApply
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.value.kind).toBe('skipped')
      expect(fake.resolveCalls).toHaveLength(0)

      // Immediate retry of the same stale generation-1 Decision must remain fenced (zero dispatch)
      const retryRes = await bridge.applyDecision(makeDecision({ id: asDecisionId(`dec-restored-${kind}`) }))
      expect(retryRes.ok).toBe(true)
      if (retryRes.ok) expect(retryRes.value.kind).toBe('skipped')
      expect(fake.resolveCalls).toHaveLength(0)

      // Positive control: a fresh live generation-2 request on the same bridge applies cleanly
      const freshGen2 = makePending({ nativeRequestId: `dsh-appr-live-g2-${kind}`, generation: 2 })
      const freshDec = makeDecision({
        id: asDecisionId(`dec-live-g2-${kind}`),
        nativeRequestId: freshGen2.nativeRequestId,
        actionDigest: freshGen2.actionDigest,
        sessionGeneration: 2,
      })
      const liveRes = await bridge.applyDecision(freshDec)
      expect(liveRes.ok).toBe(true)
      if (liveRes.ok) expect(liveRes.value.kind).toBe('applied')
      expect(fake.resolveCalls).toHaveLength(1)
      expect(fake.resolveCalls[0]?.generation).toBe(2)

      bridge.dispose()
    }
  })

  it('fences decision.decided when provider.resyncRequired occurs while getDecision is in flight', async () => {
    const fake = createFakePorts()
    const staleDec = makeDecision({ id: asDecisionId('dec-get-race'), sessionGeneration: 1 })
    let releaseGet!: () => void
    const getHeld = new Promise<void>((r) => { releaseGet = r })
    fake.coordination.query = vi.fn(async () => {
      await getHeld
      return ok(staleDec)
    }) as unknown as DshDecisionCoordinationPort['query']

    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      resolveApproverApplyPort: () => ok(fake.applyPort),
      now: () => NOW,
    })

    // Emit decision.decided, then gen-2 provider.resyncRequired BEFORE getDecision resolves with gen-1 Decision
    fake.emitDecision({
      kind: 'decision.decided',
      sequence: 1,
      occurredAt: NOW,
      source: 'coordination',
      decisionId: staleDec.id,
      status: 'approved',
      decidedBy: OWNER_ID,
      revision: staleDec.revision,
    })
    fake.emitSession({
      kind: 'provider.resyncRequired',
      generation: 2,
      sequence: 1,
      occurredAt: NOW,
      source: 'native-event',
      confidence: 'authoritative',
      providerInstanceId: PROVIDER_ID,
      reason: 'restarted',
    })
    releaseGet()
    // Drain microtasks
    await new Promise((r) => setTimeout(r, 20))
    expect(fake.resolveCalls).toHaveLength(0)

    // Subsequent direct retry of the same stale gen-1 Decision is also fenced
    const retry = await bridge.applyDecision(staleDec)
    expect(retry.ok).toBe(true)
    if (retry.ok) expect(retry.value.kind).toBe('skipped')
    expect(fake.resolveCalls).toHaveLength(0)

    // Minor control: direct intake of a previously unseen gen-1 pending request after gen-2 resync fails with EXPIRED
    const staleIntake = await bridge.requestDecisionForPending(
      makePending({ nativeRequestId: 'dsh-appr-unseen-g1', generation: 1 }),
    )
    expect(staleIntake.ok).toBe(false)
    if (!staleIntake.ok) expect(staleIntake.error.code).toBe('EXPIRED')
    expect(fake.requestInputs).toHaveLength(0)
    bridge.dispose()
  })

  it('fences same-generation disconnect during failed approver lookup across immediate retries while allowing fresh gen-2 apply', async () => {
    const fake = createFakePorts()
    let releaseFirstLookup!: () => void
    const firstLookupHeld = new Promise<void>((r) => { releaseFirstLookup = r })
    let lookupCalls = 0
    const bridge = createDshDecisionBridge({
      providerInstanceId: PROVIDER_ID,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      coordination: fake.coordination,
      session: fake.session,
      resolveApproverApplyPort: async () => {
        lookupCalls += 1
        if (lookupCalls === 1) {
          await firstLookupHeld
          return fail(conductableError('UNAVAILABLE', 'Approver lookup failed'))
        }
        return ok(fake.applyPort)
      },
      now: () => NOW,
    })

    const restoredGen1 = makeDecision({ id: asDecisionId('dec-same-gen-fail'), sessionGeneration: 1 })
    const firstAttempt = bridge.applyDecision(restoredGen1)
    await Promise.resolve()

    // Same-generation disconnect arrives while the failing resolver is pending
    fake.emitSession({
      kind: 'provider.connectivity',
      generation: 1,
      sequence: 1,
      occurredAt: NOW,
      source: 'native-event',
      confidence: 'authoritative',
      providerInstanceId: PROVIDER_ID,
      connectivity: 'disconnected',
    })
    releaseFirstLookup()

    const firstRes = await firstAttempt
    expect(firstRes.ok).toBe(false)
    if (!firstRes.ok) expect(firstRes.error.code).toBe('UNAVAILABLE')
    expect(fake.resolveCalls).toHaveLength(0)

    // Immediate retry with a now-succeeding resolver must still be fenced (zero resolveRequest calls)
    const retryRes = await bridge.applyDecision(restoredGen1)
    expect(retryRes.ok).toBe(true)
    if (retryRes.ok) expect(retryRes.value.kind).toBe('skipped')
    expect(fake.resolveCalls).toHaveLength(0)

    // Fresh generation-2 live request succeeds cleanly
    const freshPending = makePending({ nativeRequestId: 'dsh-appr-fresh-g2', generation: 2 })
    const freshDec = makeDecision({
      id: asDecisionId('dec-fresh-g2'),
      nativeRequestId: freshPending.nativeRequestId,
      actionDigest: freshPending.actionDigest,
      sessionGeneration: 2,
    })
    const freshRes = await bridge.applyDecision(freshDec)
    expect(freshRes.ok).toBe(true)
    if (freshRes.ok) expect(freshRes.value.kind).toBe('applied')
    expect(fake.resolveCalls).toHaveLength(1)
    expect(fake.resolveCalls[0]?.generation).toBe(2)

    bridge.dispose()
  })
})
