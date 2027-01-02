/**
 * Restart fail-safe, skipped-status, and `IN_DOUBT` caching tests for
 * `createClaudeDecisionBridge` (ADR-0011 §4).
 */
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  ok,
} from '@conductable/api-v1/common'
import { asDecisionId, type DecisionV1 } from '@conductable/api-v1/coordination'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
} from '@conductable/api-v1/session'
import { computeActionDigest } from '../domain/types.js'
import {
  createClaudeDecisionBridge,
  type ClaudeDecisionCoordinationPort,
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

describe('createClaudeDecisionBridge restart & fail-safe semantics (ADR-0011 §4)', () => {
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
      actionDigest: await computeActionDigest('Write', { file_path: 'skip.txt' }),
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

  it('skips failed predecessors when overlapping gen2 and gen3 intakes fail, and retains gen3 when only gen2 fails', async () => {
    for (const failureMode of ['failed-result', 'rejected-throw'] as const) {
      const { transport, turns } = makeFakeClaudeTransport()
      const provider = new ClaudeRuntimeProvider(transport, {
        providerInstanceId: asProviderInstanceId('claude:test'),
      })
      let resolveCalls = 0
      const providerPort = makeTestProviderPort(provider, { onResolveCall: () => { resolveCalls += 1 } })
      const baseCoord = makeFakeCoordination()
      const gates = new Map<number, { resolve: () => void; promise: Promise<void> }>()
      for (const gen of [2, 3]) {
        let release!: () => void
        const promise = new Promise<void>((r) => {
          release = r
        })
        gates.set(gen, { resolve: release, promise })
      }
      const coordPort: ClaudeDecisionCoordinationPort = {
        query: (name, input) => baseCoord.port.query(name, input),
        subscribeDecisions: (filter, listener) => baseCoord.port.subscribeDecisions(filter, listener),
        async command(name, input) {
          if (name === 'requestDecision') {
            const gen = (input as { sessionGeneration: number }).sessionGeneration
            const gate = gates.get(gen)
            if (gate) {
              await gate.promise
              if (failureMode === 'rejected-throw') throw new Error(`gen${gen} rejected`)
              return fail(conductableError('UNAVAILABLE', `gen${gen} failed`)) as never
            }
          }
          return baseCoord.port.command(name, input)
        },
      }
      const bridge = createClaudeDecisionBridge({
        providerInstanceId: provider.describe().id,
        coordination: coordPort,
        session: providerPort,
        resolveApproverApplyPort: () => ok(providerPort),
        scopeId: SCOPE_ID,
        defaultExpiresAt: () => FUTURE_EXPIRY,
        now: () => BASE_TIME,
      })

      const created = await provider.create({
        requestId: asRequestId(`create-overlap-${failureMode}`),
        workspace: { rootPath: `/tmp/claude-bridge-overlap-${failureMode}` },
        initialPrompt: 'Write file',
      })
      const turn = turns[0]!
      const outcomePromise = turn.askPermission({
        toolName: 'Write',
        toolUseId: `toolu_overlap_${failureMode}`,
        input: { file_path: 'overlap.txt', content: 'gen1' },
      })
      await flushMicrotasks()
      const opened = [...baseCoord.decisions.values()][0]!

      const gen2Promise = bridge.requestDecisionForPending({
        nativeRequestId: opened.nativeRequestId,
        sessionRef: created.data!.sessionRef,
        kind: 'approval',
        status: 'pending',
        summary: 'gen2',
        actionDigest: await computeActionDigest('Write', { file_path: 'overlap.txt', content: 'gen2' }),
        createdAt: BASE_TIME,
        generation: 2,
      })
      const gen3Promise = bridge.requestDecisionForPending({
        nativeRequestId: opened.nativeRequestId,
        sessionRef: created.data!.sessionRef,
        kind: 'approval',
        status: 'pending',
        summary: 'gen3',
        actionDigest: await computeActionDigest('Write', { file_path: 'overlap.txt', content: 'gen3' }),
        createdAt: BASE_TIME,
        generation: 3,
      })
      await flushMicrotasks()

      gates.get(2)!.resolve()
      if (failureMode === 'rejected-throw') await expect(gen2Promise).rejects.toThrow('gen2 rejected')
      else expect((await gen2Promise).ok).toBe(false)

      gates.get(3)!.resolve()
      if (failureMode === 'rejected-throw') await expect(gen3Promise).rejects.toThrow('gen3 rejected')
      else expect((await gen3Promise).ok).toBe(false)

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
    }

    // Retain gen3 binding when only gen2 fails.
    const providerId = asProviderInstanceId('claude:retain-gen3')
    const sessionRef = makeSessionRef(providerId, asNativeSessionId('sess-retain-gen3'))
    const baseCoord = makeFakeCoordination()
    let releaseGen2!: () => void
    const gen2Gate = new Promise<void>((r) => {
      releaseGen2 = r
    })
    const coordPort: ClaudeDecisionCoordinationPort = {
      query: (name, input) => baseCoord.port.query(name, input),
      subscribeDecisions: (filter, listener) => baseCoord.port.subscribeDecisions(filter, listener),
      async command(name, input) {
        if (name === 'requestDecision' && (input as { sessionGeneration: number }).sessionGeneration === 2) {
          await gen2Gate
          return fail(conductableError('UNAVAILABLE', 'gen2 failed')) as never
        }
        return baseCoord.port.command(name, input)
      },
    }
    const fakeSession: ClaudeDecisionSessionPort = {
      subscribe: () => () => {},
      async resolveRequest() {
        return ok({ state: 'completed' })
      },
    }
    const bridge = createClaudeDecisionBridge({
      providerInstanceId: providerId,
      coordination: coordPort,
      session: fakeSession,
      resolveApproverApplyPort: () => ok(fakeSession),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })
    const gen1 = await bridge.requestDecisionForPending({
      nativeRequestId: 'toolu_retain',
      sessionRef,
      kind: 'approval',
      status: 'pending',
      summary: 'gen1',
      actionDigest: await computeActionDigest('Write', { file_path: 'r.txt', content: 'g1' }),
      createdAt: BASE_TIME,
      generation: 1,
    })
    const gen2Promise = bridge.requestDecisionForPending({
      nativeRequestId: 'toolu_retain',
      sessionRef,
      kind: 'approval',
      status: 'pending',
      summary: 'gen2',
      actionDigest: await computeActionDigest('Write', { file_path: 'r.txt', content: 'g2' }),
      createdAt: BASE_TIME,
      generation: 2,
    })
    const gen3 = await bridge.requestDecisionForPending({
      nativeRequestId: 'toolu_retain',
      sessionRef,
      kind: 'approval',
      status: 'pending',
      summary: 'gen3',
      actionDigest: await computeActionDigest('Write', { file_path: 'r.txt', content: 'g3' }),
      createdAt: BASE_TIME,
      generation: 3,
    })
    expect(gen1.ok && gen3.ok).toBe(true)
    releaseGen2()
    expect((await gen2Promise).ok).toBe(false)

    if (gen1.ok && gen3.ok) {
      const staleGen1 = await bridge.applyDecision({
        ...gen1.value,
        status: 'approved',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(2),
      })
      expect(staleGen1.ok).toBe(false)
      if (!staleGen1.ok) expect(staleGen1.error.code).toBe('CONFLICT')

      const validGen3 = await bridge.applyDecision({
        ...gen3.value,
        status: 'approved',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(2),
      })
      expect(validGen3.ok).toBe(true)
    }
    bridge.dispose()
  })
})
