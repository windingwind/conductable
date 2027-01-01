/**
 * Deterministic unit & fake-transport tests for the Claude-side ADR-0011 Decision bridge
 * (`claude-decision-bridge.ts`): `canUseTool` request -> Decision -> decide -> apply round trips,
 * idempotency and revision/digest/generation fencing, never auto-approving expired/cancelled/
 * in-doubt decisions, and restart/disconnect fail-safe semantics (volatile approvals never replay).
 */
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  ok,
  toIsoTimestamp,
  type IsoTimestamp,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  asDecisionId,
  type CoordinationCommandsV1,
  type CoordinationQueriesV1,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionEventV1,
  type DecisionId,
  type DecisionV1,
} from '@conductable/api-v1/coordination'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  type PendingRequest,
  type RequestDecisionV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionClientV1,
  type SessionCommandReceiptV1,
} from '@conductable/api-v1/session'
import {
  computeActionDigest,
  type ClaudePermissionOutcome,
  type ClaudePermissionPrompt,
  type ClaudeRuntimeTransport,
  type ClaudeStreamEvent,
  type ClaudeTurnHandle,
  type ClaudeTurnParams,
} from '../domain/types.js'
import {
  adaptSessionClientToClaudeDecisionPort,
  createClaudeDecisionBridge,
  deriveClaudeDecisionExpiresAt,
  deterministicClaudeApplyRequestId,
  deterministicClaudeRequestDecisionId,
  type ClaudeApproverApplyPort,
  type ClaudeDecisionCoordinationPort,
  type ClaudeDecisionSessionPort,
} from './claude-decision-bridge.js'
import { ClaudeRuntimeProvider } from './claude-provider.js'

const SCOPE_ID = 'scope:team-claude' as ScopeId
const REQUESTER_ID = 'participant:claude-worker' as ParticipantId
const APPROVER_ID = 'participant:human-approver' as ParticipantId
const BASE_TIME = toIsoTimestamp(Date.parse('2027-01-01T12:00:00.000Z'))
const FUTURE_EXPIRY = toIsoTimestamp(Date.parse('2027-01-01T12:05:00.000Z'))
const PAST_EXPIRY = toIsoTimestamp(Date.parse('2027-01-01T11:59:00.000Z'))

interface FakeTurnControl {
  readonly params: ClaudeTurnParams
  readonly promptOutcomes: Array<Promise<ClaudePermissionOutcome>>
  push(event: ClaudeStreamEvent): void
  finish(): void
  askPermission(prompt: {
    readonly toolName: string
    readonly toolUseId: string
    readonly input: Readonly<Record<string, unknown>>
  }): Promise<ClaudePermissionOutcome>
}

function makeFakeClaudeTransport(): {
  readonly transport: ClaudeRuntimeTransport
  readonly turns: FakeTurnControl[]
} {
  const turns: FakeTurnControl[] = []
  const transport: ClaudeRuntimeTransport = {
    startTurn(params: ClaudeTurnParams): ClaudeTurnHandle {
      const queue: ClaudeStreamEvent[] = [
        { kind: 'init', nativeSessionId: params.sessionId ?? params.resumeNativeId ?? 'fallback-id' },
      ]
      let wake: (() => void) | null = null
      let done = false
      const notify = () => {
        if (wake) {
          const fn = wake
          wake = null
          fn()
        }
      }
      const control: FakeTurnControl = {
        params,
        promptOutcomes: [],
        push(ev) {
          queue.push(ev)
          notify()
        },
        finish() {
          done = true
          notify()
        },
        askPermission(prompt) {
          const fullPrompt: ClaudePermissionPrompt = {
            requestId: prompt.toolUseId,
            toolName: prompt.toolName,
            toolUseId: prompt.toolUseId,
            input: prompt.input,
            signal: new AbortController().signal,
          }
          const p = params.onPermissionRequest(fullPrompt)
          control.promptOutcomes.push(p)
          return p
        },
      }
      turns.push(control)
      const events: AsyncIterable<ClaudeStreamEvent> = {
        async *[Symbol.asyncIterator]() {
          while (true) {
            while (queue.length > 0) {
              const next = queue.shift()
              if (next) yield next
            }
            if (done) return
            await new Promise<void>((r) => {
              wake = r
            })
          }
        },
      }
      return {
        events,
        interrupt: async () => {
          control.push({ kind: 'result', isError: false, stopReason: 'interrupted', terminalReason: 'aborted_streaming' })
          control.finish()
        },
        close: () => {
          done = true
          notify()
        },
      }
    },
    async listHistory() {
      return []
    },
  }
  return { transport, turns }
}

function makeTestProviderPort(
  provider: RuntimeProviderV1,
  opts: {
    readonly isApproverActive?: () => boolean
    readonly onResolveCall?: () => void
    readonly forceInDoubt?: () => boolean
  } = {},
): ClaudeDecisionSessionPort {
  return {
    subscribe: (listener) => provider.subscribe(listener),
    async resolveRequest(input) {
      opts.onResolveCall?.()
      if (opts.isApproverActive && !opts.isApproverActive()) {
        return fail(conductableError('FORBIDDEN', 'Approver binding revoked'))
      }
      if (opts.forceInDoubt?.()) {
        return ok({
          state: 'in-doubt',
          receipt: {
            requestId: input.requestId,
            status: 'in-doubt',
          },
        })
      }
      let settledResolve!: (ev: Extract<RuntimeEventV1, { kind: 'command.settled' }>) => void
      const settledPromise = new Promise<Extract<RuntimeEventV1, { kind: 'command.settled' }>>((r) => {
        settledResolve = r
      })
      const unsub = provider.subscribe((ev) => {
        if (ev.kind === 'command.settled' && ev.requestId === input.requestId) {
          unsub()
          settledResolve(ev)
        } else if (ev.kind === 'provider.connectivity' && ev.connectivity === 'disconnected') {
          unsub()
          settledResolve({
            kind: 'command.settled',
            providerInstanceId: ev.providerInstanceId,
            sessionRef: input.sessionRef,
            requestId: input.requestId,
            outcome: 'in-doubt',
            generation: ev.generation,
            sequence: ev.sequence,
            occurredAt: ev.occurredAt,
            source: ev.source,
            confidence: ev.confidence,
          })
        }
      })
      const receipt = await provider.execute(input.sessionRef, {
        kind: 'resolveRequest',
        requestId: input.requestId,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        generation: input.generation,
        decision: input.decision,
      })
      if (receipt.status === 'rejected') {
        unsub()
        return fail(receipt.error ?? conductableError('CONFLICT', 'Provider rejected resolveRequest'))
      }
      if (receipt.status === 'in-doubt') {
        unsub()
        return ok({ state: 'in-doubt', receipt })
      }
      const settled = await settledPromise
      if (settled.outcome === 'failed') {
        return fail(settled.error ?? conductableError('CONFLICT', 'Apply settled as failed'))
      }
      return ok({
        state: settled.outcome === 'completed' ? 'completed' : 'in-doubt',
        receipt,
      })
    },
  }
}

function makeFakeCoordination(now: () => IsoTimestamp = () => BASE_TIME) {
  const decisions = new Map<DecisionId, DecisionV1>()
  const byRequestId = new Map<string, DecisionId>()
  const requestInputs: Array<CoordinationCommandsV1['requestDecision']['input']> = []
  const listeners = new Set<{ filter: DecisionEventFilterV1; listener: DecisionEventListenerV1 }>()
  let seq = 0
  let nextId = 1

  const emit = (event: DecisionEventV1) => {
    for (const sub of listeners) {
      if (sub.filter.kinds && !sub.filter.kinds.includes(event.kind)) continue
      sub.listener(event)
    }
  }

  const port: ClaudeDecisionCoordinationPort = {
    async query(name, input) {
      if (name === 'getDecision') {
        const q = input as CoordinationQueriesV1['getDecision']['input']
        const found = decisions.get(q.decisionId)
        if (!found) return fail(conductableError('NOT_FOUND', 'Decision not found')) as never
        return ok(found) as never
      }
      return fail(conductableError('UNSUPPORTED', `Query ${String(name)} not stubbed`)) as never
    },
    async command(name, input) {
      if (name === 'requestDecision') {
        const req = input as CoordinationCommandsV1['requestDecision']['input']
        requestInputs.push(req)
        const existingId = byRequestId.get(req.requestId)
        if (existingId) {
          const existing = decisions.get(existingId)
          if (existing) return ok({ decision: existing, replayed: true }) as never
        }
        const id = asDecisionId(`dec_claude_${nextId++}`)
        const created: DecisionV1 = {
          id,
          requester: REQUESTER_ID,
          scopeId: req.scopeId,
          target: req.target,
          nativeRequestId: req.nativeRequestId,
          actionDigest: req.actionDigest,
          sessionGeneration: req.sessionGeneration,
          route: [{ stageIndex: 0, approverId: APPROVER_ID, kind: 'human', ...(req.domain ? { domain: req.domain } : {}) }],
          currentStage: 0,
          revision: asRevision(1),
          expiresAt: req.expiresAt,
          status: 'pending',
          applyState: 'not-applied',
          ...(req.domain ? { domain: req.domain } : {}),
          createdAt: now(),
          updatedAt: now(),
        }
        decisions.set(id, created)
        byRequestId.set(req.requestId, id)
        emit({
          source: 'coordination:fake',
          sequence: ++seq,
          occurredAt: now(),
          decisionId: id,
          revision: created.revision,
          kind: 'decision.opened',
          decision: created,
        })
        return ok({ decision: created, replayed: false }) as never
      }
      return fail(conductableError('UNSUPPORTED', `Command ${String(name)} not stubbed`)) as never
    },
    subscribeDecisions(filter, listener) {
      const sub = { filter, listener }
      listeners.add(sub)
      return () => {
        listeners.delete(sub)
      }
    },
  }

  const decide = (
    decisionId: DecisionId,
    status: 'approved' | 'denied',
    payload: RequestDecisionV1,
    overrides: Partial<DecisionV1> = {},
  ): DecisionV1 => {
    const cur = decisions.get(decisionId)
    if (!cur) throw new Error(`Unknown decision ${decisionId}`)
    const updated: DecisionV1 = {
      ...cur,
      revision: asRevision((cur.revision as number) + 1),
      status,
      applyState: 'pending',
      decision: payload,
      decidedBy: APPROVER_ID,
      decidedAt: now(),
      updatedAt: now(),
      ...overrides,
    }
    decisions.set(decisionId, updated)
    emit({
      source: 'coordination:fake',
      sequence: ++seq,
      occurredAt: now(),
      decisionId,
      revision: updated.revision,
      kind: 'decision.decided',
      status,
      decidedBy: APPROVER_ID,
    })
    return updated
  }

  return { port, decisions, requestInputs, decide, emit }
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

describe('createClaudeDecisionBridge (ADR-0011 DEC-03 / E04)', () => {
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
    turn.push({ kind: 'init', nativeSessionId: created.data!.sessionRef.nativeId })

    const toolInput = { file_path: 'out.txt', content: 'hello' }
    const expectedDigest = computeActionDigest('Write', toolInput)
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

    const created = await provider.create({
      requestId: asRequestId('create-deny'),
      workspace: { rootPath: '/tmp/claude-bridge-deny' },
      initialPrompt: 'Run shell',
    })
    const turn = turns[0]!
    turn.push({ kind: 'init', nativeSessionId: created.data!.sessionRef.nativeId })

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

    const created = await provider.create({
      requestId: asRequestId('create-stale'),
      workspace: { rootPath: '/tmp/claude-bridge-stale' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!
    turn.push({ kind: 'init', nativeSessionId: created.data!.sessionRef.nativeId })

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
      actionDigest: computeActionDigest('Write', { file_path: 'a.txt', content: 'TAMPERED' }),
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

    const created = await provider.create({
      requestId: asRequestId('create-rev'),
      workspace: { rootPath: '/tmp/claude-bridge-rev' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!
    turn.push({ kind: 'init', nativeSessionId: created.data!.sessionRef.nativeId })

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

    // Identical replay returns cached outcome without calling resolveRequest again.
    const replay = await bridge.applyDecision(rev3)
    expect(replay.ok).toBe(true)
    if (replay.ok) expect(replay.value.kind).toBe('replayed')
    expect(resolveCalls).toBe(1)

    // Mutated payload on same revision -> CONFLICT.
    const mutated = await bridge.applyDecision({
      ...rev3,
      status: 'denied',
      decision: { action: 'deny', reason: 'changed' },
    })
    expect(mutated.ok).toBe(false)
    if (!mutated.ok) expect(mutated.error.code).toBe('CONFLICT')

    // Older revision -> CONFLICT.
    const older = await bridge.applyDecision({ ...rev3, revision: asRevision(2) })
    expect(older.ok).toBe(false)
    if (!older.ok) expect(older.error.code).toBe('CONFLICT')

    turn.finish()
    bridge.dispose()
    provider.dispose()
  })

  it('never replays volatile approvals after disconnect, resyncRequired, or provider restart', async () => {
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
      requestId: asRequestId('create-restart'),
      workspace: { rootPath: '/tmp/claude-bridge-restart' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!
    turn.push({ kind: 'init', nativeSessionId: created.data!.sessionRef.nativeId })

    const outcomePromise = turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_restart_1',
      input: { file_path: 'restart.txt', content: 'data' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    // Provider restarts/disposes before decision is applied -> volatile pending request fails safe.
    provider.dispose()
    const outcome = await outcomePromise
    expect(outcome.kind).toBe('deny')

    // Late decision arrival on the same bridge sees the closed native request and skips without replay.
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

    // After restart, a fresh provider + fresh bridge also never replays the stale approval.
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

  it('fences all open native requests on provider.resyncRequired', async () => {
    let eventListener: ((ev: RuntimeEventV1) => void) | null = null
    let resolveCalls = 0
    const providerId = asProviderInstanceId('claude:test')
    const sessionRef = makeSessionRef(providerId, asNativeSessionId('sess-resync'))
    const fakeSession: ClaudeDecisionSessionPort = {
      subscribe(listener) {
        eventListener = listener
        return () => {
          eventListener = null
        }
      },
      async resolveRequest() {
        resolveCalls += 1
        return fail(conductableError('UNAVAILABLE', 'must not be called after fence'))
      },
    }
    const coord = makeFakeCoordination()
    const bridge = createClaudeDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: fakeSession,
      resolveApproverApplyPort: () => ok(fakeSession),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    const pending: PendingRequest = {
      nativeRequestId: 'toolu_resync_1',
      sessionRef,
      kind: 'approval',
      status: 'pending',
      summary: 'Claude requests permission to use Write',
      actionDigest: computeActionDigest('Write', { file_path: 'x.txt' }),
      createdAt: BASE_TIME,
      generation: 1,
    }
    eventListener!({
      kind: 'request.opened',
      providerInstanceId: providerId,
      sessionRef,
      request: pending,
      generation: 1,
      sequence: 1,
      occurredAt: BASE_TIME,
      source: 'hook',
      confidence: 'authoritative',
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    eventListener!({
      kind: 'provider.resyncRequired',
      providerInstanceId: providerId,
      reason: 'process crashed',
      generation: 1,
      sequence: 2,
      occurredAt: BASE_TIME,
      source: 'hook',
      confidence: 'authoritative',
    })

    const res = await bridge.applyDecision({
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
    })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.kind).toBe('skipped')
    expect(resolveCalls).toBe(0)
    bridge.dispose()
  })

  it('skips non-applicable statuses and expired decisions without calling resolveRequest', async () => {
    const providerId = asProviderInstanceId('claude:test')
    const sessionRef = makeSessionRef(providerId, asNativeSessionId('sess-skip'))
    let resolveCalls = 0
    const fakeSession: ClaudeDecisionSessionPort = {
      subscribe: () => () => {},
      async resolveRequest() {
        resolveCalls += 1
        return fail(conductableError('UNAVAILABLE', 'must not be called'))
      },
    }
    const coord = makeFakeCoordination()
    const bridge = createClaudeDecisionBridge({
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
      const r = await bridge.applyDecision({ ...baseDecision, status })
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.value.kind).toBe('skipped')
    }

    const inDoubtState = await bridge.applyDecision({ ...baseDecision, applyState: 'in-doubt' })
    expect(inDoubtState.ok).toBe(true)
    if (inDoubtState.ok) expect(inDoubtState.value.kind).toBe('skipped')

    const expiredRes = await bridge.applyDecision({ ...baseDecision, expiresAt: PAST_EXPIRY })
    expect(expiredRes.ok).toBe(true)
    if (expiredRes.ok) expect(expiredRes.value.kind).toBe('skipped')

    const alreadyApplied = await bridge.applyDecision({ ...baseDecision, applyState: 'applied' })
    expect(alreadyApplied.ok).toBe(true)
    if (alreadyApplied.ok) expect(alreadyApplied.value.kind).toBe('skipped')

    expect(resolveCalls).toBe(0)
    bridge.dispose()
  })

  it('caches IN_DOUBT dispatch outcome without blind resend', async () => {
    const { transport, turns } = makeFakeClaudeTransport()
    const provider = new ClaudeRuntimeProvider(transport, {
      providerInstanceId: asProviderInstanceId('claude:test'),
    })
    let resolveCalls = 0
    const providerPort = makeTestProviderPort(provider, {
      onResolveCall: () => { resolveCalls += 1 },
      forceInDoubt: () => true,
    })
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
      requestId: asRequestId('create-indoubt'),
      workspace: { rootPath: '/tmp/claude-bridge-indoubt' },
      initialPrompt: 'Write file',
    })
    const turn = turns[0]!
    turn.push({ kind: 'init', nativeSessionId: created.data!.sessionRef.nativeId })
    void turn.askPermission({
      toolName: 'Write',
      toolUseId: 'toolu_indoubt_1',
      input: { file_path: 'indoubt.txt', content: 'x' },
    })
    await flushMicrotasks()
    const opened = [...coord.decisions.values()][0]!

    const decision: DecisionV1 = {
      ...opened,
      status: 'approved',
      decision: { action: 'approve' },
      decidedBy: APPROVER_ID,
      decidedAt: BASE_TIME,
      applyState: 'pending',
      revision: asRevision(2),
    }
    const first = await bridge.applyDecision(decision)
    expect(first.ok).toBe(true)
    if (first.ok) expect(first.value.kind).toBe('in-doubt')
    expect(resolveCalls).toBe(1)

    const second = await bridge.applyDecision(decision)
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.value.kind).toBe('in-doubt')
    expect(resolveCalls).toBe(1)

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
      actionDigest: computeActionDigest('Write', { file_path: 'f.txt' }),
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
      actionDigest: computeActionDigest('Write', { file_path: 'own.txt' }),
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
      actionDigest: computeActionDigest('Write', { file_path: 'adapt.txt' }),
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
          payloadDigest: computeActionDigest('Write', { file_path: 'adapt.txt' }) as SessionCommandReceiptV1['payloadDigest'],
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
      actionDigest: computeActionDigest('Write', { file_path: 'adapt.txt' }),
      generation: 1,
      decision: { action: 'approve' },
    })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.value.state).toBe('completed')
    expect(resolvedCalls).toEqual([{ nativeRequestId: 'toolu_adapt_1', decision: { action: 'approve' } }])
  })
})
