/**
 * Colocated unit tests for `PendingRequestTracker` and `computeActionDigest` / `mapDshHistoryEntry`.
 *
 * Verifies digest/generation enforcement, approval allow/deny resolution, question answering,
 * abort-signal expiration, and bulk expiration on reload/restart without host I/O.
 */
import { describe, expect, it } from 'vitest'
import {
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
} from '@conductable/api-v1/session'
import type { DshAgent } from '../infra/dsh-host-port.js'
import { computeActionDigest, mapDshHistoryEntry } from './action-digest.js'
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
    const { pending, promise } = tracker.openApproval(
      REF,
      1,
      { agent: FAKE_AGENT, toolName: 'bash', callId: 'c1', reason: 'run tests' },
      () => {},
    )

    expect(pending.actionDigest).toBe(
      computeActionDigest('approval', { toolName: 'bash', callId: 'c1', reason: 'run tests' }),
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
    const denied = tracker.openApproval(REF, 1, { agent: FAKE_AGENT, toolName: 'write' }, () => {})
    const res = tracker.resolve(REF, denied.pending.nativeRequestId, denied.pending.actionDigest, 1, {
      action: 'deny',
    })
    expect(res.ok).toBe(true)
    expect(await denied.promise).toBe('rejected')

    const controller = new AbortController()
    const expiredEvents: string[] = []
    const aborted = tracker.openApproval(
      REF,
      1,
      { agent: FAKE_AGENT, toolName: 'rm', signal: controller.signal },
      (closed) => expiredEvents.push(closed.nativeRequestId),
    )
    controller.abort()
    expect(await aborted.promise).toBe('cancelled')
    expect(expiredEvents).toEqual([aborted.pending.nativeRequestId])

    const q = tracker.openQuestion(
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
})
