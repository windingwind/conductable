/**
 * Maps Codex App Server server-initiated requests to normalized `PendingRequest` DTOs
 * and translates `RequestDecisionV1` resolutions back into wire-level Codex responses.
 *
 * Uses lossless JSON encoding for wire RequestIds so numeric `42` and string `"42"`
 * never alias, and binds digests to the connection incarnation so reloads cannot replay.
 */
import { createHash } from 'node:crypto'
import {
  canonicalJson,
  conductableError,
  type ConductableErrorV1,
  type IsoTimestamp,
  type JsonValue,
} from '@conductable/api-v1/common'
import {
  asNativeSessionId,
  makeSessionRef,
  type PendingRequest,
  type PendingRequestKind,
  type ProviderInstanceId,
  type RequestDecisionV1,
} from '@conductable/api-v1/session'
import type { RequestId } from '../infra/protocol/RequestId.js'
import type { ServerRequest } from '../infra/protocol/ServerRequest.js'

/** Internal record linking a normalized `PendingRequest` to its wire-level Codex request metadata. */
export interface TrackedServerRequest {
  /** Original wire-level JSON-RPC request ID to echo in the response. */
  readonly wireId: RequestId
  /** Codex App Server request method name. */
  readonly method: ServerRequest['method']
  /** Optional native turn identifier associated with this request (for restart evidence matching). */
  readonly turnId?: string
  /** Optional native item identifier associated with this request (for restart evidence matching). */
  readonly itemId?: string
  /** Question IDs for `item/tool/requestUserInput` requests, if applicable. */
  readonly questionIds?: readonly string[]
  /** Normalized v1 pending request exposed in observations and events. */
  readonly pending: PendingRequest
}

/** Result of translating a v1 `RequestDecisionV1` to a wire-level Codex response payload. */
export type MappedDecisionResult =
  | { readonly ok: true; readonly response: Record<string, unknown> }
  | { readonly ok: false; readonly error: ConductableErrorV1 }

/** Losslessly encodes a wire `RequestId` (`number | string`) into a collision-free string key. */
export function encodeWireRequestId(id: RequestId): string {
  return JSON.stringify(id)
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : toJsonValue(item)))
  if (typeof value === 'object') {
    const out: { [key: string]: JsonValue } = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        Object.defineProperty(out, k, {
          value: toJsonValue(v),
          enumerable: true,
          writable: true,
          configurable: true,
        })
      }
    }
    return out
  }
  return null
}

/** Computes a deterministic SHA-256 action digest binding method, payload, and optional incarnation via api-v1 canonicalJson. */
export function computeActionDigest(method: string, params: unknown, incarnationId?: string): string {
  const payload = incarnationId ? { incarnationId, method, params } : { method, params }
  const hash = createHash('sha256').update(canonicalJson(toJsonValue(payload))).digest('hex')
  return `sha256:${hash}`
}

function extractThreadId(request: ServerRequest): string {
  const params = request.params as Record<string, unknown>
  if (typeof params['threadId'] === 'string' && params['threadId'].length > 0) return params['threadId']
  if (typeof params['conversationId'] === 'string' && params['conversationId'].length > 0) {
    return params['conversationId']
  }
  return 'unknown-thread'
}

function classifyRequest(request: ServerRequest): {
  kind: PendingRequestKind
  summary: string
  detail: Record<string, unknown>
} {
  const detail: Record<string, unknown> = { method: request.method }
  switch (request.method) {
    case 'item/commandExecution/requestApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Command execution approval requested', detail }
    case 'item/fileChange/requestApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'File change approval requested', detail }
    case 'item/permissions/requestApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Additional permissions requested', detail }
    case 'mcpServer/elicitation/request': {
      detail['serverName'] = request.params.serverName
      const meta = (request.params as { _meta?: Record<string, unknown> | null })['_meta']
      if (typeof meta?.['tool_name'] === 'string') detail['toolName'] = meta['tool_name']
      if (typeof meta?.['codex_approval_kind'] === 'string') detail['approvalKind'] = meta['codex_approval_kind']
      return { kind: 'approval', summary: request.params.message || `MCP approval (${request.params.serverName})`, detail }
    }
    case 'item/tool/requestUserInput': {
      const questionIds = request.params.questions.map((q) => q.id)
      detail['questionIds'] = questionIds
      return { kind: 'question', summary: 'Tool requested user input', detail }
    }
    case 'applyPatchApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Patch approval requested', detail }
    case 'execCommandApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Command approval requested', detail }
    default:
      return { kind: 'unknown', summary: `Codex server request (${request.method})`, detail }
  }
}

/** Maps a Codex `ServerRequest` into a tracked, generation- and incarnation-bound `PendingRequest`. */
export function mapServerRequestToPending(
  providerInstanceId: ProviderInstanceId,
  generation: number,
  request: ServerRequest,
  nowIso: IsoTimestamp,
  incarnationId?: string,
): TrackedServerRequest {
  const threadId = extractThreadId(request)
  const sessionRef = makeSessionRef(providerInstanceId, asNativeSessionId(threadId))
  const { kind, summary, detail } = classifyRequest(request)
  const actionDigest = computeActionDigest(request.method, request.params, incarnationId)
  const questionIds =
    request.method === 'item/tool/requestUserInput'
      ? request.params.questions.map((q) => q.id)
      : undefined

  const params = request.params as Record<string, unknown>
  const turnId = typeof params['turnId'] === 'string' && params['turnId'].length > 0 ? params['turnId'] : undefined
  const itemId = typeof params['itemId'] === 'string' && params['itemId'].length > 0 ? params['itemId'] : undefined

  const pending: PendingRequest = {
    nativeRequestId: encodeWireRequestId(request.id),
    sessionRef,
    kind,
    status: 'pending',
    actionDigest,
    summary,
    generation,
    createdAt: nowIso,
    detail,
  }
  return {
    wireId: request.id,
    method: request.method,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
    ...(questionIds !== undefined ? { questionIds } : {}),
    pending,
  }
}

/** Validates and translates a v1 `RequestDecisionV1` into the wire response expected by Codex App Server. */
export function mapDecisionToCodexResponse(
  tracked: TrackedServerRequest,
  decision: RequestDecisionV1,
): MappedDecisionResult {
  const { method } = tracked
  if (method === 'item/tool/requestUserInput') {
    if (decision.action !== 'answer' || typeof decision.answer !== 'string') {
      return {
        ok: false,
        error: conductableError('INVALID', 'Question requests require action="answer" with a string answer'),
      }
    }
    const qIds = tracked.questionIds ?? []
    if (qIds.length !== 1 || !qIds[0]) {
      return {
        ok: false,
        error: conductableError('UNSUPPORTED', `Expected exactly 1 question ID, got ${qIds.length}`),
      }
    }
    return { ok: true, response: { answers: { [qIds[0]]: { answers: [decision.answer] } } } }
  }

  if (method === 'item/permissions/requestApproval') {
    if (decision.action === 'deny') {
      return { ok: true, response: { permissions: {}, scope: 'turn' } }
    }
    return {
      ok: false,
      error: conductableError(
        decision.action === 'approve' ? 'UNSUPPORTED' : 'INVALID',
        'Codex provider refuses to broaden sandbox permissions via item/permissions/requestApproval',
      ),
    }
  }

  if (decision.action !== 'approve' && decision.action !== 'deny') {
    return {
      ok: false,
      error: conductableError('INVALID', `Approval request ${method} requires action "approve" or "deny"`),
    }
  }

  const approved = decision.action === 'approve'
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { ok: true, response: { decision: approved ? 'accept' : 'decline' } }
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { ok: true, response: { decision: approved ? 'approved' : 'denied' } }
    case 'mcpServer/elicitation/request':
      return {
        ok: true,
        response: approved
          ? { action: 'accept', content: {}, _meta: null }
          : { action: 'decline', content: null, _meta: null },
      }
    default:
      return {
        ok: false,
        error: conductableError('UNSUPPORTED', `Unsupported server request method: ${method}`),
      }
  }
}
