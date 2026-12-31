/**
 * Command execution handlers for `CodexRuntimeProvider`.
 *
 * Extracted from `codex-provider.ts` to keep both modules concise and focused on a single
 * responsibility while preserving strict ownership, generation, and action-digest checks.
 */
import {
  conductableError,
  type CommandReceiptV1,
  type ConductableErrorV1,
  type RequestId,
} from '@conductable/api-v1/common'
import type {
  ProviderInstanceId,
  RuntimeCommandV1,
  RuntimeEventV1,
  SessionObservation,
} from '@conductable/api-v1/session'
import {
  mapDecisionToCodexResponse,
  type TrackedServerRequest,
} from '../domain/pending-requests.js'
import type { TrackedSessionState } from '../domain/session-mapper.js'
import type { CodexAppServerClient } from '../infra/app-server-client.js'

/** Internal host callbacks supplied by `CodexRuntimeProvider` to command handlers. */
export interface CodexCommandContext {
  readonly providerInstanceId: ProviderInstanceId
  readonly generation: number
  readonly pendingRequests: Map<string, TrackedServerRequest>
  observe(
    session: TrackedSessionState,
    source: SessionObservation['source'],
    confidence: SessionObservation['confidence'],
  ): SessionObservation
  emit(partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }): void
  rejected(requestId: RequestId, error: ConductableErrorV1): CommandReceiptV1
}

/** Dispatches a validated `RuntimeCommandV1` against a connected Codex App Server client. */
export async function executeCodexCommand(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  cmd: RuntimeCommandV1,
): Promise<CommandReceiptV1> {
  switch (cmd.kind) {
    case 'resume':
      return executeResume(ctx, client, session, cmd.requestId, cmd.adopt === true)
    case 'send':
      return executeSend(ctx, client, session, cmd.requestId, cmd.content)
    case 'steer':
      return executeSteer(ctx, client, session, cmd.requestId, cmd.content)
    case 'interrupt':
      return executeInterrupt(ctx, client, session, cmd.requestId)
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
): Promise<CommandReceiptV1> {
  await client.threadResume({ threadId: session.ref.nativeId })
  session.lifecycle = 'live'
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
): Promise<CommandReceiptV1> {
  const started = await client.turnStart({
    threadId: session.ref.nativeId,
    input: [{ type: 'text', text: content, text_elements: [] }],
  })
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
  await client.turnSteer({
    threadId: session.ref.nativeId,
    expectedTurnId: turnId,
    input: [{ type: 'text', text: content, text_elements: [] }],
  })
  ctx.emit({ kind: 'command.settled', sessionRef: session.ref, requestId, outcome: 'completed' })
  return { requestId, status: 'accepted' }
}

async function executeInterrupt(
  ctx: CodexCommandContext,
  client: CodexAppServerClient,
  session: TrackedSessionState,
  requestId: RequestId,
): Promise<CommandReceiptV1> {
  const turnId = session.execution?.turnId
  if (!turnId || session.activity !== 'running') {
    return ctx.rejected(requestId, conductableError('UNAVAILABLE', 'No active turn to interrupt'))
  }
  await client.turnInterrupt({ threadId: session.ref.nativeId, turnId })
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

  const wireResponse = mapDecisionToCodexResponse(tracked.method, cmd.decision)
  client.respondToServerRequest(tracked.wireId, tracked.pending.generation, wireResponse)
  ctx.pendingRequests.delete(cmd.nativeRequestId)

  ctx.emit({
    kind: 'request.closed',
    sessionRef: session.ref,
    nativeRequestId: cmd.nativeRequestId,
    status: 'resolved',
    requestGeneration: tracked.pending.generation,
  })
  ctx.emit({ kind: 'command.settled', sessionRef: session.ref, requestId: cmd.requestId, outcome: 'completed' })
  return { requestId: cmd.requestId, status: 'accepted' }
}
