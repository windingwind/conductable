/**
 * P0-E(claude) real lifecycle & recovery probe against `ClaudeRuntimeProvider` + `ClaudeSdkTransport`.
 *
 * Verifies real Claude Code behavior under: (1) client disconnect/reconnect with pinned UUID
 * continuity, (2) provider reload / process loss mid-`canUseTool` approval (recording native IDs,
 * generation, sequence cursor, zero side effects, and stale-approval rejection), and (3) host stop
 * (`dispose()` leaves observed intact and rejects subsequent work).
 *
 * Usage:
 *   node tests/integration/claude/p0-e-lifecycle.mjs [--promote-traces]
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { asRequestId } from '../../../packages/api-v1/lib/common/index.js'
import { createClaudeProvider } from '../../../packages/provider-claude/lib/index.js'
import { ProbeRuntimeError, assertAllChecksPassed } from './p0-b-policy.mjs'
import {
  PROBE_MODEL,
  REPO_ROOT,
  TMP_ROOT,
  applyIsolatedClaudeProcessEnv,
  loadPinnedSdk,
  prepareDisposableProbeEnv,
  writeLine,
  writeTrace,
} from './p0-b-support.mjs'

async function waitForCondition(predicate, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

async function runDisconnectScenario(provider, sdk, ws, trace) {
  writeLine('[P0-E.1] Client subscriber disconnect & reconnect on real Claude session')
  const events = []
  const disposeSub = provider.subscribe((e) => events.push(e))

  const createReceipt = await provider.create({
    requestId: asRequestId('p0e-create-1'),
    workspace: { rootPath: ws },
    title: 'P0-E lifecycle probe',
  })
  const ref = createReceipt.data?.sessionRef
  if (!ref) throw new ProbeRuntimeError('P0-E.1: create did not return sessionRef')

  await provider.execute(ref, {
    kind: 'send',
    requestId: asRequestId('p0e-send-1'),
    content: 'Remember codeword EMERALD-7 and reply with EMERALD-7 only. Do not use tools.',
  })
  const idle1 = await waitForCondition(async () => (await provider.snapshot(ref)).activity === 'idle')
  const persisted1 = await sdk.getSessionMessages(ref.nativeId, { dir: ws })
  const countBeforeDisconnect = events.length
  disposeSub()

  await provider.execute(ref, {
    kind: 'send',
    requestId: asRequestId('p0e-send-2'),
    content: 'What codeword did I ask you to remember? Reply with just the codeword.',
  })
  const idle2 = await waitForCondition(async () => (await provider.snapshot(ref)).activity === 'idle')
  const persisted2 = await sdk.getSessionMessages(ref.nativeId, { dir: ws })
  const history = await provider.history(ref)

  const record = {
    phase: 'e1_disconnect_reconnect',
    nativeId: ref.nativeId,
    generation: provider.currentGeneration,
    sequenceCursor: provider.currentSequence,
    eventsAfterDispose: events.length - countBeforeDisconnect,
    persistedCount1: persisted1.length,
    persistedCount2: persisted2.length,
    historyCount: history.items.length,
    recalledCodeword: history.items.some((m) => m.role === 'assistant' && m.content.includes('EMERALD-7')),
    idle1,
    idle2,
  }
  trace.push(record)
  return { ref, record }
}

async function runMidApprovalLossScenario(provider, ref, ws, trace) {
  writeLine('[P0-E.2] Provider process loss mid-canUseTool approval & stale approval rejection')
  const targetFile = join(ws, 'p0e-crash-write.txt')
  const events = []
  const disposeSub = provider.subscribe((e) => events.push(e))

  const genBefore = provider.currentGeneration
  const seqBefore = provider.currentSequence
  await provider.execute(ref, {
    kind: 'send',
    requestId: asRequestId('p0e-send-write'),
    content: `Use the Write tool to create "${targetFile}" with content "MUST_NOT_BE_WRITTEN".`,
  })

  const openedOk = await waitForCondition(async () => (await provider.snapshot(ref)).pendingRequests.length > 0)
  const pending = (await provider.snapshot(ref)).pendingRequests[0]
  if (!openedOk || !pending) throw new ProbeRuntimeError('P0-E.2: pending canUseTool request was not opened')

  provider.reload('P0-E simulated provider process loss mid-approval')
  const genAfter = provider.currentGeneration
  const seqAfter = provider.currentSequence

  const staleReceipt = await provider.execute(ref, {
    kind: 'resolveRequest',
    requestId: asRequestId('p0e-stale-approve'),
    nativeRequestId: pending.nativeRequestId,
    actionDigest: pending.actionDigest,
    generation: pending.generation,
    decision: { action: 'approve', decisionId: 'dec-stale-p0e' },
  })
  disposeSub()

  const snapAfter = await provider.snapshot(ref)
  const sideEffectCount = existsSync(targetFile) ? 1 : 0
  const record = {
    phase: 'e2_mid_approval_loss',
    nativeId: ref.nativeId,
    nativeRequestId: pending.nativeRequestId,
    generationBefore: genBefore,
    generationAfter: genAfter,
    sequenceBefore: seqBefore,
    sequenceAfter: seqAfter,
    expiredEventEmitted: events.some((e) => e.kind === 'request.closed' && e.status === 'expired'),
    resyncEventEmitted: events.some((e) => e.kind === 'provider.resyncRequired' && e.generation === genAfter),
    staleApprovalStatus: staleReceipt.status,
    staleApprovalErrorCode: staleReceipt.error?.code ?? null,
    sideEffectCount,
    lifecycleAfterReload: snapAfter.lifecycle,
  }
  trace.push(record)
  return record
}

async function runHostStopScenario(provider, ref, ws, trace) {
  writeLine('[P0-E.3] Host stop (dispose): stops managed handles, preserves observed, rejects post-dispose work')
  const observedRef = provider.seedObservedSession('p0e-observed-external', { rootPath: ws }, 'External Observed')
  const genBefore = provider.currentGeneration
  provider.dispose()
  const managedSnap = await provider.snapshot(ref)
  const observedSnap = await provider.snapshot(observedRef)
  const postDisposeSend = await provider.execute(ref, {
    kind: 'send',
    requestId: asRequestId('p0e-post-dispose'),
    content: 'must be rejected',
  })

  const record = {
    phase: 'e3_host_stop',
    generationBefore: genBefore,
    generationAfter: provider.currentGeneration,
    managedLifecycle: managedSnap.lifecycle,
    observedOwnership: observedSnap.ownership,
    observedLifecycle: observedSnap.lifecycle,
    postDisposeStatus: postDisposeSend.status,
    postDisposeErrorCode: postDisposeSend.error?.code ?? null,
  }
  trace.push(record)
  return record
}

async function main() {
  const promoteTraces = process.argv.includes('--promote-traces')
  const prepared = prepareDisposableProbeEnv()
  const restoreEnv = applyIsolatedClaudeProcessEnv(prepared.configDir)
  try {
    const { sdk } = await loadPinnedSdk()
    const ws = join(TMP_ROOT, `p0e-${Date.now()}`)
    mkdirSync(ws, { recursive: true })
    const trace = []

    const provider = createClaudeProvider({
      model: PROBE_MODEL,
      settingSources: ['user'],
      configDir: prepared.configDir,
      defaultWorkspace: { rootPath: ws },
    })

    const e1 = await runDisconnectScenario(provider, sdk, ws, trace)
    const e2 = await runMidApprovalLossScenario(provider, e1.ref, ws, trace)
    const e3 = await runHostStopScenario(provider, e1.ref, ws, trace)

    const checks = {
      e1PinnedNativeIdPersisted: e1.record.persistedCount1 >= 2 && e1.record.persistedCount2 > e1.record.persistedCount1,
      e1NoEventsAfterDispose: e1.record.eventsAfterDispose === 0,
      e1HistoryRecalled: e1.record.recalledCodeword,
      e2GenerationFenced: e2.generationAfter === e2.generationBefore + 1,
      e2ExpiredAndResynced: e2.expiredEventEmitted && e2.resyncEventEmitted,
      e2StaleApprovalRejected: e2.staleApprovalStatus === 'rejected' && e2.staleApprovalErrorCode === 'EXPIRED',
      e2ZeroSideEffects: e2.sideEffectCount === 0,
      e3ObservedUntouchedAndPostDisposeRejected:
        e3.observedOwnership === 'observed' &&
        e3.managedLifecycle === 'cold' &&
        e3.postDisposeStatus === 'rejected' &&
        e3.postDisposeErrorCode === 'UNAVAILABLE',
    }
    assertAllChecksPassed('P0-E(claude)', checks)
    const tracePath = writeTrace('p0-e-lifecycle.jsonl', trace, [ws, REPO_ROOT], promoteTraces)
    writeLine(`\n=== P0-E(claude) SUMMARY ===\n${JSON.stringify({ checks, tracePath }, null, 2)}`)
  } finally {
    restoreEnv()
    prepared.dispose()
  }
}

await main()
