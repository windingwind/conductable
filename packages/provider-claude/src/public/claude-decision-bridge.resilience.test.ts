/**
 * Resilience, concurrency, and fail-safe tests for `createClaudeDecisionBridge` (ADR-0011 §4):
 * revision watermark races across held approver resolution, rejected/conflicting intake
 * preservation, disconnect/resync epoch fencing on fresh bridges, restart fail-safe, skipped
 * statuses, and `IN_DOUBT` caching without blind resend.
 */
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  ok,
  type ResultV1,
} from '@conductable/api-v1/common'
import { asDecisionId, type DecisionV1 } from '@conductable/api-v1/coordination'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type RuntimeEventV1,
} from '@conductable/api-v1/session'
import { computeActionDigest } from '../domain/types.js'
import {
  createClaudeDecisionBridge,
  type ClaudeApproverApplyPort,
  type ClaudeDecisionSessionPort,
} from './claude-decision-bridge.js'
import {
  APPROVER_ID,
  BASE_TIME,
  FUTURE_EXPIRY,
  PAST_EXPIRY,
  REQUESTER_ID,
  SCOPE_ID,
  flushMicrotasks,
  makeFakeClaudeTransport,
  makeFakeCoordination,
  makeTestProviderPort,
} from './claude-decision-bridge.test-helpers.js'
import { ClaudeRuntimeProvider } from './claude-provider.js'

describe('createClaudeDecisionBridge resilience & concurrency (ADR-0011 §4)', () => {
  it('fences older revision while newer revision awaits resolveApproverApplyPort (both resolution orders)', async () => {
    // Order A: rev 3 deny held in resolver -> rev 2 approve submitted -> rev 2 rejected with CONFLICT, only rev 3 deny dispatched.
    {
      const { transport, turns } = makeFakeClaudeTransport()
      const provider = new ClaudeRuntimeProvider(transport, {
        providerInstanceId: asProviderInstanceId('claude:test'),
      })
      let resolveCalls = 0
      const providerPort = makeTestProviderPort(provider, { onResolveCall: () => { resolveCalls += 1 } })
      const coord = makeFakeCoordination()
      let releaseRev3!: () => void
      const rev3Held = new Promise<void>((r) => {
        releaseRev3 = r
      })

      const bridge = createClaudeDecisionBridge({
        providerInstanceId: provider.describe().id,
        coordination: coord.port,
        session: providerPort,
        resolveApproverApplyPort: async (decision) => {
          if (decision.revision === 3) await rev3Held
          return ok(providerPort)
        },
        scopeId: SCOPE_ID,
        defaultExpiresAt: () => FUTURE_EXPIRY,
        now: () => BASE_TIME,
      })

      await provider.create({
        requestId: asRequestId('create-race-a'),
        workspace: { rootPath: '/tmp/claude-bridge-race-a' },
        initialPrompt: 'Write file',
      })
      const turn = turns[0]!
      const outcomePromise = turn.askPermission({
        toolName: 'Write',
        toolUseId: 'toolu_race_a',
        input: { file_path: 'race-a.txt', content: 'x' },
      })
      await flushMicrotasks()
      const opened = [...coord.decisions.values()][0]!

      const rev3Promise = bridge.applyDecision({
        ...opened,
        status: 'denied',
        decision: { action: 'deny', reason: 'rev3 denied' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(3),
      })
      await flushMicrotasks()

      const rev2Result = await bridge.applyDecision({
        ...opened,
        status: 'approved',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(2),
      })
      expect(rev2Result.ok).toBe(false)
      if (!rev2Result.ok) expect(rev2Result.error.code).toBe('CONFLICT')

      releaseRev3()
      const rev3Result = await rev3Promise
      expect(rev3Result.ok).toBe(true)
      expect(await outcomePromise).toEqual({ kind: 'deny', message: 'rev3 denied' })
      expect(resolveCalls).toBe(1)

      turn.finish()
      bridge.dispose()
      provider.dispose()
    }

    // Order B: rev 2 approve held in resolver -> rev 3 deny arrives and finishes -> rev 2 rejected post-await with CONFLICT.
    {
      const { transport, turns } = makeFakeClaudeTransport()
      const provider = new ClaudeRuntimeProvider(transport, {
        providerInstanceId: asProviderInstanceId('claude:test'),
      })
      let resolveCalls = 0
      const providerPort = makeTestProviderPort(provider, { onResolveCall: () => { resolveCalls += 1 } })
      const coord = makeFakeCoordination()
      let releaseRev2!: () => void
      const rev2Held = new Promise<void>((r) => {
        releaseRev2 = r
      })

      const bridge = createClaudeDecisionBridge({
        providerInstanceId: provider.describe().id,
        coordination: coord.port,
        session: providerPort,
        resolveApproverApplyPort: async (decision) => {
          if (decision.revision === 2) await rev2Held
          return ok(providerPort)
        },
        scopeId: SCOPE_ID,
        defaultExpiresAt: () => FUTURE_EXPIRY,
        now: () => BASE_TIME,
      })

      await provider.create({
        requestId: asRequestId('create-race-b'),
        workspace: { rootPath: '/tmp/claude-bridge-race-b' },
        initialPrompt: 'Write file',
      })
      const turn = turns[0]!
      const outcomePromise = turn.askPermission({
        toolName: 'Write',
        toolUseId: 'toolu_race_b',
        input: { file_path: 'race-b.txt', content: 'x' },
      })
      await flushMicrotasks()
      const opened = [...coord.decisions.values()][0]!

      const rev2Promise = bridge.applyDecision({
        ...opened,
        status: 'approved',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(2),
      })
      await flushMicrotasks()

      const rev3Result = await bridge.applyDecision({
        ...opened,
        status: 'denied',
        decision: { action: 'deny', reason: 'rev3 supersedes rev2' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(3),
      })
      expect(rev3Result.ok).toBe(true)

      releaseRev2()
      const rev2Result = await rev2Promise
      expect(rev2Result.ok).toBe(false)
      if (!rev2Result.ok) expect(rev2Result.error.code).toBe('CONFLICT')
      expect(await outcomePromise).toEqual({ kind: 'deny', message: 'rev3 supersedes rev2' })
      expect(resolveCalls).toBe(1)

      turn.finish()
      bridge.dispose()
      provider.dispose()
    }
  })

  it('prevents conflicting same-generation or older-generation intake from overwriting live binding', async () => {
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    let resolveCalls = 0
    const providerPort = makeTestProviderPort(provider, { onResolveCall: () => { resolveCalls += 1 } })
    const coord = makeFakeCoordination()

    const bridge = createClaudeDecisionBridge({
      providerInstanceId: provider.describe().id,
      coordination: coord.port,
      session: providerPort,
      resolveApproverApplyPort: () => ok(providerPort),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    const created = await provider.create({
      requestId: asRequestId('create-intake-guard'),
      workspace: { rootPath: '/tmp/claude-bridge-intake-guard' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!
    const outcomePromise = turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_guard_1',
      input: { file_path: 'guard.txt', content: 'original' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    // Repeat intake with same native key & generation but conflicting digest -> CONFLICT, original binding intact.
    const conflictingIntake = await bridge.requestDecisionForPending({
      nativeRequestId: 'toolu_guard_1',
      sessionRef: created.data!.sessionRef,
      kind: 'approval',
      status: 'pending',
      summary: 'Tampered duplicate intake',
      actionDigest: computeActionDigest('Write', { file_path: 'guard.txt', content: 'TAMPERED' }),
      createdAt: BASE_TIME,
      generation: 1,
    })
    expect(conflictingIntake.ok).toBe(false)
    if (!conflictingIntake.ok) expect(conflictingIntake.error.code).toBe('CONFLICT')

    // Older generation intake cannot replace a newer generation binding.
    const olderGenIntake = await bridge.requestDecisionForPending({
      nativeRequestId: 'toolu_guard_1',
      sessionRef: created.data!.sessionRef,
      kind: 'approval',
      status: 'pending',
      summary: 'Older generation intake',
      actionDigest: opened.actionDigest,
      createdAt: BASE_TIME,
      generation: 0,
    })
    expect(olderGenIntake.ok).toBe(false)
    if (!olderGenIntake.ok) expect(olderGenIntake.error.code).toBe('CONFLICT')

    // Applying the original matching approval still succeeds with 1 resolveRequest call.
    const applyRes = await bridge.applyDecision({
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
    })
    expect(applyRes.ok).toBe(true)
    expect(await outcomePromise).toEqual({ kind: 'allow' })
    expect(resolveCalls).toBe(1)

    turn.finish()
    bridge.dispose()
    provider.dispose()
  })

  it('fences held applies on a fresh bridge (no local intake) when resyncRequired or disconnect fires', async () => {
    for (const fenceEventKind of ['resync', 'disconnect'] as const) {
      let eventListener: ((ev: RuntimeEventV1) => void) | null = null
      let resolveCalls = 0
      const providerId = asProviderInstanceId('claude:fresh')
      const sessionRef = makeSessionRef(providerId, asNativeSessionId(`sess-${fenceEventKind}`))
      const fakeSession: ClaudeDecisionSessionPort = {
        subscribe(listener) {
          eventListener = listener
          return () => {
            eventListener = null
          }
        },
        async resolveRequest() {
          resolveCalls += 1
          return fail(conductableError('UNAVAILABLE', 'must not be called after provider fence'))
        },
      }
      const coord = makeFakeCoordination()
      let releaseApprover!: (res: ResultV1<ClaudeApproverApplyPort>) => void
      const heldApprover = new Promise<ResultV1<ClaudeApproverApplyPort>>((r) => {
        releaseApprover = r
      })

      const bridge = createClaudeDecisionBridge({
        providerInstanceId: providerId,
        coordination: coord.port,
        session: fakeSession,
        resolveApproverApplyPort: () => heldApprover,
        scopeId: SCOPE_ID,
        defaultExpiresAt: () => FUTURE_EXPIRY,
        now: () => BASE_TIME,
      })

      const externalDecision: DecisionV1 = {
        id: asDecisionId(`dec_ext_${fenceEventKind}`),
        requester: REQUESTER_ID,
        scopeId: SCOPE_ID,
        target: sessionRef,
        nativeRequestId: `toolu_ext_${fenceEventKind}`,
        actionDigest: computeActionDigest('Write', { file_path: 'ext.txt' }),
        sessionGeneration: 1,
        route: [{ stageIndex: 0, approverId: APPROVER_ID, kind: 'human' }],
        currentStage: 0,
        revision: asRevision(2),
        expiresAt: FUTURE_EXPIRY,
        status: 'approved',
        applyState: 'pending',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        createdAt: BASE_TIME,
        updatedAt: BASE_TIME,
      }

      const applyPromise = bridge.applyDecision(externalDecision)
      await flushMicrotasks()

      if (fenceEventKind === 'resync') {
        eventListener!({
          kind: 'provider.resyncRequired',
          providerInstanceId: providerId,
          reason: 'process crashed',
          generation: 1,
          sequence: 1,
          occurredAt: BASE_TIME,
          source: 'hook',
          confidence: 'authoritative',
        })
      } else {
        eventListener!({
          kind: 'provider.connectivity',
          providerInstanceId: providerId,
          connectivity: 'disconnected',
          generation: 1,
          sequence: 1,
          occurredAt: BASE_TIME,
          source: 'hook',
          confidence: 'authoritative',
        })
      }

      releaseApprover(ok(fakeSession))
      const res = await applyPromise
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.value.kind).toBe('skipped')
      expect(resolveCalls).toBe(0)
      bridge.dispose()
    }
  })

  it('never replays volatile approvals after provider restart', async () => {
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    let resolveCalls = 0
    const providerPort = makeTestProviderPort(provider, { onResolveCall: () => { resolveCalls += 1 } })
    const coord = makeFakeCoordination()

    const bridge = createClaudeDecisionBridge({
      providerInstanceId: provider.describe().id,
      coordination: coord.port,
      session: providerPort,
      resolveApproverApplyPort: () => ok(providerPort),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    await provider.create({
      requestId: asRequestId('create-restart'),
      workspace: { rootPath: '/tmp/claude-bridge-restart' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!
    const outcomePromise = turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_restart_1',
      input: { file_path: 'restart.txt', content: 'data' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    provider.dispose()
    const outcome = await outcomePromise
    expect(outcome.kind).toBe('deny')

    const lateApply = await bridge.applyDecision({
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
    })
    expect(lateApply.ok).toBe(true)
    if (lateApply.ok) expect(lateApply.value.kind).toBe('skipped')
    expect(resolveCalls).toBe(0)

    const freshTransport = makeFakeClaudeTransport()
    const freshProvider = new ClaudeRuntimeProvider(freshTransport.transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    const freshPort = makeTestProviderPort(freshProvider)
    const freshBridge = createClaudeDecisionBridge({
      providerInstanceId: freshProvider.describe().id,
      coordination: coord.port,
      session: freshPort,
      resolveApproverApplyPort: () => ok(freshPort),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })
    const postRestart = await freshBridge.applyDecision({
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
    })
    expect(postRestart.ok).toBe(false)
    if (!postRestart.ok) {
      expect(['NOT_FOUND', 'EXPIRED', 'CONFLICT']).toContain(postRestart.error.code)
    }

    bridge.dispose()
    freshBridge.dispose()
    freshProvider.dispose()
  })

  it('skips non-applicable statuses, expired decisions, and caches IN_DOUBT without blind resend', async () => {
    const providerId = asProviderInstanceId('claude:test')
    const sessionRef = makeSessionRef(providerId, asNativeSessionId('sess-skip'))
    let skipCalls = 0
    const fakeSession: ClaudeDecisionSessionPort = {
      subscribe: () => () => {},
      async resolveRequest() {
        skipCalls += 1
        return fail(conductableError('UNAVAILABLE', 'must not be called'))
      },
    }
    const coord = makeFakeCoordination()
    const skipBridge = createClaudeDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: fakeSession,
      resolveApproverApplyPort: () => ok(fakeSession),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    const baseDecision: DecisionV1 = {
      id: asDecisionId('dec_skip'),
      requester: REQUESTER_ID,
      scopeId: SCOPE_ID,
      target: sessionRef,
      nativeRequestId: 'toolu_skip_1',
      actionDigest: computeActionDigest('Write', { file_path: 'skip.txt' }),
      sessionGeneration: 1,
      route: [{ stageIndex: 0, approverId: APPROVER_ID, kind: 'human' }],
      currentStage: 0,
      revision: asRevision(2),
      expiresAt: FUTURE_EXPIRY,
      status: 'approved',
      applyState: 'pending',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    }

    for (const status of ['pending', 'expired', 'cancelled'] as const) {
      const r = await skipBridge.applyDecision({ ...baseDecision, status })
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.value.kind).toBe('skipped')
    }
    for (const patch of [
      { applyState: 'in-doubt' as const },
      { applyState: 'applied' as const },
      { expiresAt: PAST_EXPIRY },
    ]) {
      const r = await skipBridge.applyDecision({ ...baseDecision, ...patch })
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.value.kind).toBe('skipped')
    }
    expect(skipCalls).toBe(0)
    skipBridge.dispose()

    // IN_DOUBT caching without blind resend:
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    let inDoubtCalls = 0
    const inDoubtPort = makeTestProviderPort(provider, {
      onResolveCall: () => { inDoubtCalls += 1 },
      forceInDoubt: () => true,
    })
    const inDoubtBridge = createClaudeDecisionBridge({
      providerInstanceId: provider.describe().id,
      coordination: coord.port,
      session: inDoubtPort,
      resolveApproverApplyPort: () => ok(inDoubtPort),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    await provider.create({
      requestId: asRequestId('create-indoubt'),
      workspace: { rootPath: '/tmp/claude-bridge-indoubt' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!
    void turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_indoubt_1',
      input: { file_path: 'indoubt.txt', content: 'x' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    const inDoubtDecision: DecisionV1 = {
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
    }
    const first = await inDoubtBridge.applyDecision(inDoubtDecision)
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.value.kind).toBe('in-doubt')
    expect(inDoubtCalls).toBe(1)

    const second = await inDoubtBridge.applyDecision(inDoubtDecision)
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.value.kind).toBe('in-doubt')
    expect(inDoubtCalls).toBe(1)

    turn.finish()
    inDoubtBridge.dispose()
    provider.dispose()
  })
})
