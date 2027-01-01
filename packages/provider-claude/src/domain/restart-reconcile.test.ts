/**
 * Deterministic tests for spec p.32 Claude restart reconcile (R08):
 * fence -> transcript snapshot -> pending canUseTool request reconcile
 * (continue only with evidence, otherwise in-doubt; never replay stale approvals).
 */
import { describe, expect, it } from 'vitest'
import { asRequestId, nowIsoTimestamp } from '@conductable/api-v1/common'
import type { HistoryEntryV1, PendingRequest, RuntimeEventV1, SessionRef } from '@conductable/api-v1/session'
import { ClaudeRuntimeProvider } from '../public/claude-provider.js'
import { reconcilePendingRequest } from './restart-reconcile.js'
import type { ClaudeRuntimeTransport, PersistedClaudeSession } from './types.js'

function makePending(
  sessionRef: SessionRef,
  nativeRequestId: string,
  generation: number,
  toolUseId = 'toolu-1',
): PendingRequest {
  return {
    nativeRequestId,
    sessionRef,
    kind: 'approval',
    status: 'pending',
    actionDigest: 'sha256:expected-digest',
    summary: 'Write file',
    generation,
    createdAt: nowIsoTimestamp(),
    detail: { toolName: 'Write', toolUseId },
  }
}

describe('Claude restart reconcile (R08, spec p.32)', () => {
  it('enforces strict phase order: fence -> transcript snapshot -> pending request reconcile, and marks unprovable crash as in-doubt', async () => {
    const callOrder: string[] = []
    const persisted: PersistedClaudeSession[] = [
      { nativeId: 'sess-crash-1', cwd: '/tmp/ws', title: 'Crashed mid-turn' },
    ]
    const historyById = new Map<string, HistoryEntryV1[]>([
      [
        'sess-crash-1',
        [{ id: 'msg-user-1', role: 'user', content: 'write the file' }],
      ],
    ])
    const transport: ClaudeRuntimeTransport = {
      startTurn: () => {
        throw new Error('startTurn must not run during cold restart reconcile')
      },
      discoverPersisted: async () => {
        callOrder.push('discoverPersisted')
        return persisted
      },
      listHistory: async (nativeId) => {
        callOrder.push(`listHistory:${nativeId}`)
        return historyById.get(nativeId) ?? []
      },
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const ref = provider.seedObservedSession('sess-crash-1', { rootPath: '/tmp/ws' }, 'Crashed mid-turn')
    const events: RuntimeEventV1[] = []
    provider.subscribe((ev) => {
      events.push(ev)
      if (ev.kind === 'provider.resyncRequired') callOrder.push('event:fence:resyncRequired')
      if (ev.kind === 'session.observed' && ev.source === 'snapshot') callOrder.push('event:snapshot:observed')
      if (ev.kind === 'request.closed') callOrder.push(`event:reconcile:closed:${ev.status}`)
    })

    const priorReq = makePending(ref, 'native-req-crash', 1, 'toolu-unconfirmed')
    const report = await provider.reconcileAfterRestart({
      reason: 'process restart recovery',
      workspaceRoot: '/tmp/ws',
      priorPendingRequests: [priorReq],
    })

    expect(report.fencedGeneration).toBe(2)
    expect(report.phases).toEqual(['fence', 'transcript-snapshot', 'pending-request-reconcile'])
    expect(callOrder).toEqual([
      'event:fence:resyncRequired',
      'discoverPersisted',
      'listHistory:sess-crash-1',
      'event:snapshot:observed',
      'event:reconcile:closed:in-doubt',
    ])
    expect(report.transcripts).toEqual([
      {
        sessionRef: ref,
        ownership: 'observed',
        lifecycle: 'cold',
        transcriptReadable: true,
        messageCount: 1,
        lastMessageId: 'msg-user-1',
      },
    ])
    expect(report.pendingRequests).toEqual([
      {
        nativeRequestId: 'native-req-crash',
        sessionRef: ref,
        priorGeneration: 1,
        resolution: 'in-doubt',
        reason: 'no_conclusive_transcript_evidence',
      },
    ])

    // Stale approval must never replay after restart reconcile.
    await provider.execute(ref, { kind: 'resume', requestId: asRequestId('adopt-after-reconcile'), adopt: true })
    const replayReceipt = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('replay-stale-req'),
      nativeRequestId: priorReq.nativeRequestId,
      actionDigest: priorReq.actionDigest,
      generation: priorReq.generation,
      decision: { action: 'approve' },
    })
    expect(replayReceipt.status).toBe('rejected')
    expect(replayReceipt.error?.code).toBe('EXPIRED')
    expect(events.some((e) => e.kind === 'request.closed' && e.status === 'in-doubt')).toBe(true)
  })

  it('reconciles transcript-confirmed requests as resolved, empty transcripts as expired, and unreadable/missing sessions as in-doubt', async () => {
    const persisted: PersistedClaudeSession[] = [
      { nativeId: 'sess-confirmed', cwd: '/tmp/ws' },
      { nativeId: 'sess-empty', cwd: '/tmp/ws' },
      { nativeId: 'sess-unreadable', cwd: '/tmp/ws' },
    ]
    const transport: ClaudeRuntimeTransport = {
      startTurn: () => {
        throw new Error('unused')
      },
      discoverPersisted: async () => persisted,
      listHistory: async (nativeId) => {
        if (nativeId === 'sess-unreadable') throw new Error('EACCES: transcript locked')
        if (nativeId === 'sess-empty') return []
        return [
          { id: 'msg-1', role: 'user', content: 'run tool' },
          { id: 'toolu-confirmed', role: 'assistant', content: 'done', metadata: { toolUseId: 'toolu-confirmed', completed: true } },
        ]
      },
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const refConfirmed = provider.seedObservedSession('sess-confirmed', { rootPath: '/tmp/ws' })
    const refEmpty = provider.seedObservedSession('sess-empty', { rootPath: '/tmp/ws' })
    const refUnreadable = provider.seedObservedSession('sess-unreadable', { rootPath: '/tmp/ws' })
    const refMissing: SessionRef = {
      id: `${provider.describe().id}:sess-missing` as SessionRef['id'],
      providerInstanceId: provider.describe().id,
      nativeId: 'sess-missing' as SessionRef['nativeId'],
    }

    const closedEvents: Array<{ id: string; status: string }> = []
    provider.subscribe((ev) => {
      if (ev.kind === 'request.closed') closedEvents.push({ id: ev.nativeRequestId, status: ev.status })
    })

    const report = await provider.reconcileAfterRestart({
      priorPendingRequests: [
        makePending(refConfirmed, 'req-confirmed', 1, 'toolu-confirmed'),
        makePending(refEmpty, 'req-empty', 1, 'toolu-empty'),
        makePending(refUnreadable, 'req-unreadable', 1, 'toolu-unreadable'),
        makePending(refMissing, 'req-missing', 1, 'toolu-missing'),
      ],
    })

    expect(report.pendingRequests.map((r) => ({ id: r.nativeRequestId, res: r.resolution, reason: r.reason }))).toEqual([
      { id: 'req-confirmed', res: 'resolved', reason: 'transcript_completion_confirmed' },
      { id: 'req-empty', res: 'expired', reason: 'empty_transcript_no_execution' },
      { id: 'req-unreadable', res: 'in-doubt', reason: 'transcript_unreadable' },
      { id: 'req-missing', res: 'in-doubt', reason: 'session_missing_after_restart' },
    ])
    expect(closedEvents).toEqual([
      { id: 'req-confirmed', status: 'resolved' },
      { id: 'req-empty', status: 'expired' },
      { id: 'req-unreadable', status: 'in-doubt' },
      { id: 'req-missing', status: 'in-doubt' },
    ])
  })

  it('continues a pending request only with live same-generation + digest evidence, and rejects reconcile after dispose', async () => {
    const transport: ClaudeRuntimeTransport = {
      startTurn: () => {
        throw new Error('unused')
      },
      listHistory: async () => [],
    }
    const provider = new ClaudeRuntimeProvider(transport)
    const ref = provider.seedObservedSession('sess-live-check', { rootPath: '/tmp/ws' })
    const sameGenReq = makePending(ref, 'req-live', 2, 'toolu-live')
    const staleGenReq = makePending(ref, 'req-live', 1, 'toolu-live')
    const wrongDigestLive: PendingRequest = { ...sameGenReq, actionDigest: 'sha256:other' }

    expect(reconcilePendingRequest(sameGenReq, undefined, sameGenReq, 2).resolution).toBe('continued')
    expect(reconcilePendingRequest(staleGenReq, undefined, sameGenReq, 2).resolution).toBe('in-doubt')
    expect(reconcilePendingRequest(sameGenReq, undefined, wrongDigestLive, 2).resolution).toBe('in-doubt')

    provider.dispose()
    await expect(provider.reconcileAfterRestart()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
})
