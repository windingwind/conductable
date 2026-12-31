/**
 * Maps Codex App Server server-initiated requests to normalized `PendingRequest` DTOs
 * and translates `RequestDecisionV1` resolutions back into wire-level Codex responses.
 */
import { createHash } from 'node:crypto'
import type { IsoTimestamp } from '@conductable/api-v1/common'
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
  /** Wire-level JSON-RPC request ID to echo in the response. */
  readonly wireId: RequestId
  /** Codex App Server request method name. */
  readonly method: ServerRequest['method']
  /** Normalized v1 pending request exposed in observations and events. */
  readonly pending: PendingRequest
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).toSorted(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/** Computes a deterministic SHA-256 action digest binding a native request's method and payload. */
export function computeActionDigest(method: string, params: unknown): string {
  const hash = createHash('sha256')
    .update(canonicalJson({ method, params }))
    .digest('hex')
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

function classifyRequest(request: ServerRequest): { kind: PendingRequestKind; summary: string } {
  switch (request.method) {
    case 'item/commandExecution/requestApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Command execution approval requested' }
    case 'item/fileChange/requestApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'File change approval requested' }
    case 'item/permissions/requestApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Additional permissions requested' }
    case 'mcpServer/elicitation/request':
      return { kind: 'approval', summary: request.params.message || `MCP approval (${request.params.serverName})` }
    case 'item/tool/requestUserInput':
      return { kind: 'question', summary: 'Tool requested user input' }
    case 'applyPatchApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Patch approval requested' }
    case 'execCommandApproval':
      return { kind: 'approval', summary: request.params.reason ?? 'Command approval requested' }
    default:
      return { kind: 'unknown', summary: `Codex server request (${request.method})` }
  }
}

/** Maps a Codex `ServerRequest` into a tracked, generation-bound `PendingRequest`. */
export function mapServerRequestToPending(
  providerInstanceId: ProviderInstanceId,
  generation: number,
  request: ServerRequest,
  nowIso: IsoTimestamp,
): TrackedServerRequest {
  const threadId = extractThreadId(request)
  const sessionRef = makeSessionRef(providerInstanceId, asNativeSessionId(threadId))
  const { kind, summary } = classifyRequest(request)
  const actionDigest = computeActionDigest(request.method, request.params)

  const pending: PendingRequest = {
    nativeRequestId: String(request.id),
    sessionRef,
    kind,
    status: 'pending',
    actionDigest,
    summary,
    generation,
    createdAt: nowIso,
    detail: { method: request.method },
  }
  return { wireId: request.id, method: request.method, pending }
}

/** Translates a v1 `RequestDecisionV1` into the wire response payload expected by Codex App Server. */
export function mapDecisionToCodexResponse(
  method: ServerRequest['method'],
  decision: RequestDecisionV1,
): Record<string, unknown> {
  const approved = decision.action === 'approve'
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: approved ? 'accept' : 'decline' }
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { decision: approved ? 'approved' : 'denied' }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
    case 'mcpServer/elicitation/request':
      return approved
        ? { action: 'accept', content: {}, _meta: null }
        : { action: 'decline', content: null, _meta: null }
    case 'item/tool/requestUserInput':
      return { answers: decision.answer ? { answer: { answers: [decision.answer] } } : {} }
    default:
      return { decision: approved ? 'accept' : 'decline' }
  }
}
