/**
 * Deterministic fake-server unit tests for the Codex-side ADR-0011 Decision bridge
 * (`codex-decision-bridge.ts`): request -> route -> respond -> apply round trips,
 * idempotency and revision fencing, never auto-approving expired/cancelled/in-doubt
 * decisions, and ADR-0011 restart semantics (volatile approvals never survive restart).
 */
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  asRequestId,
  asRevision,
  conductableError,
  ok,
  fail,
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
  type RequestDecisionV1,
  type RuntimeEventV1,
  type RuntimeProviderV1,
  type SessionClientV1,
  type SessionCommandReceiptV1,
} from '@conductable/api-v1/session'
import type { CodexTransport } from '../infra/app-server-client.js'
import {
  adaptSessionClientToDecisionSessionPort,
  createCodexDecisionBridge,
  deriveStableExpiresAt,
  deterministicCodexApplyRequestId,
  type CodexApproverApplyPort,
  type CodexDecisionCoordinationPort,
  type CodexDecisionSessionPort,
} from './codex-decision-bridge.js'
import { CodexRuntimeProvider } from './codex-provider.js'

/** Test-only adapter wrapping a local `CodexRuntimeProvider` with an explicit approver-revocation check. */
function makeTestProviderPort(
  provider: RuntimeProviderV1,
  isApproverActive: () => boolean = () => true,
): CodexDecisionSessionPort {
  return {
    subscribe: (listener) => provider.subscribe(listener),
    async resolveRequest(input) {
      if (!isApproverActive()) return fail(conductableError('FORBIDDEN', 'Approver binding revoked'))
      const receipt = await provider.execute(input.sessionRef, {
        kind: 'resolveRequest',
        requestId: input.requestId,
        nativeRequestId: input.nativeRequestId,
        actionDigest: input.actionDigest,
        generation: input.generation,
        decision: input.decision,
      })
      if (receipt.status === 'rejected') {
        return fail(receipt.error ?? conductableError('CONFLICT', 'Provider rejected resolveRequest'))
      }
      return ok({
        state: receipt.status === 'in-doubt' ? 'in-doubt' : 'completed',
        receipt,
      })
    },
  }
}

const SCOPE_ID = 'scope:team-a' as ScopeId
const REQUESTER_ID = 'participant:codex-worker' as ParticipantId
const APPROVER_ID = 'participant:human-approver' as ParticipantId
const BASE_TIME = toIsoTimestamp(Date.parse('2027-01-01T12:00:00.000Z'))
const FUTURE_EXPIRY = toIsoTimestamp(Date.parse('2027-01-01T12:05:00.000Z'))
const PAST_EXPIRY = toIsoTimestamp(Date.parse('2027-01-01T11:59:00.000Z'))

function createFakeCodexServer() {
  let activeS2c: PassThrough | null = null
  const serverResponses: Array<Record<string, unknown>> = []
  let nextThread = 1
  let nextTurn = 1
  let nextServerReqId = 100

  const createTransport = (): CodexTransport => {
    const c2s = new PassThrough()
    const s2c = new PassThrough()
    activeS2c = s2c
    let buf = ''

    const send = (msg: Record<string, unknown>) => s2c.write(`${JSON.stringify(msg)}\n`)
    c2s.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let idx: number
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line) as Record<string, unknown>

        if ('id' in msg && !('method' in msg) && ('result' in msg || 'error' in msg)) {
          serverResponses.push(msg)
          const reqId = msg['id']
          const result = (msg['result'] ?? {}) as Record<string, unknown>
          const accepted = result['action'] === 'accept'
          send({ method: 'serverRequest/resolved', params: { threadId: 't-1', requestId: reqId } })
          send({
            method: 'turn/completed',
            params: {
              threadId: 't-1',
              turn: {
                id: `turn-${nextTurn - 1}`,
                status: 'completed',
                items: [{ type: 'agentMessage', id: 'm-1', text: accepted ? 'APPROVED' : 'DECLINED' }],
              },
            },
          })
          continue
        }

        if (!('id' in msg) || !('method' in msg)) continue
        const id = msg['id']
        const method = String(msg['method'])
        if (method === 'initialize') {
          send({ id, result: { userAgent: 'fake/0.180.0', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'macos' } })
        } else if (method === 'thread/start') {
          const threadId = `t-${nextThread++}`
          send({ id, result: { thread: { id: threadId, cwd: '/tmp', status: { type: 'idle' }, name: null, turns: [] } } })
        } else if (method === 'thread/list') {
          send({ id, result: { data: [], nextCursor: null, backwardsCursor: null } })
        } else if (method === 'turn/start') {
          const params = (msg['params'] ?? {}) as Record<string, unknown>
          const threadId = String(params['threadId'])
          const turnId = `turn-${nextTurn++}`
          send({ id, result: { turn: { id: turnId, items: [], status: 'inProgress', error: null } } })
          const srvId = nextServerReqId++
          const text = Array.isArray(params['input'])
            ? (params['input'] as Array<{ text?: string }>).map((p) => p.text ?? '').join('\n')
            : ''
          if (text.includes('ASK_QUESTION')) {
            send({
              method: 'item/tool/requestUserInput',
              id: srvId,
              params: {
                threadId,
                turnId,
                itemId: `item-${turnId}`,
                questions: [{ id: 'q-1', header: 'Confirm', question: 'Proceed?', options: null }],
              },
            })
          } else {
            send({
              method: 'mcpServer/elicitation/request',
              id: srvId,
              params: {
                threadId,
                turnId,
                serverName: 'conductable',
                environmentId: null,
                mode: 'form',
                _meta: {
                  codex_approval_kind: 'mcp_tool_call',
                  persist: ['session'],
                  tool_name: 'conductable_send_message',
                  tool_params: { to: 'participant-b', body: 'DECISION-BODY' },
                },
                message: 'Allow conductable_send_message?',
                requestedSchema: { type: 'object', properties: {} },
              },
            })
          }
        } else {
          send({ id, result: {} })
        }
      }
    })

    return {
      stdin: c2s,
      stdout: s2c,
      close() {
        c2s.end()
        s2c.end()
      },
    }
  }

  return {
    createTransport,
    serverResponses,
    crash() {
      activeS2c?.end()
    },
  }
}

function createFakeCoordination(now: () => IsoTimestamp = () => BASE_TIME) {
  const decisions = new Map<DecisionId, DecisionV1>()
  const byRequestId = new Map<string, DecisionId>()
  const listeners = new Set<{ filter: DecisionEventFilterV1; listener: DecisionEventListenerV1 }>()
  let seq = 0
  let nextId = 1

  const emit = (event: DecisionEventV1) => {
    for (const sub of listeners) {
      if (sub.filter.kinds && !sub.filter.kinds.includes(event.kind)) continue
      sub.listener(event)
    }
  }

  const port: CodexDecisionCoordinationPort = {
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
        const existingId = byRequestId.get(req.requestId)
        if (existingId) {
          const existing = decisions.get(existingId)
          if (existing) return ok({ decision: existing, replayed: true }) as never
        }
        const id = asDecisionId(`dec-${nextId++}`)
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

  function decide(decisionId: DecisionId, status: 'approved' | 'denied', payload: RequestDecisionV1): DecisionV1 {
    const cur = decisions.get(decisionId)
    if (!cur) throw new Error(`Missing decision ${decisionId}`)
    const updated: DecisionV1 = {
      ...cur,
      revision: asRevision(cur.revision + 1),
      status,
      applyState: 'pending',
      decision: payload,
      decidedBy: APPROVER_ID,
      decidedAt: now(),
      updatedAt: now(),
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

  return { port, decisions, decide }
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = fn()
    if (v !== undefined) return v
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('Timed out waiting for condition')
}

describe('Codex ADR-0011 Decision bridge (fake Codex App Server)', () => {
  it('maps Codex approval -> requestDecision -> respondDecision(approved/denied) -> applies back to turn idempotently and fenced by revision', async () => {
    const providerId = asProviderInstanceId('codex:dec-roundtrip')
    const fakeServer = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: providerId,
      createTransport: fakeServer.createTransport,
    })
    const port = makeTestProviderPort(provider)
    const coord = createFakeCoordination()
    const bridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: port,
      resolveApproverApplyPort: () => ok(port),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))
    await provider.connect()

    const ref = (await provider.create({ requestId: asRequestId('dec-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    // 1. Approved round trip (canonical apply_v1_<decisionId>_r<revision> key)
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('dec-s-1'), content: 'run tool' })
    const openedDec = await waitFor(() => Array.from(coord.decisions.values())[0])
    expect(openedDec.status).toBe('pending')
    expect(openedDec.domain).toBe('conductable_send_message')
    expect(openedDec.sessionGeneration).toBe(1)
    expect(deterministicCodexApplyRequestId(openedDec.id, 2)).toBe(`apply_v1_${openedDec.id}_r2`)

    const decided = coord.decide(openedDec.id, 'approved', { action: 'approve', decisionId: openedDec.id })
    await waitFor(() => events.find((e) => e.kind === 'turn.completed'))
    expect(fakeServer.serverResponses).toHaveLength(1)
    expect(fakeServer.serverResponses[0]?.['result']).toEqual({ action: 'accept', content: {}, _meta: null })

    // 2. Same (decisionId, revision) replay is idempotent (no second wire response)
    const replay = await bridge.applyDecision(decided)
    expect(replay.ok).toBe(true)
    if (replay.ok) expect(replay.value.kind).toBe('replayed')
    expect(fakeServer.serverResponses).toHaveLength(1)

    // 3. Older revision is fenced with CONFLICT
    const staleRev = await bridge.applyDecision({ ...decided, revision: asRevision(1) })
    expect(staleRev.ok).toBe(false)
    if (!staleRev.ok) expect(staleRev.error.code).toBe('CONFLICT')
    expect(fakeServer.serverResponses).toHaveLength(1)

    // 4. Denied round trip on second turn
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('dec-s-2'), content: 'run tool 2' })
    const openedDec2 = await waitFor(() => Array.from(coord.decisions.values())[1])
    coord.decide(openedDec2.id, 'denied', { action: 'deny', decisionId: openedDec2.id, reason: 'policy' })
    await waitFor(() => (fakeServer.serverResponses.length >= 2 ? true : undefined))
    expect(fakeServer.serverResponses[1]?.['result']).toEqual({ action: 'decline', content: null, _meta: null })

    bridge.dispose()
    await provider.dispose()
  })

  it('never auto-approves expired (incl. timezone offsets), cancelled, pending, in-doubt, revoked/not-applied, or foreign-provider decisions', async () => {
    const providerId = asProviderInstanceId('codex:dec-never-auto')
    const fakeServer = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: providerId,
      createTransport: fakeServer.createTransport,
    })
    let approverActive = true
    const port = makeTestProviderPort(provider, () => approverActive)
    const coord = createFakeCoordination()
    const bridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: port,
      resolveApproverApplyPort: (): ResultV1<CodexApproverApplyPort> =>
        approverActive ? ok(port) : fail(conductableError('FORBIDDEN', 'Approver binding revoked')),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('na-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('na-s-1'), content: 'run tool' })
    const base = await waitFor(() => Array.from(coord.decisions.values())[0])

    const foreignRef = makeSessionRef(asProviderInstanceId('claude:other'), asNativeSessionId('foreign-1'))
    const cases: readonly DecisionV1[] = [
      { ...base, status: 'pending', applyState: 'not-applied' },
      { ...base, status: 'expired', applyState: 'not-applied', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'cancelled', applyState: 'not-applied', decision: { action: 'approve', decisionId: base.id } },
      // Revoked-approver decision fenced by coordination (#129): status='approved' with applyState='not-applied'.
      { ...base, status: 'approved', applyState: 'not-applied', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'in-doubt', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'applied', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'pending', expiresAt: PAST_EXPIRY, decision: { action: 'approve', decisionId: base.id } },
      // Non-Z offset timestamps: 13:00+02:00 (11:00Z < 12:00Z), 14:00+02:00 (12:00Z === 12:00Z), invalid & impossible dates.
      { ...base, status: 'approved', applyState: 'pending', expiresAt: '2027-01-01T13:00:00+02:00' as IsoTimestamp, decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'pending', expiresAt: '2027-01-01T14:00:00+02:00' as IsoTimestamp, decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'pending', expiresAt: '2027-02-30T00:00:00Z' as IsoTimestamp, decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'pending', expiresAt: 'not-a-timestamp' as IsoTimestamp, decision: { action: 'approve', decisionId: base.id } },
      // Foreign providerInstanceId must be skipped.
      { ...base, target: foreignRef, status: 'approved', applyState: 'pending', decision: { action: 'approve', decisionId: base.id } },
    ]

    for (const candidate of cases) {
      const res: ResultV1<{ readonly kind: string }> = await bridge.applyDecision(candidate)
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.value.kind).toBe('skipped')
    }

    // Status/action mismatch (denied carrying approve) and nested decisionId mismatch fail with CONFLICT.
    const deniedWithApprove = await bridge.applyDecision({
      ...base,
      revision: asRevision(2),
      status: 'denied',
      applyState: 'pending',
      decision: { action: 'approve', decisionId: base.id },
    })
    expect(deniedWithApprove.ok).toBe(false)
    if (!deniedWithApprove.ok) expect(deniedWithApprove.error.code).toBe('CONFLICT')

    const wrongNestedId = await bridge.applyDecision({
      ...base,
      revision: asRevision(2),
      status: 'approved',
      applyState: 'pending',
      decision: { action: 'approve', decisionId: asDecisionId('dec-other') },
    })
    expect(wrongNestedId.ok).toBe(false)
    if (!wrongNestedId.ok) expect(wrongNestedId.error.code).toBe('CONFLICT')

    // Revoked approver principal at apply time fails with FORBIDDEN and sends zero wire responses.
    approverActive = false
    const revokedRes = await bridge.applyDecision({
      ...base,
      revision: asRevision(2),
      status: 'approved',
      applyState: 'pending',
      decision: { action: 'approve', decisionId: base.id },
    })
    expect(revokedRes.ok).toBe(false)
    if (!revokedRes.ok) expect(revokedRes.error.code).toBe('FORBIDDEN')
    expect(fakeServer.serverResponses).toHaveLength(0)

    bridge.dispose()
    await provider.dispose()
  })

  it('fences volatile native approvals across Codex App Server restart (never pretends approval survives restart)', async () => {
    const providerId = asProviderInstanceId('codex:dec-restart')
    const fakeServer = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: providerId,
      createTransport: fakeServer.createTransport,
    })
    const port = makeTestProviderPort(provider)
    const coord = createFakeCoordination()
    const bridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: port,
      resolveApproverApplyPort: () => ok(port),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    const closedEvents: RuntimeEventV1[] = []
    provider.subscribe((e) => {
      if (e.kind === 'request.closed') closedEvents.push(e)
    })

    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('rst-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('rst-s-1'), content: 'run tool' })
    const openedDec = await waitFor(() => Array.from(coord.decisions.values())[0])

    // Simulate Codex App Server crash & restart while approval is pending.
    fakeServer.crash()
    await waitFor(() => (closedEvents.length >= 1 ? true : undefined))
    expect(closedEvents[0]?.kind === 'request.closed' && closedEvents[0].status).toBe('expired')

    await provider.connect()
    expect(provider.currentGeneration).toBe(2)

    // Late approval for the pre-restart Decision must NOT apply to the restarted App Server.
    const lateApproved: DecisionV1 = {
      ...openedDec,
      revision: asRevision(2),
      status: 'approved',
      applyState: 'pending',
      decision: { action: 'approve', decisionId: openedDec.id },
    }
    const bridgeRes = await bridge.applyDecision(lateApproved)
    expect(bridgeRes.ok).toBe(true)
    if (bridgeRes.ok) expect(bridgeRes.value.kind).toBe('skipped')

    // Even direct provider execution at the stale generation rejects with EXPIRED.
    const directRes = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('rst-direct-1'),
      nativeRequestId: openedDec.nativeRequestId,
      actionDigest: openedDec.actionDigest,
      generation: openedDec.sessionGeneration,
      decision: { action: 'approve', decisionId: openedDec.id },
    })
    expect(directRes.status).toBe('rejected')
    expect(directRes.error?.code).toBe('EXPIRED')
    expect(fakeServer.serverResponses).toHaveLength(0)

    bridge.dispose()
    await provider.dispose()
  })

  it('propagates wrong-digest rejection without caching success, fences fingerprint mismatches, supports question answers, isolates multi-provider disconnects, preserves SessionClient states, and reports listener Result errors', async () => {
    const providerId = asProviderInstanceId('codex:dec-hardened')
    const otherProviderId = asProviderInstanceId('codex:other-instance')
    const fakeServer = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: providerId,
      createTransport: fakeServer.createTransport,
    })
    const listeners = new Set<(ev: RuntimeEventV1) => void>()
    const providerSub = provider.subscribe((ev) => {
      for (const l of listeners) l(ev)
    })
    const port: CodexDecisionSessionPort = {
      subscribe(l) {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      resolveRequest: makeTestProviderPort(provider).resolveRequest,
    }
    const coord = createFakeCoordination()
    const bridgeErrors: Array<{ phase: string; err: unknown }> = []
    const bridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: port,
      resolveApproverApplyPort: () => ok(port),
      scopeId: SCOPE_ID,
      defaultExpiresAt: (pending) => deriveStableExpiresAt(pending, 300_000),
      now: () => BASE_TIME,
      onError: (phase, err) => bridgeErrors.push({ phase, err }),
    })

    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('h-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    // 1. Multi-provider disconnect isolation: disconnecting another provider does NOT close our live request.
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('h-s-1'), content: 'run tool' })
    const opened = await waitFor(() => Array.from(coord.decisions.values())[0])
    for (const l of listeners) {
      l({
        kind: 'provider.connectivity',
        providerInstanceId: otherProviderId,
        connectivity: 'disconnected',
        reason: 'other-provider-down',
        generation: 1,
        sequence: 999,
        occurredAt: BASE_TIME,
        source: 'native-event',
        confidence: 'authoritative',
      })
    }

    // 2. Wrong actionDigest rejection propagates CONFLICT and is NOT cached as applied.
    const badDigestRes = await bridge.applyDecision({
      ...opened,
      revision: asRevision(2),
      actionDigest: 'sha256:wrong-digest',
      status: 'approved',
      applyState: 'pending',
      decision: { action: 'approve', decisionId: opened.id },
    })
    expect(badDigestRes.ok).toBe(false)
    if (!badDigestRes.ok) expect(badDigestRes.error.code).toBe('CONFLICT')
    expect(fakeServer.serverResponses).toHaveLength(0)

    // Corrected digest at the same revision now succeeds.
    const goodDecision: DecisionV1 = {
      ...opened,
      revision: asRevision(2),
      status: 'approved',
      applyState: 'pending',
      decision: { action: 'approve', decisionId: opened.id },
    }
    const okRes = await bridge.applyDecision(goodDecision)
    expect(okRes.ok).toBe(true)
    if (okRes.ok) expect(okRes.value.kind).toBe('applied')
    expect(fakeServer.serverResponses).toHaveLength(1)

    // 3. Replay with mutated digest at the same revision fails with CONFLICT (fingerprint mismatch).
    const mutatedReplay = await bridge.applyDecision({ ...goodDecision, actionDigest: 'sha256:mutated' })
    expect(mutatedReplay.ok).toBe(false)
    if (!mutatedReplay.ok) expect(mutatedReplay.error.code).toBe('CONFLICT')

    // 4. Valid question answer flow (item/tool/requestUserInput).
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('h-s-2'), content: 'ASK_QUESTION' })
    const qOpened = await waitFor(() => Array.from(coord.decisions.values())[1])
    coord.decide(qOpened.id, 'approved', { action: 'answer', answer: '42', decisionId: qOpened.id })
    await waitFor(() => (fakeServer.serverResponses.length >= 2 ? true : undefined))
    expect(fakeServer.serverResponses[1]?.['result']).toEqual({ answers: { 'q-1': { answers: ['42'] } } })

    // 5. SessionClientV1 adapter preserves reserved/dispatched (pending), in-doubt, failed, and completed.
    const states: readonly SessionCommandReceiptV1['state'][] = ['reserved', 'dispatched', 'in-doubt', 'failed', 'completed']
    let stateIdx = 0
    const fakeSessionClient = {
      subscribe: () => () => {},
      async command() {
        const state = states[stateIdx++] ?? 'completed'
        return ok({
          requestId: asRequestId('r'),
          state,
          replayed: false,
          ...(state === 'failed' ? { error: conductableError('EXPIRED', 'native gone') } : {}),
        })
      },
    } as unknown as SessionClientV1
    const adapted = adaptSessionClientToDecisionSessionPort(fakeSessionClient, providerId)
    const sampleInput = {
      sessionRef: ref,
      requestId: asRequestId('r-1'),
      nativeRequestId: '100',
      actionDigest: 'sha256:a',
      generation: 1,
      decision: { action: 'approve' as const, decisionId: opened.id },
    }
    const rReserved = await adapted.resolveRequest(sampleInput)
    expect(rReserved.ok && rReserved.value.state).toBe('reserved')
    const rDispatched = await adapted.resolveRequest(sampleInput)
    expect(rDispatched.ok && rDispatched.value.state).toBe('dispatched')
    const rInDoubt = await adapted.resolveRequest(sampleInput)
    expect(rInDoubt.ok && rInDoubt.value.state).toBe('in-doubt')
    const rFailed = await adapted.resolveRequest(sampleInput)
    expect(rFailed.ok).toBe(false)
    if (!rFailed.ok) expect(rFailed.error.code).toBe('EXPIRED')
    const rCompleted = await adapted.resolveRequest(sampleInput)
    expect(rCompleted.ok && rCompleted.value.state).toBe('completed')

    // 6. Intake-only bridge (no resolveApproverApplyPort) delegates apply and surfaces failed ResultV1 via onError.
    const failingCoord: CodexDecisionCoordinationPort = {
      query: async () => fail(conductableError('FORBIDDEN', 'denied')) as never,
      command: async () => fail(conductableError('FORBIDDEN', 'denied')) as never,
      subscribeDecisions: () => () => {},
    }
    const intakeErrors: unknown[] = []
    const intakeOnly = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: failingCoord,
      session: port,
      scopeId: SCOPE_ID,
      defaultExpiresAt: (pending) => deriveStableExpiresAt(pending, 300_000),
      onError: (_phase, err) => intakeErrors.push(err),
    })
    const skippedApply = await intakeOnly.applyDecision(goodDecision)
    expect(skippedApply.ok && skippedApply.value.kind).toBe('skipped')
    for (const l of listeners) {
      l({
        kind: 'request.opened',
        providerInstanceId: providerId,
        sessionRef: ref,
        generation: 1,
        sequence: 1000,
        occurredAt: BASE_TIME,
        source: 'native-event',
        confidence: 'authoritative',
        request: {
          nativeRequestId: '999',
          sessionRef: ref,
          kind: 'approval',
          status: 'pending',
          actionDigest: 'sha256:x',
          summary: 'test',
          generation: 1,
          createdAt: BASE_TIME,
        },
      })
    }
    await waitFor(() => (intakeErrors.length >= 1 ? true : undefined))
    expect(bridgeErrors).toHaveLength(0)

    intakeOnly.dispose()
    bridge.dispose()
    providerSub()
    await provider.dispose()
  })

  it('re-validates expiry/closure/disposal/revision after async approver lookup, fences IN_DOUBT error form, and snapshots payload against mid-await mutation', async () => {
    const providerId = asProviderInstanceId('codex:dec-async-races')
    const sessionRef = makeSessionRef(providerId, asNativeSessionId('t-race-1'))
    const listeners = new Set<(ev: RuntimeEventV1) => void>()
    const dispatchedCalls: Array<{ requestId: string; action: string }> = []
    let nowIso: IsoTimestamp = BASE_TIME

    const makeDecision = (id: string, rev: number): DecisionV1 => ({
      id: asDecisionId(id),
      requester: REQUESTER_ID,
      scopeId: SCOPE_ID,
      target: sessionRef,
      nativeRequestId: '100',
      actionDigest: 'sha256:race',
      sessionGeneration: 1,
      route: [{ stageIndex: 0, approverId: APPROVER_ID, kind: 'human' }],
      currentStage: 0,
      revision: asRevision(rev),
      expiresAt: FUTURE_EXPIRY,
      status: 'approved',
      applyState: 'pending',
      decision: { action: 'approve', decisionId: asDecisionId(id) },
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME,
    })

    const recordingPort: CodexApproverApplyPort = {
      async resolveRequest(input) {
        dispatchedCalls.push({ requestId: input.requestId, action: input.decision.action })
        return ok({ state: 'completed' })
      },
    }

    // 1. Clock advances to deadline while resolveApproverApplyPort is held -> zero sends.
    let releaseExpiry!: () => void
    const expiryGate = new Promise<void>((r) => {
      releaseExpiry = r
    })
    const coord = createFakeCoordination(() => nowIso)
    const expiryBridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: {
        subscribe(l) {
          listeners.add(l)
          return () => listeners.delete(l)
        },
      },
      resolveApproverApplyPort: async () => {
        await expiryGate
        return ok(recordingPort)
      },
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      now: () => nowIso,
    })
    const pExp = expiryBridge.applyDecision(makeDecision('dec-exp', 2))
    nowIso = FUTURE_EXPIRY
    releaseExpiry()
    const resExp = await pExp
    expect(resExp.ok && resExp.value.kind).toBe('skipped')
    expect(dispatchedCalls).toHaveLength(0)

    // Reset clock; 2. request.closed(expired) arrives during await -> zero sends.
    nowIso = BASE_TIME
    let releaseClosed!: () => void
    const closedGate = new Promise<void>((r) => {
      releaseClosed = r
    })
    const closedBridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: {
        subscribe(l) {
          listeners.add(l)
          return () => listeners.delete(l)
        },
      },
      resolveApproverApplyPort: async () => {
        await closedGate
        return ok(recordingPort)
      },
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      now: () => nowIso,
    })
    const pClosed = closedBridge.applyDecision(makeDecision('dec-closed', 2))
    for (const l of listeners) {
      l({
        kind: 'request.closed',
        providerInstanceId: providerId,
        sessionRef,
        nativeRequestId: '100',
        requestGeneration: 1,
        status: 'expired',
        generation: 1,
        sequence: 1,
        occurredAt: BASE_TIME,
        source: 'native-event',
        confidence: 'authoritative',
      })
    }
    releaseClosed()
    const resClosed = await pClosed
    expect(resClosed.ok && resClosed.value.kind).toBe('skipped')
    expect(dispatchedCalls).toHaveLength(0)

    // 3. Revision 3 completes while revision 2 is held -> revision 2 fails CONFLICT, zero out-of-order sends.
    let releaseRev2!: () => void
    const rev2Gate = new Promise<void>((r) => {
      releaseRev2 = r
    })
    const revBridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: { subscribe: () => () => {} },
      resolveApproverApplyPort: async (d) => {
        if (d.revision === 2) await rev2Gate
        return ok(recordingPort)
      },
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      now: () => nowIso,
    })
    const pRev2 = revBridge.applyDecision(makeDecision('dec-order', 2))
    const resRev3 = await revBridge.applyDecision(makeDecision('dec-order', 3))
    expect(resRev3.ok && resRev3.value.kind).toBe('applied')
    releaseRev2()
    const resRev2 = await pRev2
    expect(resRev2.ok).toBe(false)
    if (!resRev2.ok) expect(resRev2.error.code).toBe('CONFLICT')
    expect(dispatchedCalls).toEqual([{ requestId: 'apply_v1_dec-order_r3', action: 'approve' }])

    // 4. Error-form IN_DOUBT fences retries identically to receipt-form in-doubt (1 call total).
    let inDoubtCalls = 0
    const inDoubtErrBridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: { subscribe: () => () => {} },
      resolveApproverApplyPort: () =>
        ok({
          async resolveRequest() {
            inDoubtCalls += 1
            return fail(conductableError('IN_DOUBT', 'transport dropped'))
          },
        }),
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      now: () => nowIso,
    })
    const dInDoubt = makeDecision('dec-indoubt-err', 2)
    const id1 = await inDoubtErrBridge.applyDecision(dInDoubt)
    const id2 = await inDoubtErrBridge.applyDecision(dInDoubt)
    expect(id1.ok && id1.value.kind).toBe('in-doubt')
    expect(id2.ok && id2.value.kind).toBe('in-doubt')
    expect(inDoubtCalls).toBe(1)

    // 5. Caller mutating decision.decision.action during async resolver cannot alter dispatched action.
    let releaseMut!: () => void
    const mutGate = new Promise<void>((r) => {
      releaseMut = r
    })
    const mutBridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: { subscribe: () => () => {} },
      resolveApproverApplyPort: async () => {
        await mutGate
        return ok(recordingPort)
      },
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      now: () => nowIso,
    })
    const mutablePayload: { action: 'approve' | 'deny'; decisionId: DecisionId } = {
      action: 'approve',
      decisionId: asDecisionId('dec-mut'),
    }
    const mutDecision: DecisionV1 = { ...makeDecision('dec-mut', 2), decision: mutablePayload }
    const pMut = mutBridge.applyDecision(mutDecision)
    mutablePayload.action = 'deny'
    releaseMut()
    const resMut = await pMut
    expect(resMut.ok && resMut.value.kind).toBe('applied')
    expect(dispatchedCalls.at(-1)).toEqual({ requestId: 'apply_v1_dec-mut_r2', action: 'approve' })

    // 6. Dispose during async resolver -> UNAVAILABLE, zero sends.
    let releaseDisp!: () => void
    const dispGate = new Promise<void>((r) => {
      releaseDisp = r
    })
    const dispBridge = createCodexDecisionBridge({
      providerInstanceId: providerId,
      coordination: coord.port,
      session: { subscribe: () => () => {} },
      resolveApproverApplyPort: async () => {
        await dispGate
        return ok(recordingPort)
      },
      scopeId: SCOPE_ID,
      defaultExpiresAt: (p) => deriveStableExpiresAt(p),
      now: () => nowIso,
    })
    const callsBeforeDispose = dispatchedCalls.length
    const pDisp = dispBridge.applyDecision(makeDecision('dec-disp', 2))
    dispBridge.dispose()
    releaseDisp()
    const resDisp = await pDisp
    expect(resDisp.ok).toBe(false)
    if (!resDisp.ok) expect(resDisp.error.code).toBe('UNAVAILABLE')
    expect(dispatchedCalls).toHaveLength(callsBeforeDispose)

    expiryBridge.dispose()
    closedBridge.dispose()
    revBridge.dispose()
    inDoubtErrBridge.dispose()
    mutBridge.dispose()
  })
})
