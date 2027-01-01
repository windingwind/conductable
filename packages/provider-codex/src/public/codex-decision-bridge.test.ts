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
  asProviderInstanceId,
  type RequestDecisionV1,
  type RuntimeEventV1,
} from '@conductable/api-v1/session'
import type { CodexTransport } from '../infra/app-server-client.js'
import {
  adaptProviderToDecisionSessionPort,
  createCodexDecisionBridge,
  type CodexDecisionCoordinationPort,
} from './codex-decision-bridge.js'
import { CodexRuntimeProvider } from './codex-provider.js'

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
    const fakeServer = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:dec-roundtrip'),
      createTransport: fakeServer.createTransport,
    })
    const coord = createFakeCoordination()
    const bridge = createCodexDecisionBridge({
      coordination: coord.port,
      session: adaptProviderToDecisionSessionPort(provider),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    const events: RuntimeEventV1[] = []
    provider.subscribe((e) => events.push(e))
    await provider.connect()

    const ref = (await provider.create({ requestId: asRequestId('dec-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')

    // 1. Approved round trip
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('dec-s-1'), content: 'run tool' })
    const openedDec = await waitFor(() => Array.from(coord.decisions.values())[0])
    expect(openedDec.status).toBe('pending')
    expect(openedDec.domain).toBe('conductable_send_message')
    expect(openedDec.sessionGeneration).toBe(1)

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

  it('never auto-approves expired, cancelled, pending, or in-doubt decisions', async () => {
    const fakeServer = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:dec-never-auto'),
      createTransport: fakeServer.createTransport,
    })
    const coord = createFakeCoordination()
    const bridge = createCodexDecisionBridge({
      coordination: coord.port,
      session: adaptProviderToDecisionSessionPort(provider),
      scopeId: SCOPE_ID,
      defaultExpiresAt: () => FUTURE_EXPIRY,
      now: () => BASE_TIME,
    })

    await provider.connect()
    const ref = (await provider.create({ requestId: asRequestId('na-c-1') })).data?.sessionRef
    if (!ref) throw new Error('expected ref')
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('na-s-1'), content: 'run tool' })
    const base = await waitFor(() => Array.from(coord.decisions.values())[0])

    const cases: readonly DecisionV1[] = [
      { ...base, status: 'pending', applyState: 'not-applied' },
      { ...base, status: 'expired', applyState: 'not-applied', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'cancelled', applyState: 'not-applied', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'in-doubt', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'applied', decision: { action: 'approve', decisionId: base.id } },
      { ...base, status: 'approved', applyState: 'pending', expiresAt: PAST_EXPIRY, decision: { action: 'approve', decisionId: base.id } },
    ]

    for (const candidate of cases) {
      const res: ResultV1<{ readonly kind: string }> = await bridge.applyDecision(candidate)
      expect(res.ok).toBe(true)
      if (res.ok) expect(res.value.kind).toBe('skipped')
    }
    expect(fakeServer.serverResponses).toHaveLength(0)

    bridge.dispose()
    await provider.dispose()
  })

  it('fences volatile native approvals across Codex App Server restart (never pretends approval survives restart)', async () => {
    const fakeServer = createFakeCodexServer()
    const provider = new CodexRuntimeProvider({
      providerInstanceId: asProviderInstanceId('codex:dec-restart'),
      createTransport: fakeServer.createTransport,
    })
    const coord = createFakeCoordination()
    const bridge = createCodexDecisionBridge({
      coordination: coord.port,
      session: adaptProviderToDecisionSessionPort(provider),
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
})
