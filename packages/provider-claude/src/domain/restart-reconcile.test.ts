/**
 * Deterministic tests for spec p.32 Claude restart reconcile (R08):
 * fence -> transcript snapshot -> pending canUseTool request reconcile
 * (continue only with live same-generation + matching-ID/digest evidence, otherwise in-doubt;
 * single closure when live callbacks overlap priorPendingRequests; real SDK tool_result mapping;
 * generation fencing across held async reads).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { asRequestId, nowIsoTimestamp } from '@conductable/api-v1/common'
import type { HistoryEntryV1, PendingRequest, RuntimeEventV1, SessionRef } from '@conductable/api-v1/session'
import { createClaudeProvider } from '../index.js'
import { toHistoryEntry } from '../infra/sdk-transport.js'
import { ClaudeRuntimeProvider } from '../public/claude-provider.js'
import { reconcilePendingRequest } from './restart-reconcile.js'
import type { ClaudeRuntimeTransport, ClaudeTurnParams, PersistedClaudeSession } from './types.js'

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

function waitForRequestOpened(provider: ClaudeRuntimeProvider, nativeRequestId: string): Promise<void> {
  return new Promise((resolve) => {
    const unsub = provider.subscribe((ev) => {
      if (ev.kind === 'request.opened' && ev.request.nativeRequestId === nativeRequestId) {
        unsub()
        resolve()
      }
    })
  })
}

describe('Claude restart reconcile (R08, spec p.32)', () => {
  it('closes a live canUseTool callback + matching priorPendingRequest exactly once after snapshots', async () => {
    let capturedParams: ClaudeTurnParams | null = null
    let releaseTurn: (() => void) | null = null
    const transport: ClaudeRuntimeTransport = {
      startTurn: (params) => {
        capturedParams = params
        return {
          events: {
            async *[Symbol.asyncIterator]() {
              yield { kind: 'init', nativeSessionId: params.sessionId ?? 'sess-live' }
              await new Promise<void>((r) => {
                releaseTurn = r
              })
            },
          },
          interrupt: async () => releaseTurn?.(),
          close: () => releaseTurn?.(),
        }
      },
      discoverPersisted: async () => [],
      persistPendingSession: async () => undefined,
      clearPendingSession: async () => undefined,
      listHistory: async () => [{ id: 'msg-1', role: 'user', content: 'write file' }],
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const createReceipt = await provider.create({
      requestId: asRequestId('create-live-req'),
      workspace: { rootPath: '/tmp/ws' },
    })
    const ref = createReceipt.data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')

    await provider.execute(ref, { kind: 'send', requestId: asRequestId('send-live'), content: 'go' })
    await new Promise((r) => setTimeout(r, 10))
    if (!capturedParams) throw new Error('expected startTurn params')

    const ac = new AbortController()
    const openedReady = waitForRequestOpened(provider, 'live-native-req-1')
    const permPromise = (capturedParams as ClaudeTurnParams).onPermissionRequest({
      requestId: 'live-native-req-1',
      toolUseId: 'toolu-live-1',
      toolName: 'Write',
      input: { file_path: '/tmp/ws/a.txt', content: 'x' },
      signal: ac.signal,
    })
    await openedReady
    const livePending = (await provider.snapshot(ref)).pendingRequests[0]
    if (!livePending) throw new Error('expected live pending request')

    const order: string[] = []
    provider.subscribe((ev: RuntimeEventV1) => {
      if (ev.kind === 'provider.resyncRequired') order.push(`fence:${ev.generation}`)
      if (ev.kind === 'session.observed' && ev.source === 'snapshot') order.push(`snapshot:${ev.generation}`)
      if (ev.kind === 'request.closed') order.push(`closed:${ev.status}:${ev.generation}:${ev.nativeRequestId}`)
    })

    const report = await provider.reconcileAfterRestart({
      reason: 'restart with live callback',
      priorPendingRequests: [livePending],
    })

    expect(await permPromise).toEqual({ kind: 'deny', message: 'Pending native request expired.' })
    expect(report.fencedGeneration).toBe(2)
    expect(report.pendingRequests).toHaveLength(1)
    expect(report.pendingRequests[0]?.resolution).toBe('in-doubt')
    expect(order).toEqual(['fence:2', 'snapshot:2', 'closed:in-doubt:2:live-native-req-1'])

    // Stale approval must never replay after restart reconcile.
    const replayReceipt = await provider.execute(ref, {
      kind: 'resolveRequest',
      requestId: asRequestId('replay-stale-req'),
      nativeRequestId: livePending.nativeRequestId,
      actionDigest: livePending.actionDigest,
      generation: livePending.generation,
      decision: { action: 'approve' },
    })
    expect(replayReceipt.status).toBe('rejected')
    expect(replayReceipt.error?.code).toBe('EXPIRED')
  })

  it('classifies empty/unflushed SDK transcript and unreadable/missing transcripts as in-doubt, and confirms real SDK tool_result as resolved', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'claude-reconcile-empty-'))
    try {
      // Real ClaudeSdkTransport fallback with empty isolated configDir -> [] -> must be in-doubt (never expired).
      const realProvider = createClaudeProvider({ configDir: emptyDir, defaultWorkspace: { rootPath: '/tmp/ws' } })
      const realRef = realProvider.seedObservedSession('sess-empty-real', { rootPath: '/tmp/ws' })
      const realReport = await realProvider.reconcileAfterRestart({
        priorPendingRequests: [makePending(realRef, 'req-empty-real', 1, 'toolu-empty-real')],
      })
      expect(realReport.pendingRequests[0]).toMatchObject({
        nativeRequestId: 'req-empty-real',
        resolution: 'in-doubt',
        reason: 'no_conclusive_transcript_evidence',
      })
      realProvider.dispose()
    } finally {
      rmSync(emptyDir, { recursive: true, force: true })
    }

    // Real SDK toHistoryEntry mapping for tool_result vs uncompleted ID match.
    const sdkToolResultMsg = {
      type: 'user',
      uuid: 'msg-tool-res-1',
      session_id: 'sess-confirmed',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu-confirmed', content: 'wrote ok' }],
      },
    } as unknown as SessionMessage
    const mappedConfirmed = toHistoryEntry(sdkToolResultMsg)

    const persisted: PersistedClaudeSession[] = [
      { nativeId: 'sess-confirmed', cwd: '/tmp/ws' },
      { nativeId: 'sess-id-only', cwd: '/tmp/ws' },
      { nativeId: 'sess-unreadable', cwd: '/tmp/ws' },
    ]
    const transport: ClaudeRuntimeTransport = {
      startTurn: () => {
        throw new Error('unused')
      },
      discoverPersisted: async () => persisted,
      listHistory: async (nativeId): Promise<readonly HistoryEntryV1[]> => {
        if (nativeId === 'sess-unreadable') throw new Error('EACCES: transcript locked')
        if (nativeId === 'sess-id-only') {
          return [{ id: 'toolu-id-only', role: 'user', content: 'not done', metadata: { completed: false } }]
        }
        return [mappedConfirmed]
      },
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const refConfirmed = provider.seedObservedSession('sess-confirmed', { rootPath: '/tmp/ws' })
    const refIdOnly = provider.seedObservedSession('sess-id-only', { rootPath: '/tmp/ws' })
    const refUnreadable = provider.seedObservedSession('sess-unreadable', { rootPath: '/tmp/ws' })
    const refMissing: SessionRef = {
      id: `${provider.describe().id}:sess-missing` as SessionRef['id'],
      providerInstanceId: provider.describe().id,
      nativeId: 'sess-missing' as SessionRef['nativeId'],
    }

    const report = await provider.reconcileAfterRestart({
      priorPendingRequests: [
        makePending(refConfirmed, 'req-confirmed', 1, 'toolu-confirmed'),
        makePending(refIdOnly, 'req-id-only', 1, 'toolu-id-only'),
        makePending(refUnreadable, 'req-unreadable', 1, 'toolu-unreadable'),
        makePending(refMissing, 'req-missing', 1, 'toolu-missing'),
      ],
    })

    expect(report.pendingRequests.map((r) => ({ id: r.nativeRequestId, res: r.resolution }))).toEqual([
      { id: 'req-confirmed', res: 'resolved' },
      { id: 'req-id-only', res: 'in-doubt' },
      { id: 'req-unreadable', res: 'in-doubt' },
      { id: 'req-missing', res: 'in-doubt' },
    ])
  })

  it('fences held reconcile pass A when pass B advances generation so stale reads never publish under generation 3', async () => {
    const gateA: { release: () => void } = { release: () => undefined }
    let readCount = 0
    const transport: ClaudeRuntimeTransport = {
      startTurn: () => {
        throw new Error('unused')
      },
      discoverPersisted: async () => [{ nativeId: 'sess-race', cwd: '/tmp/ws' }],
      listHistory: async () => {
        readCount += 1
        if (readCount === 1) {
          await new Promise<void>((r) => {
            gateA.release = r
          })
        }
        return [{ id: 'm1', role: 'user', content: 'hi' }]
      },
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const ref = provider.seedObservedSession('sess-race', { rootPath: '/tmp/ws' })
    const closedEvents: Array<{ gen: number; id: string }> = []
    const snapshotGens: number[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'session.observed' && ev.source === 'snapshot') snapshotGens.push(ev.generation)
      if (ev.kind === 'request.closed') closedEvents.push({ gen: ev.generation, id: ev.nativeRequestId })
    })

    const passA = provider.reconcileAfterRestart({
      reason: 'pass A',
      priorPendingRequests: [makePending(ref, 'req-pass-a', 1, 'toolu-a')],
    })
    await new Promise((r) => setTimeout(r, 10))
    const passB = await provider.reconcileAfterRestart({
      reason: 'pass B',
      priorPendingRequests: [makePending(ref, 'req-pass-b', 2, 'toolu-b')],
    })
    gateA.release()
    const reportA = await passA

    expect(reportA.fencedGeneration).toBe(2)
    expect(passB.fencedGeneration).toBe(3)
    expect(snapshotGens).toEqual([3])
    expect(closedEvents).toEqual([{ gen: 3, id: 'req-pass-b' }])
  })

  it('preserves live callbacks captured by superseded pass A and closes them once after winning pass B snapshot', async () => {
    let capturedParams: ClaudeTurnParams | null = null
    const turnGate: { release: () => void } = { release: () => undefined }
    const historyGateA: { release: () => void } = { release: () => undefined }
    let historyCalls = 0
    const transport: ClaudeRuntimeTransport = {
      startTurn: (params) => {
        capturedParams = params
        return {
          events: {
            async *[Symbol.asyncIterator]() {
              yield { kind: 'init', nativeSessionId: params.sessionId ?? 'sess-superseded-live' }
              await new Promise<void>((r) => {
                turnGate.release = r
              })
            },
          },
          interrupt: async () => turnGate.release(),
          close: () => turnGate.release(),
        }
      },
      discoverPersisted: async () => [],
      persistPendingSession: async () => undefined,
      listHistory: async () => {
        historyCalls += 1
        if (historyCalls === 1) {
          await new Promise<void>((r) => {
            historyGateA.release = r
          })
        }
        return [{ id: 'm1', role: 'user', content: 'write' }]
      },
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const created = await provider.create({ requestId: asRequestId('sup-create'), workspace: { rootPath: '/tmp/ws' } })
    const ref = created.data?.sessionRef
    if (!ref) throw new Error('expected sessionRef')
    await provider.execute(ref, { kind: 'send', requestId: asRequestId('sup-send'), content: 'go' })
    await new Promise((r) => setTimeout(r, 10))
    if (!capturedParams) throw new Error('expected startTurn params')

    const openedReady = waitForRequestOpened(provider, 'live-only-req-1')
    const permPromise = (capturedParams as ClaudeTurnParams).onPermissionRequest({
      requestId: 'live-only-req-1',
      toolUseId: 'toolu-live-only',
      toolName: 'Write',
      input: { file_path: '/tmp/ws/f.txt', content: 'hi' },
      signal: new AbortController().signal,
    })
    await openedReady

    const timeline: string[] = []
    provider.subscribe((ev) => {
      if (ev.kind === 'provider.resyncRequired') timeline.push(`resync@${ev.generation}`)
      if (ev.kind === 'session.observed' && ev.source === 'snapshot') timeline.push(`snapshot@${ev.generation}`)
      if (ev.kind === 'request.closed') timeline.push(`closed:${ev.status}@${ev.generation}:${ev.nativeRequestId}`)
    })

    const passA = provider.reconcileAfterRestart({ reason: 'pass A' })
    await new Promise((r) => setTimeout(r, 10))
    const passB = await provider.reconcileAfterRestart({ reason: 'pass B' })
    historyGateA.release()
    await passA

    expect(await permPromise).toEqual({ kind: 'deny', message: 'Pending native request expired.' })
    expect(passB.pendingRequests).toHaveLength(1)
    expect(passB.pendingRequests[0]).toMatchObject({ nativeRequestId: 'live-only-req-1', resolution: 'in-doubt' })
    expect(timeline).toEqual(['resync@2', 'resync@3', 'snapshot@3', 'closed:in-doubt@3:live-only-req-1'])
  })

  it('does not seed shared store from a held discoverPersisted in superseded pass A', async () => {
    const discGateA: { release: () => void } = { release: () => undefined }
    let discCalls = 0
    const transport: ClaudeRuntimeTransport = {
      startTurn: () => {
        throw new Error('unused')
      },
      discoverPersisted: async () => {
        discCalls += 1
        if (discCalls === 1) {
          await new Promise<void>((r) => {
            discGateA.release = r
          })
          return [{ nativeId: 'old-only-session', cwd: '/tmp/ws' }]
        }
        return []
      },
      listHistory: async () => [],
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const passA = provider.reconcileAfterRestart({ reason: 'held discover A' })
    await new Promise((r) => setTimeout(r, 10))
    const passB = await provider.reconcileAfterRestart({ reason: 'empty discover B' })
    expect(passB.transcripts).toHaveLength(0)
    expect((await provider.discover()).items).toHaveLength(0)

    discGateA.release()
    await passA
    expect((await provider.discover()).items).toHaveLength(0)
  })

  it('fences pass A at generation 2 when a synchronous resyncRequired listener starts pass B at generation 3', async () => {
    const transport: ClaudeRuntimeTransport = {
      startTurn: () => {
        throw new Error('unused')
      },
      discoverPersisted: async () => [{ nativeId: 'sess-reentrant', cwd: '/tmp/ws' }],
      listHistory: async () => [{ id: 'm1', role: 'user', content: 'hi' }],
    }

    const provider = new ClaudeRuntimeProvider(transport)
    const ref = provider.seedObservedSession('sess-reentrant', { rootPath: '/tmp/ws' })
    const prior = makePending(ref, 'req-reentrant', 1, 'toolu-reentrant')
    const timeline: string[] = []
    const passBBox: { promise: ReturnType<ClaudeRuntimeProvider['reconcileAfterRestart']> | null } = { promise: null }

    provider.subscribe((ev) => {
      if (ev.kind === 'provider.resyncRequired') {
        timeline.push(`resync@${ev.generation}`)
        if (ev.generation === 2 && !passBBox.promise) {
          passBBox.promise = provider.reconcileAfterRestart({
            reason: 'reentrant pass B',
            priorPendingRequests: [prior],
          })
        }
      }
      if (ev.kind === 'session.observed' && ev.source === 'snapshot') timeline.push(`snapshot@${ev.generation}`)
      if (ev.kind === 'request.closed') timeline.push(`closed@${ev.generation}:${ev.nativeRequestId}`)
    })

    const reportA = await provider.reconcileAfterRestart({
      reason: 'outer pass A',
      priorPendingRequests: [prior],
    })
    if (!passBBox.promise) throw new Error('expected reentrant pass B to start')
    const reportB = await passBBox.promise

    expect(reportA.fencedGeneration).toBe(2)
    expect(reportA.pendingRequests).toHaveLength(0)
    expect(reportB.fencedGeneration).toBe(3)
    expect(reportB.pendingRequests).toHaveLength(1)
    expect(reportB.pendingRequests[0]).toMatchObject({ nativeRequestId: 'req-reentrant', resolution: 'in-doubt' })
    expect(timeline).toEqual(['resync@2', 'resync@3', 'snapshot@3', 'closed@3:req-reentrant'])
  })

  it('continues a pending request only with matching nativeRequestId, generation, and digest, and rejects after dispose', async () => {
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
    const wrongIdLive: PendingRequest = { ...sameGenReq, nativeRequestId: 'req-other-id' }

    expect(reconcilePendingRequest(sameGenReq, undefined, sameGenReq, 2).resolution).toBe('continued')
    expect(reconcilePendingRequest(staleGenReq, undefined, sameGenReq, 2).resolution).toBe('in-doubt')
    expect(reconcilePendingRequest(sameGenReq, undefined, wrongDigestLive, 2).resolution).toBe('in-doubt')
    expect(reconcilePendingRequest(sameGenReq, undefined, wrongIdLive, 2).resolution).toBe('in-doubt')

    provider.dispose()
    await expect(provider.reconcileAfterRestart()).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
})
