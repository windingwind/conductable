/**
 * Command execution handlers for `CodexRuntimeProvider`.
 *
 * Extracted from `codex-provider.ts` to keep both modules concise while enforcing strict
 * ownership, execution-target matching, attachment validation, generation/digest binding,
 * and `in-doubt` receipts on post-dispatch transport failures.
 */
import {
  conductableError,
  type CommandReceiptV1,
  type ConductableErrorV1,
  type RequestId,
} from '@conductable/api-v1/common'
import type {
  ExecutionRef,
  MessageAttachmentV1,
  ProviderDispatchOptionsV1,
  ProviderInstanceId,
  RuntimeCommandV1,
  RuntimeEventV1,
  SessionObservation,
} from '@conductable/api-v1/session'
import { isAmbiguousCodexError, mapCodexErrorToV1 } from '../domain/error-mapper.js'
import {
  mapDecisionToCodexResponse,
  type TrackedServerRequest,
} from '../domain/pending-requests.js'
import { buildToolAttachmentConfig, type TrackedSessionState } from '../domain/session-mapper.js'
import { CodexRpcError, type CodexAppServerClient } from '../infra/app-server-client.js'
import type { UserInput } from '../infra/protocol/v2/UserInput.js'
import type { UnconfirmedApprovalResolution } from './codex-reconcile.js'

/** Internal host callbacks supplied by `CodexRuntimeProvider` to command handlers. */
export interface CodexCommandContext {
  readonly providerInstanceId: ProviderInstanceId
  readonly generation: number
  readonly pendingRequests: Map<string, TrackedServerRequest>
  getSession(nativeId: string): TrackedSessionState | undefined
  onApprovalDispatched?(resolution: UnconfirmedApprovalResolution): void
  observe(
    session: TrackedSessionState,
    source: SessionObservation['source'],
    confidence: SessionObservation['confidence'],
  ): SessionObservation
  emit(partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }): void
  rejected(requestId: RequestId, error: ConductableErrorV1): CommandReceiptV1
}

function buildUserInputs(
  content: string,
  attachments?: readonly MessageAttachmentV1[],
): { ok: true; input: UserInput[] } | { ok: false; error: ConductableErrorV1 } {
  const input: UserInput[] = [{ type: 'text', text: content, text_elements: [] }]
  for (const att of attachments ?? []) {
    if (att.kind === 'text' && typeof att.content === 'string') {
      input.push({ type: 'text', text: att.content, text_elements: [] })
    } else if (att.kind === 'image' && typeof att.path === 'string' && att.path.length > 0) {
      input.push({ type: 'localImage', path: att.path })
    } else {
      return {
        ok: false,
        error: conductableError('UNSUPPORTED', `Unsupported attachment kind=${att.kind} for Codex send`),
      }
    }
  }
  return { ok: true, input }
}

function handleCommandError(
  ctx: CodexCommandContext,
  session: TrackedSessionState,
  requestId: RequestId,
  operation: string,
  err: unknown,
): CommandReceiptV1 {
  const error = mapCodexErrorToV1(err, operation)
  const ambiguous = isAmbiguousCodexError(err)
  ctx.emit({
    kind: 'command.settled',
    sessionRef: session.ref,
    requestId,
    outcome: ambiguous ? 'in-doubt' : 'failed',
    error,
  })
  return { requestId, status: ambiguous ? 'in-doubt' : 'rejected', error }
}

function matchesExecutionTarget(
  providerInstanceId: ProviderInstanceId,
  active: ExecutionRef,
  requested: ExecutionRef,
): boolean {
  if (requested.providerInstanceId !== providerInstanceId) return false
  if (requested.generation !== active.generation) return false
  if (requested.nativeExecutionId !== active.nativeExecutionId) return false
  if (requested.turnId !== undefined && requested.turnId !== active.turnId) return false
  return true
}

/** Dispatches a validated `RuntimeCommandV1` against a connected Codex App Server client. */
export async function executeCodexCommand(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  cmd: RuntimeCommandV1,
  options?: ProviderDispatchOptionsV1,
): Promise<CommandReceiptV1> {
  switch (cmd.kind) {
    case 'resume':
      return executeResume(ctx, client, session, cmd.requestId, cmd.adopt === true, options)
    case 'send':
      return executeSend(ctx, client, session, cmd.requestId, cmd.content, cmd.attachments)
    case 'steer':
      return executeSteer(ctx, client, session, cmd.requestId, cmd.content)
    case 'interrupt':
      return executeInterrupt(ctx, client, session, cmd.requestId, cmd.execution)
    case 'detach':
      return executeDetach(ctx, client, session, cmd.requestId)
    case 'resolveRequest':
      return executeResolveRequest(ctx, client, session, cmd)
  }
}

async function executeResume(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  requestId: RequestId,
  adopt: boolean,
  options?: ProviderDispatchOptionsV1,
): Promise<CommandReceiptV1> {
  let config: { [key in string]?: import('../infra/protocol/serde_json/JsonValue.js').JsonValue } | undefined
  if (options?.toolAttachment) {
    const built = buildToolAttachmentConfig(options.toolAttachment)
    if (!built.ok) return ctx.rejected(requestId, built.error)
    config = built.config
  }
  try {
    await client.threadResume({
      threadId: session.ref.nativeId,
      ...(config ? { config } : {}),
    })
  } catch (err) {
    return handleCommandError(ctx, session, requestId, 'resume', err)
  }
  session.lifecycle = 'live'
  session.nativeState = 'created'
  if (adopt && session.ownership === 'observed') session.ownership = 'adopted'
  ctx.emit({
    kind: 'session.observed',
    sessionRef: session.ref,
    observation: ctx.observe(session, 'native-event', 'authoritative'),
  })
  ctx.emit({ kind: 'command.settled', sessionRef: session.ref, requestId, outcome: 'completed' })
  return { requestId, status: 'accepted' }
}

async function executeSend(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  requestId: RequestId,
  content: string,
  attachments?: readonly MessageAttachmentV1[],
): Promise<CommandReceiptV1> {
  const built = buildUserInputs(content, attachments)
  if (!built.ok) return ctx.rejected(requestId, built.error)

  let started
  try {
    started = await client.turnStart({ threadId: session.ref.nativeId, input: built.input })
  } catch (err) {
    return handleCommandError(ctx, session, requestId, 'send', err)
  }
  session.activity = 'running'
  session.execution = {
    providerInstanceId: ctx.providerInstanceId,
    nativeExecutionId: started.turn.id,
    turnId: started.turn.id,
    generation: ctx.generation,
  }
  ctx.emit({
    kind: 'session.observed',
    sessionRef: session.ref,
    observation: ctx.observe(session, 'native-event', 'authoritative'),
  })
  ctx.emit({
    kind: 'command.settled',
    sessionRef: session.ref,
    requestId,
    outcome: 'completed',
    execution: session.execution,
  })
  return { requestId, status: 'accepted' }
}

async function executeSteer(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  requestId: RequestId,
  content: string,
): Promise<CommandReceiptV1> {
  const turnId = session.execution?.turnId
  if (!turnId || session.activity !== 'running') {
    return ctx.rejected(requestId, conductableError('UNAVAILABLE', 'No active turn to steer'))
  }
  try {
    await client.turnSteer({
      threadId: session.ref.nativeId,
      expectedTurnId: turnId,
      input: [{ type: 'text', text: content, text_elements: [] }],
    })
  } catch (err) {
    return handleCommandError(ctx, session, requestId, 'steer', err)
  }
  ctx.emit({ kind: 'command.settled', sessionRef: session.ref, requestId, outcome: 'completed' })
  return { requestId, status: 'accepted' }
}

const INTERRUPT_PRE_ACTIVATION_BACKOFF_MS = [25, 50, 100, 200] as const

function isPreActivationInterruptError(err: unknown): boolean {
  return (
    err instanceof CodexRpcError &&
    err.code === -32600 &&
    /no active turn to interrupt/i.test(err.message)
  )
}

async function sendTurnInterruptWithRetry(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  nativeId: string,
  turnId: string,
): Promise<void> {
  const isTurnStillActive = (): boolean => {
    const current = ctx.getSession(nativeId)
    return current?.activity === 'running' && current.execution?.turnId === turnId
  }
  // Codex App Server can return turn/start before emitting turn/started (~5-15ms window).
  for (let attempt = 0; ; attempt += 1) {
    try {
      await client.turnInterrupt({ threadId: nativeId, turnId })
      return
    } catch (err) {
      const delayMs = INTERRUPT_PRE_ACTIVATION_BACKOFF_MS[attempt]
      if (!isPreActivationInterruptError(err) || delayMs === undefined || !isTurnStillActive()) {
        throw err
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      if (!isTurnStillActive()) throw err
    }
  }
}

async function executeInterrupt(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  requestId: RequestId,
  requestedExecution?: ExecutionRef,
): Promise<CommandReceiptV1> {
  const active = session.execution
  const turnId = active?.turnId
  if (!active || !turnId || session.activity !== 'running') {
    return ctx.rejected(requestId, conductableError('UNAVAILABLE', 'No active turn to interrupt'))
  }
  if (requestedExecution && !matchesExecutionTarget(ctx.providerInstanceId, active, requestedExecution)) {
    return ctx.rejected(
      requestId,
      conductableError('CONFLICT', 'Interrupt execution target does not match active turn'),
    )
  }
  try {
    await sendTurnInterruptWithRetry(ctx, client, session.ref.nativeId, turnId)
  } catch (err) {
    return handleCommandError(ctx, session, requestId, 'interrupt', err)
  }
  ctx.emit({ kind: 'command.settled', sessionRef: session.ref, requestId, outcome: 'completed' })
  return { requestId, status: 'accepted' }
}

async function executeDetach(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  requestId: RequestId,
): Promise<CommandReceiptV1> {
  try {
    await client.request('thread/unsubscribe', { threadId: session.ref.nativeId })
  } catch {
    // Unsubscribe is best-effort when the thread is already cold.
  }
  session.lifecycle = 'cold'
  session.activity = 'idle'
  delete session.execution
  ctx.emit({
    kind: 'session.observed',
    sessionRef: session.ref,
    observation: ctx.observe(session, 'native-event', 'authoritative'),
  })
  ctx.emit({ kind: 'command.settled', sessionRef: session.ref, requestId, outcome: 'completed' })
  return { requestId, status: 'accepted' }
}

function executeResolveRequest(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  cmd: Extract<RuntimeCommandV1, { kind: 'resolveRequest' }>,
): CommandReceiptV1 {
  const tracked = ctx.pendingRequests.get(cmd.nativeRequestId)
  if (!tracked || tracked.pending.sessionRef.nativeId !== session.ref.nativeId) {
    return ctx.rejected(
      cmd.requestId,
      conductableError('EXPIRED', `Pending request ${cmd.nativeRequestId} is not active`),
    )
  }
  if (cmd.generation !== tracked.pending.generation) {
    const code = cmd.generation < tracked.pending.generation ? 'EXPIRED' : 'CONFLICT'
    return ctx.rejected(
      cmd.requestId,
      conductableError(code, `Generation mismatch for request ${cmd.nativeRequestId}`),
    )
  }
  if (cmd.actionDigest !== tracked.pending.actionDigest) {
    return ctx.rejected(
      cmd.requestId,
      conductableError('CONFLICT', `Action digest mismatch for request ${cmd.nativeRequestId}`),
    )
  }

  const mapped = mapDecisionToCodexResponse(tracked, cmd.decision)
  if (!mapped.ok) return ctx.rejected(cmd.requestId, mapped.error)

  try {
    client.respondToServerRequest(tracked.wireId, tracked.pending.generation, mapped.response)
  } catch (err) {
    return handleCommandError(ctx, session, cmd.requestId, 'resolveRequest', err)
  }

  // Only remove pending and record unconfirmed resolution after wire dispatch succeeds.
  // Terminal request.closed / command.settled is emitted once on native confirmation or restart reconcile.
  ctx.pendingRequests.delete(cmd.nativeRequestId)
  ctx.onApprovalDispatched?.({
    requestId: cmd.requestId,
    tracked,
    decision: cmd.decision,
  })
  return { requestId: cmd.requestId, status: 'accepted' }
}
