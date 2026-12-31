/**
 * Managed Codex session creation helper (`thread/start` + optional `initialPrompt` turn).
 *
 * Extracted from `codex-provider.ts` to keep provider orchestration concise while guaranteeing
 * `sessionRef` retention and stable `in-doubt` receipts on post-dispatch transport failures.
 */
import {
  conductableError,
  type CommandReceiptV1,
  type IsoTimestamp,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  makeSessionRef,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type ProviderInstanceId,
  type RuntimeEventV1,
  type SessionObservation,
} from '@conductable/api-v1/session'
import type { TrackedSessionState } from '../domain/session-mapper.js'
import { CodexClientError, CodexRpcError, type CodexAppServerClient } from '../infra/app-server-client.js'

/** Internal callbacks passed from `CodexRuntimeProvider` into `executeCreateSession`. */
export interface CodexCreateContext {
  readonly providerInstanceId: ProviderInstanceId
  readonly generation: number
  readonly defaultCwd: string | undefined
  readonly sessions: Map<string, TrackedSessionState>
  readonly createReceipts: Map<string, CommandReceiptV1<CreateSessionReceiptDataV1>>
  readonly now: () => IsoTimestamp
  observe(
    session: TrackedSessionState,
    source: SessionObservation['source'],
    confidence: SessionObservation['confidence'],
  ): SessionObservation
  emit(partial: { readonly kind: RuntimeEventV1['kind']; readonly [key: string]: unknown }): void
}

function isTransportFailure(err: unknown): boolean {
  return err instanceof CodexClientError && (err.code === 'CLOSED' || err.code === 'WRITE_FAILED')
}

/** Creates a managed Codex thread, optionally dispatches `initialPrompt`, and caches the receipt. */
export async function executeCreateSession(
  ctx: CodexCreateContext,
  client: CodexAppServerClient,
  input: CreateSessionInputV1,
): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
  let started
  try {
    started = await client.threadStart({ cwd: input.workspace?.rootPath ?? ctx.defaultCwd ?? null })
  } catch (err) {
    if (isTransportFailure(err)) {
      const error = conductableError('IN_DOUBT', 'Transport closed before thread/start completed')
      const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
        requestId: input.requestId,
        status: 'in-doubt',
        error,
      }
      ctx.createReceipts.set(input.requestId, receipt)
      ctx.emit({ kind: 'command.settled', requestId: input.requestId, outcome: 'in-doubt', error })
      return receipt
    }
    throw err
  }

  const nativeId = asNativeSessionId(started.thread.id)
  const ref = makeSessionRef(ctx.providerInstanceId, nativeId)
  const state: TrackedSessionState = {
    ref,
    lifecycle: 'live',
    ownership: 'managed',
    activity: 'idle',
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
  }
  ctx.sessions.set(nativeId, state)

  if (input.initialPrompt !== undefined && input.initialPrompt.length > 0) {
    try {
      const turn = await client.turnStart({
        threadId: nativeId,
        input: [{ type: 'text', text: input.initialPrompt, text_elements: [] }],
      })
      state.activity = 'running'
      state.execution = {
        providerInstanceId: ctx.providerInstanceId,
        nativeExecutionId: turn.turn.id,
        turnId: turn.turn.id,
        generation: ctx.generation,
      }
      } catch (err) {
        if (isTransportFailure(err)) {
          const error = conductableError(
            'IN_DOUBT',
            'Thread created, but transport closed before initialPrompt turn/start acknowledged',
          )
          const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
            requestId: input.requestId,
            status: 'in-doubt',
            error,
            data: { sessionRef: ref },
          }
          ctx.createReceipts.set(input.requestId, receipt)
          ctx.emit({ kind: 'session.observed', sessionRef: ref, observation: ctx.observe(state, 'native-event', 'authoritative') })
          ctx.emit({ kind: 'command.settled', sessionRef: ref, requestId: input.requestId, outcome: 'in-doubt', error })
          return receipt
        }
        // Definitive turn/start rejection after thread/start succeeded: retain sessionRef and cache
        // a stable partial-failure receipt so duplicate create(requestId) never creates another thread.
        const errorCode = err instanceof CodexRpcError && err.code === -32602 ? 'INVALID' : 'UNAVAILABLE'
        const error = conductableError(
          errorCode,
          'Thread created, but Codex rejected initialPrompt turn/start',
          err instanceof CodexRpcError ? { rpcCode: err.code } : undefined,
        )
        const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
          requestId: input.requestId,
          status: 'rejected',
          error,
          data: { sessionRef: ref },
        }
        ctx.createReceipts.set(input.requestId, receipt)
        ctx.emit({ kind: 'session.observed', sessionRef: ref, observation: ctx.observe(state, 'native-event', 'authoritative') })
        ctx.emit({ kind: 'command.settled', sessionRef: ref, requestId: input.requestId, outcome: 'failed', error })
        return receipt
      }
  }

  const receipt: CommandReceiptV1<CreateSessionReceiptDataV1> = {
    requestId: input.requestId,
    status: 'accepted',
    data: state.execution ? { sessionRef: ref, execution: state.execution } : { sessionRef: ref },
  }
  ctx.createReceipts.set(input.requestId, receipt)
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
