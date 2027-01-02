/**
 * Core deterministic unit & fake-transport tests for the Claude-side ADR-0011 Decision bridge
 * (`claude-decision-bridge.ts`): `canUseTool` request -> Decision -> decide -> apply round trips,
 * digest/generation/revision fencing, intake-only mode, and `SessionClientV1` adaptation.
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
  type PendingRequest,
  type RequestDecisionV1,
  type RuntimeEventV1,
  type SessionClientV1,
  type SessionCommandReceiptV1,
} from '@conductable/api-v1/session'
import { computeActionDigest } from '../domain/types.js'
import {
  adaptSessionClientToClaudeDecisionPort,
  createClaudeDecisionBridge,
  deriveClaudeDecisionExpiresAt,
  deterministicClaudeApplyRequestId,
  deterministicClaudeRequestDecisionId,
  type ClaudeApproverApplyPort,
} from './claude-decision-bridge.js'
import {
  APPROVER_ID,
  BASE_TIME,
  FUTURE_EXPIRY,
  SCOPE_ID,
  flushMicrotasks,
  makeFakeClaudeTransport,
  makeFakeCoordination,
  makeTestProviderPort,
} from './claude-decision-bridge.test-helpers.js'
import { ClaudeRuntimeProvider } from './claude-provider.js'

describe('createClaudeDecisionBridge core flows (ADR-0011 DEC-03 / E04)', () => {
  it('completes full canUseTool -> requestDecision -> approved -> applyDecision -> allow round trip', async () => {
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    const providerPort = makeTestProviderPort(provider)
    const coord = makeFakeCoordination()

    const bridge = createClaudeDecisionBridge({
      providerInstanceId: provider.describe().id,
      coordination: coord.port,
      session: providerPort,
      resolveApproverApplyPort: () => ok(providerPort),
      scopeId: SCOPE_ID,
      defaultExpiresAt: (pending) => deriveClaudeDecisionExpiresAt(pending, 300_000),
      now: () => BASE_TIME,
    })

    const created = await provider.create({
      requestId: asRequestId('create-1'),
      workspace: { rootPath: '/tmp/claude-bridge-1' },
      initialPrompt: 'Write output file',
    })
    expect(created.status).toBe('accepted')
    const turn = turns[0]!

    const toolInput = { file_path: 'out.txt', content: 'hello' }
    const expectedDigest = await computeActionDigest('Write', toolInput)
    const outcomePromise = turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_write_1',
      input: toolInput,
    })

    await flushMicrotasks()
    expect(coord.requestInputs).toHaveLength(1)
    const opened = [...coord.decisions.values()][0]!
    expect(opened.target).toEqual(created.data!.sessionRef)
    expect(opened.nativeRequestId).toBe('toolu_write_1')
    expect(opened.actionDigest).toBe(expectedDigest)
    expect(opened.sessionGeneration).toBe(1)
    expect(opened.domain).toBe('Write')

    coord.decide(opened.id, 'approved', { action: 'approve', reason: 'operator approved' })
    const outcome = await outcomePromise
    expect(outcome).toEqual({ kind: 'allow' })

    turn.push({ kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' })
    turn.finish()
    bridge.dispose()
    provider.dispose()
  })

  it('maps denied Decision to deny outcome with reason on the live canUseTool callback', async () => {
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    const providerPort = makeTestProviderPort(provider)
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
      requestId: asRequestId('create-deny'),
      workspace: { rootPath: '/tmp/claude-bridge-deny' },
      initialPrompt: 'Run shell',
    })
    const turn = turns[0]!

    const outcomePromise = turn.askPermission({
      toolName: 'Bash',
      toolUseId: 'toolu_bash_1',
      input: { command: 'rm -f demo.txt' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    coord.decide(opened.id, 'denied', { action: 'deny', reason: 'policy blocked shell command' })
    const outcome = await outcomePromise
    expect(outcome).toEqual({ kind: 'deny', message: 'policy blocked shell command' })

    turn.finish()
    bridge.dispose()
    provider.dispose()
  })

  it('rejects stale actionDigest and stale sessionGeneration with CONFLICT without caching the failure', async () => {
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    const providerPort = makeTestProviderPort(provider)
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
      requestId: asRequestId('create-stale'),
      workspace: { rootPath: '/tmp/claude-bridge-stale' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!

    const outcomePromise = turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_stale_1',
      input: { file_path: 'a.txt', content: 'v1' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    const staleDigestResult = await bridge.applyDecision({
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
      actionDigest: await computeActionDigest('Write', { file_path: 'a.txt', content: 'TAMPERED' }),
    })
    expect(staleDigestResult.ok).toBe(false)
    if (!staleDigestResult.ok) expect(staleDigestResult.error.code).toBe('CONFLICT')

    const staleGenResult = await bridge.applyDecision({
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
      sessionGeneration: 99,
    })
    expect(staleGenResult.ok).toBe(false)
    if (!staleGenResult.ok) expect(staleGenResult.error.code).toBe('CONFLICT')

    // Valid decision on the same revision still succeeds because CONFLICT was not cached.
    const validResult = await bridge.applyDecision({
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
    })
    expect(validResult.ok).toBe(true)
    expect(await outcomePromise).toEqual({ kind: 'allow' })

    turn.finish()
    bridge.dispose()
    provider.dispose()
  })

  it('fences revision regressions, mutated replays, and caches identical replays idempotently', async () => {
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
      requestId: asRequestId('create-rev'),
      workspace: { rootPath: '/tmp/claude-bridge-rev' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!

    const outcomePromise = turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_rev_1',
      input: { file_path: 'rev.txt', content: 'ok' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    const rev3: DecisionV1 = {
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(3),
    }
    const first = await bridge.applyDecision(rev3)
    expect(first.ok).toBe(true)
    expect(resolveCalls).toBe(1)
    expect(await outcomePromise).toEqual({ kind: 'allow' })

    const replay = await bridge.applyDecision(rev3)
    expect(replay.ok).toBe(true)
    if (replay.ok) expect(replay.value.kind).toBe('replayed')
    expect(resolveCalls).toBe(1)

    const mutated = await bridge.applyDecision({
      ...rev3,
      status: 'denied',
      decision: { action: 'deny', reason: 'changed' },
    })
    expect(mutated.ok).toBe(false)
    if (!mutated.ok) expect(mutated.error.code).toBe('CONFLICT')

    const older = await bridge.applyDecision({ ...rev3, revision: asRevision(2) })
    expect(older.ok).toBe(false)
    if (!older.ok) expect(older.error.code).toBe('CONFLICT')

    turn.finish()
    bridge.dispose()
    provider.dispose()
  })

  it('supports intake-only mode without resolveApproverApplyPort and ignores foreign providers', async () => {
    const providerId = asProviderInstanceId('claude:mine')
    const foreignId = asProviderInstanceId('codex:other')
    const foreignRef = makeSessionRef(foreignId, asNativeSessionId('thread-1'))
    const coord = makeFakeCoordination()

    const bridge = createClaudeDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: { subscribe: () => () => {} },
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    const foreignPending: PendingRequest = {
      nativeRequestId: 'req-foreign',
      sessionRef: foreignRef,
      kind: 'approval',
      status: 'pending',
      summary: 'Foreign approval',
      actionDigest: await computeActionDigest('Write', { file_path: 'f.txt' }),
      createdAt: BASE_TIME,
      generation: 1,
    }
    const foreignIntake = await bridge.requestDecisionForPending(foreignPending)
    expect(foreignIntake.ok).toBe(false)
    if (!foreignIntake.ok) expect(foreignIntake.error.code).toBe('INVALID')

    const ownRef = makeSessionRef(providerId, asNativeSessionId('sess-own'))
    const ownPending: PendingRequest = {
      nativeRequestId: 'toolu_own_1',
      sessionRef: ownRef,
      kind: 'approval',
      status: 'pending',
      summary: 'Own approval',
      actionDigest: await computeActionDigest('Write', { file_path: 'own.txt' }),
      createdAt: BASE_TIME,
      generation: 1,
    }
    const opened = await bridge.requestDecisionForPending(ownPending)
    expect(opened.ok).toBe(true)
    if (opened.ok) {
      const applyRes = await bridge.applyDecision({
        ...opened.value,
        status: 'approved',
        decision: { action: 'approve' },
        decidedBy: APPROVER_ID,
        decidedAt: BASE_TIME,
        applyState: 'pending',
        revision: asRevision(2),
      })
      expect(applyRes.ok).toBe(true)
      if (applyRes.ok) expect(applyRes.value.kind).toBe('skipped')
    }

    bridge.dispose()
  })

  it('produces deterministic intake and apply requestIds and adapts SessionClientV1 cleanly', async () => {
    const providerId = asProviderInstanceId('claude:adapt')
    const sessionRef = makeSessionRef(providerId, asNativeSessionId('sess-adapt'))
    const pending1: PendingRequest = {
      nativeRequestId: 'toolu_1',
      sessionRef,
      kind: 'approval',
      status: 'pending',
      summary: 'Approve Write',
      actionDigest: await computeActionDigest('Write', { file_path: 'adapt.txt' }),
      createdAt: BASE_TIME,
      generation: 1,
    }
    const id1 = deterministicClaudeRequestDecisionId(pending1)
    const id2 = deterministicClaudeRequestDecisionId(pending1)
    const idGen2 = deterministicClaudeRequestDecisionId({ ...pending1, generation: 2 })
    expect(id1).toBe(id2)
    expect(id1).not.toBe(idGen2)

    expect(deterministicClaudeApplyRequestId(asDecisionId('dec_42'), asRevision(3))).toBe(
      asRequestId('apply_v1_dec_42_r3'),
    )

    const resolvedCalls: Array<{ nativeRequestId: string; decision: RequestDecisionV1 }> = []
    const fakeClient = {
      subscribe(_filter: unknown, _listener: (ev: RuntimeEventV1) => void) {
        return () => {}
      },
      async command(name: string, input: Record<string, unknown>): Promise<ResultV1<SessionCommandReceiptV1>> {
        if (name !== 'resolveRequest') return fail(conductableError('INVALID', 'unexpected'))
        resolvedCalls.push({
          nativeRequestId: input['nativeRequestId'] as string,
          decision: input['decision'] as RequestDecisionV1,
        })
        return ok({
          requestId: input['requestId'] as ReturnType<typeof asRequestId>,
          state: 'completed',
          sessionRef,
          replayed: false,
          operation: 'resolveRequest',
          payloadDigest: (await computeActionDigest('Write', {
            file_path: 'adapt.txt',
          })) as unknown as SessionCommandReceiptV1['payloadDigest'],
          createdAt: BASE_TIME,
          updatedAt: BASE_TIME,
        })
      },
    } as unknown as SessionClientV1

    const adapted: ClaudeApproverApplyPort = adaptSessionClientToClaudeDecisionPort(fakeClient, providerId)
    const res = await adapted.resolveRequest({
      requestId: asRequestId('apply_v1_dec_42_r3'),
      sessionRef,
      nativeRequestId: 'toolu_adapt_1',
      actionDigest: await computeActionDigest('Write', { file_path: 'adapt.txt' }),
      generation: 1,
      decision: { action: 'approve' },
    })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.state).toBe('completed')
    expect(resolvedCalls).toEqual([{ nativeRequestId: 'toolu_adapt_1', decision: { action: 'approve' } }])
  })

  it('fails closed with deny without opening a Decision when tool input contains NaN', async () => {
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    const providerPort = makeTestProviderPort(provider)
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
      requestId: asRequestId('create-nan'),
      workspace: { rootPath: '/tmp/claude-bridge-nan' },
      initialPrompt: 'Bad numeric input',
    })
    const turn = turns[0]!
    const outcome = await turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_nan_1',
      input: { count: Number.NaN },
    })
    await flushMicrotasks()

    expect(outcome.kind).toBe('deny')
    expect(coord.requestInputs).toHaveLength(0)

    // Aborting during the async digest window also denies without emitting request.opened or opening a Decision.
    const ac = new AbortController()
    const abortedPromise = turn.params.onPermissionRequest({
      requestId: 'req_aborted_during_digest',
      toolUseId: 'toolu_aborted_1',
      toolName: 'Write',
      input: { file_path: 'aborted.txt', content: 'x' },
      signal: ac.signal,
    })
    ac.abort()
    const abortedOutcome = await abortedPromise
    await flushMicrotasks()

    expect(abortedOutcome.kind).toBe('deny')
    expect(coord.requestInputs).toHaveLength(0)

    turn.finish()
    bridge.dispose()
    provider.dispose()
  })
})
