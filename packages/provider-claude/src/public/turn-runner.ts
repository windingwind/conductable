/**
 * Executes a single Claude Code turn against `ClaudeRuntimeTransport` with strict generation and
 * current-execution fencing, `try/finally` startup protection, and `in-doubt` missing-result handling.
 */
import { conductableError, nowIsoTimestamp, type RequestId } from '@conductable/api-v1/common'
import type {
  ExecutionRef,
  ObservationSource,
  ProviderInstanceId,
  ResolvedToolAttachmentV1,
  RuntimeEventV1,
} from '@conductable/api-v1/session'
import type { PendingRequestGate } from '../domain/pending-requests.js'
import type { ClaudeSessionRecord } from '../domain/session-store.js'
import type {
  ClaudeLogger,
  ClaudeRuntimeTransport,
  ClaudeStreamEvent,
  ClaudeTurnHandle,
} from '../domain/types.js'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** Typed internal error thrown when SDK `init.session_id` disagrees with the pinned native UUID. */
class SdkSessionIdentityError extends Error {
  readonly code = 'CONFLICT'
  constructor(expectedNativeId: string) {
    super(`SDK init session_id mismatch for ${expectedNativeId}`)
    this.name = 'SdkSessionIdentityError'
  }
}

/** Event payload without envelope fields (filled by `ClaudeRuntimeProvider`). */
export type ProviderEventPayload = DistributiveOmit<
  RuntimeEventV1,
  'providerInstanceId' | 'generation' | 'sequence' | 'occurredAt' | 'source' | 'confidence'
>

/** Callbacks provided by `ClaudeRuntimeProvider` to `runClaudeTurn`. */
export interface TurnRunnerHost {
  readonly providerInstanceId: ProviderInstanceId
  readonly generation: number
  readonly transport: ClaudeRuntimeTransport
  readonly gate: PendingRequestGate
  readonly logger: ClaudeLogger
  isCurrentTurn(record: ClaudeSessionRecord, generation: number, execution: ExecutionRef): boolean
  emit(payload: ProviderEventPayload, source?: ObservationSource): void
  emitObserved(record: ClaudeSessionRecord, source: ObservationSource): void
  expireSessionRequests(nativeId: string): void
  onInitConfirmed?(record: ClaudeSessionRecord): void
}

/** Runs one managed Claude turn with strict generation fencing and safe `try/finally` cleanup. */
export async function runClaudeTurn(
  host: TurnRunnerHost,
  record: ClaudeSessionRecord,
  requestId: RequestId,
  prompt: string,
  toolAttachment?: ResolvedToolAttachmentV1,
  requireInit = false,
): Promise<void> {
  const turnGen = host.generation
  let handle: ClaudeTurnHandle | null = null
  let sawMatchingInit = false
  let initSettled = false
  let resolveInit!: (initialized: boolean) => void
  const initPromise = new Promise<boolean>((resolve) => {
    resolveInit = (initialized: boolean) => {
      if (initSettled) return
      initSettled = true
      if (record.resolveActiveTurnInit === resolveInit) {
        record.resolveActiveTurnInit = null
      }
      resolve(initialized)
    }
  })
  // Install the init gate BEFORE beginTurnExecution publishes `session.observed (running)` so
  // synchronous subscriber-triggered interrupts wait for matching SDK init instead of failing.
  record.activeTurnInitialized = false
  record.activeTurnInitPromise = initPromise
  record.resolveActiveTurnInit = resolveInit

  const execution = beginTurnExecution(host, record, turnGen, requestId, prompt)
  const isCurrent = () => host.isCurrentTurn(record, turnGen, execution)
  if (!isCurrent()) {
    resolveInit(false)
    return
  }

  try {
    handle = startTransportTurn(host, record, turnGen, execution, prompt, toolAttachment)
    record.activeTurn = handle
    let outcome: 'completed' | 'failed' | 'interrupted' = 'completed'
    let sawTerminalResult = false

    for await (const event of handle.events) {
      if (!isCurrent()) return
      if (event.kind === 'result') sawTerminalResult = true
      outcome = applyStreamEvent(host, record, turnGen, execution, event, outcome)
      if (event.kind === 'init') {
        sawMatchingInit = true
        record.activeTurnInitialized = true
        resolveInit(true)
      }
    }
    if (!claimTurnSettlement(host, record, turnGen, execution, requestId, handle)) return
    settleTurnStreamEnd(
      host,
      record,
      execution,
      requestId,
      sawTerminalResult,
      !requireInit || sawMatchingInit,
      outcome,
    )
    host.emitObserved(record, 'native-event')
  } catch (err) {
    if (!claimTurnSettlement(host, record, turnGen, execution, requestId, handle)) return
    handleTurnFailure(host, record, execution, requestId, !requireInit || sawMatchingInit, err)
    host.emitObserved(record, 'native-event')
  } finally {
    resolveInit(false)
    handle?.close()
    if (isCurrent()) {
      clearTurnState(record, execution, requestId, handle)
      host.emitObserved(record, 'native-event')
    }
  }
}

/** Atomically clears active turn state before publishing completion callbacks (M12 reentrant detach). */
function claimTurnSettlement(
  host: TurnRunnerHost,
  record: ClaudeSessionRecord,
  turnGen: number,
  execution: ExecutionRef,
  requestId: RequestId,
  handle: ClaudeTurnHandle | null,
): boolean {
  if (!host.isCurrentTurn(record, turnGen, execution)) return false
  clearTurnState(record, execution, requestId, handle)
  return true
}

function clearTurnState(
  record: ClaudeSessionRecord,
  execution: ExecutionRef,
  requestId: RequestId,
  handle: ClaudeTurnHandle | null,
): void {
  if (record.activeTurn === handle) {
    record.activeTurn = null
    record.activeTurnInitialized = false
    record.resolveActiveTurnInit?.(false)
    record.activeTurnInitPromise = null
    record.resolveActiveTurnInit = null
  }
  if (record.execution === execution) record.execution = null
  if (record.activeRequestId === requestId) record.activeRequestId = null
  record.activity = 'idle'
}

function beginTurnExecution(
  host: TurnRunnerHost,
  record: ClaudeSessionRecord,
  turnGen: number,
  requestId: RequestId,
  prompt: string,
): ExecutionRef {
  record.turnCounter += 1
  const execution: ExecutionRef = {
    providerInstanceId: host.providerInstanceId,
    nativeExecutionId: `${record.ref.nativeId}:turn-${record.turnCounter}`,
    turnId: `turn-${record.turnCounter}`,
    generation: turnGen,
  }
  record.execution = execution
  record.activeRequestId = requestId
  record.activity = 'running'
  record.localHistory.push({
    id: `${execution.nativeExecutionId}:user`,
    role: 'user',
    content: prompt,
    createdAt: nowIsoTimestamp(),
    ...(execution.turnId ? { turnId: execution.turnId } : {}),
  })
  host.emitObserved(record, 'native-event')
  return execution
}

function startTransportTurn(
  host: TurnRunnerHost,
  record: ClaudeSessionRecord,
  turnGen: number,
  execution: ExecutionRef,
  prompt: string,
  toolAttachment?: ResolvedToolAttachmentV1,
): ClaudeTurnHandle {
  const identityParam = record.hasInitializedSdk
    ? { resumeNativeId: record.ref.nativeId }
    : { sessionId: record.ref.nativeId }
  return host.transport.startTurn({
    prompt,
    cwd: record.workspace.rootPath,
    ...identityParam,
    ...(toolAttachment ? { toolAttachment } : {}),
    onPermissionRequest: async (permPrompt) => {
      if (!host.isCurrentTurn(record, turnGen, execution)) {
        return { kind: 'deny', message: 'Turn is no longer active in current provider generation.' }
      }
      let opened: Awaited<ReturnType<typeof host.gate.openLive>>
      try {
        opened = await host.gate.openLive(record.ref, permPrompt, turnGen, () =>
          host.isCurrentTurn(record, turnGen, execution),
        )
      } catch (err) {
        host.logger.warn('claude-provider rejected non-canonicalizable tool permission input', {
          nativeId: record.ref.nativeId,
          toolName: permPrompt.toolName,
          error: err instanceof Error ? err.message : String(err),
        })
        return { kind: 'deny', message: 'Tool permission input could not be canonicalized for approval binding.' }
      }
      if (!opened) {
        return {
          kind: 'deny',
          message: permPrompt.signal.aborted
            ? 'Request aborted before resolution.'
            : 'Turn is no longer active in current provider generation.',
        }
      }
      host.emit({ kind: 'request.opened', request: opened.request, sessionRef: record.ref })
      host.emitObserved(record, 'native-event')
      return opened.promise
    },
  })
}

function applyStreamEvent(
  host: TurnRunnerHost,
  record: ClaudeSessionRecord,
  turnGen: number,
  execution: ExecutionRef,
  event: ClaudeStreamEvent,
  currentOutcome: 'completed' | 'failed' | 'interrupted',
): 'completed' | 'failed' | 'interrupted' {
  switch (event.kind) {
    case 'init':
      if (event.nativeSessionId !== record.ref.nativeId) {
        throw new SdkSessionIdentityError(record.ref.nativeId)
      }
      record.hasInitializedSdk = true
      host.onInitConfirmed?.(record)
      return currentOutcome
    case 'assistant_text':
      record.localHistory.push({
        id: `${execution.nativeExecutionId}:assistant:${record.localHistory.length}`,
        role: 'assistant',
        content: event.text,
        createdAt: nowIsoTimestamp(),
        ...(execution.turnId ? { turnId: execution.turnId } : {}),
      })
      return currentOutcome
    case 'deferred_tool_use':
      // Durable cross-process deferred approval store is Wave 2; expire explicitly in M2.
      host.logger.warn('claude-provider expiring unsupported deferred tool use', {
        nativeId: record.ref.nativeId,
        toolUseId: event.toolUseId,
      })
      host.emit({
        kind: 'request.closed',
        sessionRef: record.ref,
        nativeRequestId: event.toolUseId,
        status: 'expired',
        requestGeneration: turnGen,
      })
      return currentOutcome
    case 'hook_observation':
      // Hooks are labelled observations only; never infer authorization from them.
      host.emitObserved(record, 'hook')
      return currentOutcome
    case 'result':
      if (
        event.stopReason === 'interrupted' ||
        event.terminalReason === 'aborted_streaming' ||
        event.terminalReason === 'aborted_tools'
      ) {
        return 'interrupted'
      }
      if (event.isError) return 'failed'
      return 'completed'
  }
}

function settleTurnStreamEnd(
  host: TurnRunnerHost,
  record: ClaudeSessionRecord,
  execution: ExecutionRef,
  requestId: RequestId,
  sawTerminalResult: boolean,
  initSatisfied: boolean,
  outcome: 'completed' | 'failed' | 'interrupted',
): void {
  if (!sawTerminalResult || !initSatisfied) {
    const message = !sawTerminalResult
      ? 'Claude turn stream ended without a terminal result.'
      : 'Claude create stream ended without matching SDK init confirmation.'
    const error = conductableError('IN_DOUBT', message, {
      nativeId: record.ref.nativeId,
    })
    host.emit({ kind: 'turn.completed', sessionRef: record.ref, execution, outcome: 'unknown', error })
    host.emit({ kind: 'command.settled', requestId, outcome: 'in-doubt', execution, error, sessionRef: record.ref })
    return
  }
  host.emit({ kind: 'turn.completed', sessionRef: record.ref, execution, outcome })
  host.emit({
    kind: 'command.settled',
    requestId,
    outcome: outcome === 'failed' ? 'failed' : 'completed',
    execution,
    sessionRef: record.ref,
  })
}

function handleTurnFailure(
  host: TurnRunnerHost,
  record: ClaudeSessionRecord,
  execution: ExecutionRef,
  requestId: RequestId,
  initSatisfied: boolean,
  err: unknown,
): void {
  host.expireSessionRequests(record.ref.nativeId)
  if (err instanceof Error && err.name === 'AbortError' && initSatisfied) {
    host.emit({ kind: 'turn.completed', sessionRef: record.ref, execution, outcome: 'interrupted' })
    host.emit({ kind: 'command.settled', requestId, outcome: 'completed', execution, sessionRef: record.ref })
    return
  }
  host.logger.warn('claude-provider turn failed', {
    nativeId: record.ref.nativeId,
    reason: err instanceof Error ? err.name : 'unknown',
  })
  const error = !initSatisfied
    ? conductableError('IN_DOUBT', 'Claude create aborted before matching SDK init confirmation.', {
        nativeId: record.ref.nativeId,
      })
    : conductableError('UNAVAILABLE', 'Claude turn terminated unexpectedly.', {
        nativeId: record.ref.nativeId,
      })
  host.emit({ kind: 'turn.completed', sessionRef: record.ref, execution, outcome: 'failed', error })
  host.emit({ kind: 'command.settled', requestId, outcome: 'in-doubt', execution, error, sessionRef: record.ref })
}

/** Waits up to `timeoutMs` for SDK `init` confirmation while the turn stream runs independently. */
export async function awaitBoundedInit(
  timeoutMs: number,
  startTurn: (onInit: () => void) => Promise<void>,
): Promise<'confirmed' | 'ended' | 'timeout'> {
  let resolveGate: ((status: 'confirmed' | 'ended' | 'timeout') => void) | null = null
  const gate = new Promise<'confirmed' | 'ended' | 'timeout'>((resolve) => {
    resolveGate = resolve
  })
  const signal = (status: 'confirmed' | 'ended' | 'timeout') => {
    if (!resolveGate) return
    const fn = resolveGate
    resolveGate = null
    fn(status)
  }
  const timer = setTimeout(() => signal('timeout'), timeoutMs)
  void startTurn(() => signal('confirmed')).finally(() => signal('ended'))
  const result = await gate
  clearTimeout(timer)
  return result
}
