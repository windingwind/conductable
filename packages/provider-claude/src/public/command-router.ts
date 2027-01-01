/**
 * Command routing and per-command state transitions for `ClaudeRuntimeProvider`.
 *
 * Isolates `resume`, `send`, `interrupt`, `detach`, and `resolveRequest` handling from provider
 * lifecycle and event sequencing so `claude-provider.ts` stays concise (`docs/CODE_STYLE.md`).
 */
import {
  conductableError,
  isNonEmptyString,
  type CommandReceiptV1,
  type RequestId,
} from '@conductable/api-v1/common'
import type {
  ExecutionRef,
  ObservationSource,
  ResolvedToolAttachmentV1,
  RuntimeCommandV1,
  SessionConnectivity,
} from '@conductable/api-v1/session'
import type { PendingRequestGate } from '../domain/pending-requests.js'
import type { ClaudeSessionRecord } from '../domain/session-store.js'
import { rejectReceipt } from './capabilities.js'
import type { ProviderEventPayload } from './turn-runner.js'

/** Minimal host callbacks required by `routeClaudeCommand`. */
export interface CommandRouterHost {
  readonly connectivity: SessionConnectivity
  readonly gate: PendingRequestGate
  readonly initTimeoutMs: number
  emit(payload: ProviderEventPayload, source?: ObservationSource): void
  emitObserved(record: ClaudeSessionRecord, source: ObservationSource): void
  expireSessionRequests(nativeId: string): void
  dispatchTurn(
    record: ClaudeSessionRecord,
    requestId: RequestId,
    prompt: string,
    onInit?: () => void,
    toolAttachment?: ResolvedToolAttachmentV1,
  ): Promise<void>
}

/** Validates ownership and dispatches a single `RuntimeCommandV1` against `record`. */
export async function routeClaudeCommand(
  host: CommandRouterHost,
  record: ClaudeSessionRecord,
  cmd: RuntimeCommandV1,
  toolAttachment?: ResolvedToolAttachmentV1,
): Promise<CommandReceiptV1> {
  if (cmd.kind === 'steer') {
    return rejectReceipt(cmd.requestId, 'UNSUPPORTED', 'Claude Code does not support mid-turn steer.')
  }
  if (record.ownership === 'observed' && !(cmd.kind === 'resume' && cmd.adopt === true)) {
    return rejectReceipt(cmd.requestId, 'FORBIDDEN', 'Observed sessions are read-only; adopt explicitly first.')
  }
  switch (cmd.kind) {
    case 'resume':
      return handleResume(host, record, cmd.requestId, cmd.adopt === true)
    case 'send':
      return handleSend(host, record, cmd.requestId, cmd.content, toolAttachment)
    case 'interrupt':
      return handleInterrupt(host, record, cmd.requestId, cmd.execution)
    case 'detach':
      return handleDetach(host, record, cmd.requestId)
    case 'resolveRequest':
      return handleResolveRequest(host, record, cmd)
  }
}

function handleResume(
  host: CommandRouterHost,
  record: ClaudeSessionRecord,
  requestId: RequestId,
  adopt: boolean,
): CommandReceiptV1 {
  if (record.ownership === 'observed' && adopt) record.ownership = 'adopted'
  record.lifecycle = 'live'
  record.connectivity = host.connectivity
  host.emitObserved(record, 'native-event')
  host.emit({ kind: 'command.settled', requestId, outcome: 'completed', sessionRef: record.ref })
  return { requestId, status: 'accepted' }
}

function handleSend(
  host: CommandRouterHost,
  record: ClaudeSessionRecord,
  requestId: RequestId,
  content: string,
  toolAttachment?: ResolvedToolAttachmentV1,
): CommandReceiptV1 {
  if (!isNonEmptyString(content)) {
    return rejectReceipt(requestId, 'INVALID', 'send content must be a non-empty string.')
  }
  if (record.activity === 'running') {
    return rejectReceipt(requestId, 'CONFLICT', 'A turn is already running on this session.')
  }
  record.lifecycle = 'live'
  void host.dispatchTurn(record, requestId, content, undefined, toolAttachment)
  return { requestId, status: 'accepted' }
}

async function handleInterrupt(
  host: CommandRouterHost,
  record: ClaudeSessionRecord,
  requestId: RequestId,
  targetExecution?: ExecutionRef,
): Promise<CommandReceiptV1> {
  const activeExecution = record.execution
  const initPromise = record.activeTurnInitPromise
  if (!activeExecution || (!record.activeTurn && !initPromise)) {
    return rejectReceipt(requestId, 'UNAVAILABLE', 'No active Claude turn to interrupt.', {
      nativeId: record.ref.nativeId,
    })
  }
  if (targetExecution && targetExecution.nativeExecutionId !== activeExecution.nativeExecutionId) {
    return rejectReceipt(requestId, 'CONFLICT', 'Target execution is not the active Claude turn.', {
      nativeId: record.ref.nativeId,
    })
  }
  if (!record.activeTurnInitialized && initPromise) {
    const outcome = await awaitBoundedTurnInit(initPromise, host.initTimeoutMs)
    if (outcome === 'timeout') {
      return rejectReceipt(
        requestId,
        'UNAVAILABLE',
        'Timed out waiting for Claude SDK initialization before interrupt.',
        { nativeId: record.ref.nativeId },
      )
    }
    if (outcome !== 'ready') {
      return rejectReceipt(requestId, 'UNAVAILABLE', 'Active Claude turn ended before SDK initialization completed.', {
        nativeId: record.ref.nativeId,
      })
    }
  }
  const liveTurn = record.activeTurn
  if (!liveTurn || record.execution !== activeExecution || record.activeTurnInitPromise !== initPromise) {
    return rejectReceipt(requestId, 'UNAVAILABLE', 'Active Claude turn is no longer running.', {
      nativeId: record.ref.nativeId,
    })
  }
  try {
    await liveTurn.interrupt()
  } catch {
    return rejectReceipt(requestId, 'UNAVAILABLE', 'Failed to interrupt active Claude turn.', {
      nativeId: record.ref.nativeId,
    })
  }
  host.emit({ kind: 'command.settled', requestId, outcome: 'completed', sessionRef: record.ref })
  return { requestId, status: 'accepted' }
}

function awaitBoundedTurnInit(
  initPromise: Promise<boolean>,
  timeoutMs: number,
): Promise<'ready' | 'ended' | 'timeout'> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: 'ready' | 'ended' | 'timeout') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => finish('timeout'), Math.max(1, timeoutMs))
    timer.unref?.()
    initPromise.then(
      (initialized) => finish(initialized ? 'ready' : 'ended'),
      () => finish('ended'),
    )
  })
}

function handleDetach(
  host: CommandRouterHost,
  record: ClaudeSessionRecord,
  requestId: RequestId,
): CommandReceiptV1 {
  host.expireSessionRequests(record.ref.nativeId)
  const inFlightRequestId = record.activeRequestId
  const inFlightExecution = record.execution
  if (record.activeTurn) {
    record.activeTurn.close()
    record.activeTurn = null
  }
  record.activeTurnInitialized = false
  record.resolveActiveTurnInit?.(false)
  record.activeTurnInitPromise = null
  record.resolveActiveTurnInit = null
  record.execution = null
  record.activeRequestId = null
  record.activity = 'idle'
  record.lifecycle = 'cold'
  if (inFlightRequestId && inFlightExecution) {
    const abortErr = conductableError('UNAVAILABLE', 'Turn aborted because session was detached.', {
      nativeId: record.ref.nativeId,
    })
    host.emit({
      kind: 'turn.completed',
      sessionRef: record.ref,
      execution: inFlightExecution,
      outcome: 'interrupted',
      error: abortErr,
    })
    host.emit({
      kind: 'command.settled',
      requestId: inFlightRequestId,
      outcome: 'failed',
      execution: inFlightExecution,
      error: abortErr,
      sessionRef: record.ref,
    })
  }
  host.emitObserved(record, 'native-event')
  host.emit({ kind: 'command.settled', requestId, outcome: 'completed', sessionRef: record.ref })
  return { requestId, status: 'accepted' }
}

function handleResolveRequest(
  host: CommandRouterHost,
  record: ClaudeSessionRecord,
  cmd: Extract<RuntimeCommandV1, { readonly kind: 'resolveRequest' }>,
): CommandReceiptV1 {
  const res = host.gate.resolveLive(record.ref, cmd.nativeRequestId, cmd.actionDigest, cmd.generation, cmd.decision)
  if (!res.ok) return { requestId: cmd.requestId, status: 'rejected', error: res.error }
  host.emit({
    kind: 'request.closed',
    sessionRef: res.closed.sessionRef,
    nativeRequestId: res.closed.nativeRequestId,
    status: res.closed.status,
    requestGeneration: res.closed.requestGeneration,
  })
  host.emitObserved(record, 'native-event')
  host.emit({ kind: 'command.settled', requestId: cmd.requestId, outcome: 'completed', sessionRef: record.ref })
  return { requestId: cmd.requestId, status: 'accepted' }
}
