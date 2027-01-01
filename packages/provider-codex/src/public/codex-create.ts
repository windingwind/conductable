/**
 * Managed Codex session creation helper (`thread/start` + optional `initialPrompt` turn).
 *
 * Split into focused helpers (CODE_STYLE §3) while guaranteeing `sessionRef` retention,
 * safe v1 error mapping without raw RPC text, and stable partial-failure / `in-doubt` receipts.
 */
import type { CommandReceiptV1, IsoTimestamp, RequestId } from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  makeSessionRef,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type ProviderDispatchOptionsV1,
  type ProviderInstanceId,
  type RuntimeEventV1,
  type SessionObservation,
} from '@conductable/api-v1/session'
import { isAmbiguousCodexError, mapCodexErrorToV1 } from '../domain/error-mapper.js'
import { buildToolAttachmentConfig, type TrackedSessionState } from '../domain/session-mapper.js'
import type { CodexAppServerClient } from '../infra/app-server-client.js'

/** Internal callbacks passed from `CodexRuntimeProvider` into `executeCreateSession`. */
export interface CodexCreateContext {
  readonly providerInstanceId: ProviderInstanceId
  readonly generation: number
  readonly defaultCwd: string | undefined
  readonly sessions: Map<string, TrackedSessionState>
  readonly now: () => IsoTimestamp
  recordCreateCorrelation(requestId: RequestId, receipt: CommandReceiptV1<CreateSessionReceiptDataV1>): void
  observe(
    session: TrackedSessionState,
    source: SessionObservation['source'],
    confidence: SessionObservation['confidence'],
  ): SessionObservation
  emit(partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }): void
}

function finalizeCreateFailure(
  ctx: CodexCreateContext,
  requestId: CreateSessionInputV1['requestId'],
  err: unknown,
  state?: TrackedSessionState,
): CommandReceiptV1<CreateSessionReceiptDataV1> {
  const ambiguous = isAmbiguousCodexError(err)
  const error = mapCodexErrorToV1(err, state ? 'initialPrompt' : 'create')
  const status = ambiguous ? 'in-doubt' : 'rejected'
  const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
    requestId,
    status,
    error,
    ...(state ? { data: { sessionRef: state.ref, nativeState: 'created' as const } } : {}),
  }
  if (state || ambiguous) ctx.recordCreateCorrelation(requestId, receipt)
  if (state) {
    ctx.emit({ kind: 'session.observed', sessionRef: state.ref, observation: ctx.observe(state, 'native-event', 'authoritative') })
  }
  ctx.emit({
    kind: 'command.settled',
    ...(state ? { sessionRef: state.ref } : {}),
    requestId,
    outcome: ambiguous ? 'in-doubt' : 'failed',
    error,
  })
  return receipt
}

async function dispatchInitialPrompt(
  ctx: CodexCreateContext,
  client: CodexAppServerClient,
  state: TrackedSessionState,
  prompt: string,
): Promise<void> {
  const turn = await client.turnStart({
    threadId: state.ref.nativeId,
    input: [{ type: 'text', text: prompt, text_elements: [] }],
  })
  state.activity = 'running'
  state.execution = {
    providerInstanceId: ctx.providerInstanceId,
    nativeExecutionId: turn.turn.id,
    turnId: turn.turn.id,
    generation: ctx.generation,
  }
}

/** Creates a managed Codex thread, optionally attaches MCP tools and dispatches `initialPrompt`. */
export async function executeCreateSession(
  ctx: CodexCreateContext,
  client: CodexAppServerClient,
  input: CreateSessionInputV1,
  options?: ProviderDispatchOptionsV1,
): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
  let config: { [key in string]?: import('../infra/protocol/serde_json/JsonValue.js').JsonValue } | undefined
  if (options?.toolAttachment) {
    const built = buildToolAttachmentConfig(options.toolAttachment)
    if (!built.ok) return { requestId: input.requestId, status: 'rejected', error: built.error }
    config = built.config
  }

  let started
  try {
    started = await client.threadStart({
      cwd: input.workspace?.rootPath ?? ctx.defaultCwd ?? null,
      ...(config ? { config } : {}),
    })
  } catch (err) {
    return finalizeCreateFailure(ctx, input.requestId, err)
  }

  const nativeId = asNativeSessionId(started.thread.id)
  const ref = makeSessionRef(ctx.providerInstanceId, nativeId)
  const state: TrackedSessionState = {
    ref,
    lifecycle: 'live',
    ownership: 'managed',
    activity: 'idle',
    nativeState: 'created',
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
  }
  ctx.sessions.set(nativeId, state)

  if (input.initialPrompt !== undefined && input.initialPrompt.length > 0) {
    try {
      await dispatchInitialPrompt(ctx, client, state, input.initialPrompt)
    } catch (err) {
      return finalizeCreateFailure(ctx, input.requestId, err, state)
    }
  }

  const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
    requestId: input.requestId,
    status: 'accepted',
    data: {
      sessionRef: ref,
      nativeState: 'created',
      ...(state.execution ? { execution: state.execution } : {}),
    },
  }
  ctx.recordCreateCorrelation(input.requestId, receipt)
  ctx.emit({ kind: 'session.observed', sessionRef: ref, observation: ctx.observe(state, 'native-event', 'authoritative') })
  ctx.emit({
    kind: 'command.settled',
    sessionRef: ref,
    requestId: input.requestId,
    outcome: 'completed',
    ...(state.execution ? { execution: state.execution } : {}),
  })
  return receipt
}
