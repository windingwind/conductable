/**
 * Colocated unit tests for `PendingRequestTracker` and `computeActionDigest` / `mapDshHistoryEntry`.
 *
 * Verifies digest/generation enforcement, approval allow/deny resolution, question answering,
 * abort-signal expiration, and bulk expiration on reload/restart without host I/O.
 */
import { describe, expect, it } from 'vitest'
import {
  computeActionDigest as computeSharedActionDigest,
  type JsonValue,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
} from '@conductable/api-v1/session'
import type { DshAgent } from '../infra/dsh-host-port.js'
import { computeActionDigest, mapDshHistoryEntry, resolveTurnOutcome } from './action-digest.js'
import { PendingRequestTracker } from './pending-requests.js'

const REF = makeSessionRef(asProviderInstanceId('dsh:unit'), asNativeSessionId('sess-1'))
const FAKE_AGENT: DshAgent = {
  id: 'sess-1',
  status: 'running',
  session: { id: 'sess-1', seq: 0, snapshotEvents: () => [] },
  followup() {},
  steer() {},
  cancel() {},
  whenIdle: () => Promise.resolve(),
}

describe('PendingRequestTracker', () => {
  it('binds approval resolution to nativeRequestId, actionDigest, and generation', async () => {
    const tracker = new PendingRequestTracker()
    const { pending, promise } = await tracker.openApproval(
      REF,
      1,
      { agent: FAKE_AGENT, toolName: 'bash', callId: 'c1', reason: 'run tests' },
      () => {},
    )

    expect(pending.actionDigest).toBe(
      await computeActionDigest('approval', { toolName: 'bash', callId: 'c1', reason: 'run tests' }),
    )

    const badDigest = tracker.resolve(REF, pending.nativeRequestId, 'sha256:wrong', 1, { action: 'approve' })
    expect(badDigest.ok).toBe(false)
    if (!badDigest.ok) expect(badDigest.error.code).toBe('CONFLICT')

    const badGen = tracker.resolve(REF, pending.nativeRequestId, pending.actionDigest, 2, { action: 'approve' })
    expect(badGen.ok).toBe(false)
    if (!badGen.ok) expect(badGen.error.code).toBe('EXPIRED')

    const okRes = tracker.resolve(REF, pending.nativeRequestId, pending.actionDigest, 1, { action: 'approve' })
    expect(okRes.ok).toBe(true)
    expect(await promise).toBe('allowed-once')
    expect(tracker.listForSession(REF.id)).toEqual([])
  })

  it('resolves deny decisions to rejected and expires pending requests on abort or expireAll', async () => {
    const tracker = new PendingRequestTracker()
    const denied = await tracker.openApproval(REF, 1, { agent: FAKE_AGENT, toolName: 'write' }, () => {})
    const res = tracker.resolve(REF, denied.pending.nativeRequestId, denied.pending.actionDigest, 1, {
      action: 'deny',
    })
    expect(res.ok).toBe(true)
    expect(await denied.promise).toBe('rejected')

    const controller = new AbortController()
    const expiredEvents: string[] = []
    const aborted = await tracker.openApproval(
      REF,
      1,
      { agent: FAKE_AGENT, toolName: 'rm', signal: controller.signal },
      (closed) => expiredEvents.push(closed.nativeRequestId),
    )
    controller.abort()
    expect(await aborted.promise).toBe('cancelled')
    expect(expiredEvents).toEqual([aborted.pending.nativeRequestId])

    const q = await tracker.openQuestion(
      REF,
      1,
      { agent: FAKE_AGENT, questions: [{ id: 'q1', question: 'Env?', options: [{ label: 'staging' }] }] },
      () => {},
    )
    expect(q.pending).toHaveLength(1)
    expect(q.pending[0]?.detail).toMatchObject({ questionId: 'q1', choices: ['staging'] })
    const closedAll = tracker.expireAll()
    expect(closedAll).toHaveLength(1)
    expect(await q.promise).toEqual({ answers: [] })
  })

  it('includes tool arguments from tool/call events in actionDigest and rejects mismatched arguments', async () => {
    const tracker = new PendingRequestTracker()
    const makeAgentWithCall = (callId: string, argsJson: string): DshAgent => ({
      ...FAKE_AGENT,
      session: {
        id: 'sess-1',
        seq: 1,
        snapshotEvents: () => [
          { seq: 1, type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'bash', arguments: argsJson } },
        ],
      },
    })

    const reqA = await tracker.openApproval(
      REF,
      1,
      { agent: makeAgentWithCall('c-a', '{"cmd":"ls","cwd":"/tmp"}'), toolName: 'bash', callId: 'c-a' },
      () => {},
    )
    const reqASameCanonical = await tracker.openApproval(
      REF,
      1,
      { agent: makeAgentWithCall('c-a', '{"cwd":"/tmp","cmd":"ls"}'), toolName: 'bash', callId: 'c-a' },
      () => {},
    )
    const reqB = await tracker.openApproval(
      REF,
      1,
      { agent: makeAgentWithCall('c-a', '{"cmd":"rm -rf /","cwd":"/tmp"}'), toolName: 'bash', callId: 'c-a' },
      () => {},
    )

    expect(reqA.pending.detail).toMatchObject({
      toolName: 'bash',
      callId: 'c-a',
      arguments: { cmd: 'ls', cwd: '/tmp' },
    })
    expect(reqA.pending.actionDigest).toBe(reqASameCanonical.pending.actionDigest)
    expect(reqA.pending.actionDigest).not.toBe(reqB.pending.actionDigest)

    // Digest for safe command cannot approve destructive command even with identical toolName and callId.
    const mismatch = tracker.resolve(REF, reqB.pending.nativeRequestId, reqA.pending.actionDigest, 1, {
      action: 'approve',
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error.code).toBe('CONFLICT')

    tracker.expireAll()
    await Promise.all([reqA.promise, reqASameCanonical.promise, reqB.promise])
  })

  it('matches @conductable/api-v1 computeActionDigest for RFC 8785 §3.2.3 keys and rejects NaN', async () => {
    const rfc8785PayloadReversed = {
      '\ufb33': 'hebrew-presentation',
      '😀': 'grinning-face',
      '\u20ac': 'euro',
      '\u0080': 'control',
      a: 'lower',
      A: 'upper',
      '1': 'digit',
      '\r': 'cr',
    }
    const rfc8785PayloadCanonical = {
      '\r': 'cr',
      '1': 'digit',
      A: 'upper',
      a: 'lower',
      '\u0080': 'control',
      '\u20ac': 'euro',
      '😀': 'grinning-face',
      '\ufb33': 'hebrew-presentation',
    }

    const expected = await computeSharedActionDigest({
      kind: 'approval',
      payload: rfc8785PayloadCanonical,
    } as JsonValue)

    const digestReversed = await computeActionDigest('approval', rfc8785PayloadReversed)
    const digestCanonical = await computeActionDigest('approval', rfc8785PayloadCanonical)
    expect(digestReversed).toBe(expected)
    expect(digestCanonical).toBe(expected)

    // PendingRequestTracker must emit the exact same shared computeActionDigest for the live request.
    const tracker = new PendingRequestTracker()
    const { pending, promise } = await tracker.openApproval(
      REF,
      1,
      { agent: FAKE_AGENT, toolName: 'rfc8785-tool', arguments: rfc8785PayloadReversed },
      () => {},
    )
    const expectedLive = await computeSharedActionDigest({
      kind: 'approval',
      payload: { toolName: 'rfc8785-tool', arguments: rfc8785PayloadCanonical },
    } as JsonValue)
    expect(pending.actionDigest).toBe(expectedLive)
    tracker.expireAll()
    await promise

    // NaN (and non-finite numbers) must throw RangeError, never silently normalize to null.
    await expect(computeActionDigest('approval', { amount: Number.NaN })).rejects.toThrow(RangeError)
    await expect(
      tracker.openApproval(REF, 1, { agent: FAKE_AGENT, toolName: 'bad', arguments: { amount: Number.NaN } }, () => {}),
    ).rejects.toThrow(RangeError)
  })

  it('expires only the targeted request when two pending requests exist in the same session', async () => {
    const tracker = new PendingRequestTracker()
    const staleGen1 = await tracker.openApproval(
      REF,
      1,
      { agent: FAKE_AGENT, toolName: 'bash', callId: 'c-stale' },
      () => {},
    )
    const liveGen2 = await tracker.openApproval(
      REF,
      2,
      { agent: FAKE_AGENT, toolName: 'write', callId: 'c-live' },
      () => {},
    )

    const closed = tracker.expire(staleGen1.pending.nativeRequestId)
    expect(closed?.nativeRequestId).toBe(staleGen1.pending.nativeRequestId)
    expect(closed?.status).toBe('expired')
    expect(await staleGen1.promise).toBe('cancelled')

    // The sibling generation-2 request in the same session remains live and resolvable.
    expect(tracker.listForSession(REF.id).map((r) => r.nativeRequestId)).toEqual([liveGen2.pending.nativeRequestId])
    const res = tracker.resolve(REF, liveGen2.pending.nativeRequestId, liveGen2.pending.actionDigest, 2, {
      action: 'approve',
    })
    expect(res.ok).toBe(true)
    expect(await liveGen2.promise).toBe('allowed-once')
  })

  it('maps durable DSH session events to HistoryEntryV1 and ignores non-transcript events', () => {
    expect(mapDshHistoryEntry({ seq: 1, type: 'turn/start', data: {} })).toBeUndefined()
    expect(
      mapDshHistoryEntry({
        seq: 2,
        type: 'user/message',
        data: { content: [{ type: 'text', text: 'hello' }] },
      }),
    ).toEqual({ id: 'dsh-ev-2', role: 'user', content: 'hello' })
    expect(
      mapDshHistoryEntry({
        seq: 3,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'world' }] } },
      }),
    ).toEqual({ id: 'dsh-ev-3', role: 'assistant', content: 'world' })
  })

  it('returns in-doubt from resolveTurnOutcome when event list is empty or has no matching user/message + turn/end', () => {
    expect(resolveTurnOutcome([], 0, 'req-1')).toEqual({ outcome: 'in-doubt' })
    expect(
      resolveTurnOutcome(
        [{ seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }],
        0,
        'req-1',
      ),
    ).toEqual({ outcome: 'in-doubt' })
    expect(
      resolveTurnOutcome(
        [
          { seq: 1, type: 'user/message', data: { id: 'other-req' } },
          { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ],
        0,
        'req-1',
      ),
    ).toEqual({ outcome: 'in-doubt' })
    expect(
      resolveTurnOutcome([{ seq: 1, type: 'user/message', data: { id: 'req-1' } }], 0, 'req-1'),
    ).toEqual({ outcome: 'in-doubt' })
    expect(
      resolveTurnOutcome(
        [
          { seq: 1, type: 'user/message', data: { id: 'req-1' } },
          { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'future' } } },
        ],
        0,
        'req-1',
      ),
    ).toEqual({ outcome: 'in-doubt' })
    expect(
      resolveTurnOutcome(
        [
          { seq: 1, type: 'user/message', data: { id: 'req-1' } },
          { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ],
        0,
        'req-1',
      ),
    ).toEqual({ outcome: 'completed', turnEndReason: 'completed' })
  })
})
