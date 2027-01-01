/**
 * Strict JSON schemas and bound-client execution for `@conductable/agent-tools`:
 * - Collaboration tools (`send`, `reply`, `ack`, `inbox`; ADR-0006, D300c)
 * - Conductor decision & session read tools (`decision_get`, `decision_explain_route`,
 *   `decision_respond`, `decision_escalate`, `session_get`, `session_history`; ADR-0011 §2).
 *
 * Schemas set `additionalProperties: false` and NEVER expose sender, reader, approver,
 * requester, hopCount, causationId, or credential fields.
 */
import { randomUUID } from 'node:crypto'
import type { BoundClientV1 } from '@conductable/api-v1/access'
import {
  asCursor,
  asRequestId,
  conductableError,
  fail,
  isNonEmptyString,
  toConductableError,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  validateDecisionIdQuery,
  validateEscalateDecisionInput,
  validateRespondDecisionInput,
} from '@conductable/api-v1/coordination'
import type {
  ContentPartV1,
  DeliveryMode,
  DeliveryState,
  MessageKind,
  MessagingClientV1,
} from '@conductable/api-v1/messaging'
import type { SessionId } from '@conductable/api-v1/session'

/** Supported conductable agent & conductor tool names (D300c, ADR-0011 §2). */
export type AgentToolName =
  | 'conductable_send'
  | 'conductable_reply'
  | 'conductable_ack'
  | 'conductable_inbox'
  | 'conductable_decision_get'
  | 'conductable_decision_explain_route'
  | 'conductable_decision_respond'
  | 'conductable_decision_escalate'
  | 'conductable_session_get'
  | 'conductable_session_history'

/** Bound client views accepted by `executeAgentTool` (accepts `BoundClientV1` or a standalone `MessagingClientV1`). */
export type AgentToolExecutionTarget =
  | Pick<BoundClientV1, 'messaging' | 'session' | 'coordination'>
  | MessagingClientV1

/** MCP-compatible tool descriptor with strict schema. */
export interface AgentToolDescriptor {
  readonly name: AgentToolName
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

const FORBIDDEN_IDENTITY_KEYS = new Set([
  'from',
  'sender',
  'senderId',
  'reader',
  'readerId',
  'caller',
  'actor',
  'owner',
  'author',
  'approver',
  'approverId',
  'requester',
  'decidedBy',
  'hopCount',
  'causationId',
  'token',
  'secret',
])

const CONTENT_SCHEMA = {
  type: 'array',
  minItems: 1,
  items: {
    oneOf: [
      { type: 'object', additionalProperties: false, required: ['kind', 'text'], properties: { kind: { const: 'text' }, text: { type: 'string' } } },
      { type: 'object', additionalProperties: false, required: ['kind', 'value'], properties: { kind: { const: 'json' }, value: { type: 'object' } } },
    ],
  },
} as const

/** Strict tool definitions exposed via MCP `tools/list` and DSH native tool registration. */
export const AGENT_TOOL_DESCRIPTORS: readonly AgentToolDescriptor[] = Object.freeze([
  {
    name: 'conductable_send',
    description: 'Send a direct message to another participant as the authenticated caller.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['to', 'scopeId', 'kind', 'content', 'delivery'],
      properties: {
        requestId: { type: 'string', minLength: 1 },
        to: { type: 'string', minLength: 1 },
        scopeId: { type: 'string', minLength: 1 },
        taskId: { type: 'string', minLength: 1 },
        correlationId: { type: 'string', minLength: 1 },
        kind: { type: 'string', enum: ['direct', 'reply', 'report', 'request', 'system'] },
        content: CONTENT_SCHEMA,
        delivery: { type: 'string', enum: ['inbox', 'wake', 'batch'] },
        priority: { type: 'integer' },
      },
    },
  },
  {
    name: 'conductable_reply',
    description: 'Reply to a message delivered to the authenticated caller.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['replyTo', 'content'],
      properties: {
        requestId: { type: 'string', minLength: 1 },
        replyTo: { type: 'string', minLength: 1 },
        content: CONTENT_SCHEMA,
        delivery: { type: 'string', enum: ['inbox', 'wake', 'batch'] },
        priority: { type: 'integer' },
      },
    },
  },
  {
    name: 'conductable_ack',
    description: 'Explicitly acknowledge a delivered message to mark it processed.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['deliveryId'],
      properties: {
        requestId: { type: 'string', minLength: 1 },
        deliveryId: { type: 'string', minLength: 1 },
      },
    },
  },
  {
    name: 'conductable_inbox',
    description: 'Read messages in the authenticated caller inbox.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scopeId: { type: 'string', minLength: 1 },
        states: { type: 'array', items: { type: 'string', enum: ['accepted', 'delivered', 'processed', 'IN_DOUBT', 'dead_letter'] } },
        limit: { type: 'integer', minimum: 1 },
        cursor: { type: 'string', minLength: 1 },
      },
    },
  },
  {
    name: 'conductable_decision_get',
    description: 'Inspect a durable Decision by ID within the authenticated caller authority.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['decisionId'],
      properties: {
        decisionId: { type: 'string', minLength: 1 },
      },
    },
  },
  {
    name: 'conductable_decision_explain_route',
    description: 'Explain the deterministic escalation route for a Decision.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['decisionId'],
      properties: {
        decisionId: { type: 'string', minLength: 1 },
      },
    },
  },
  {
    name: 'conductable_decision_respond',
    description: 'Approve, deny, or answer a pending Decision with revision CAS and expectedActionDigest.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['decisionId', 'revision', 'expectedActionDigest', 'decision'],
      properties: {
        requestId: { type: 'string', minLength: 1 },
        decisionId: { type: 'string', minLength: 1 },
        revision: { type: 'integer', minimum: 0 },
        expectedActionDigest: { type: 'string', minLength: 1 },
        decision: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['approve', 'deny', 'answer'] },
            answer: { type: 'string' },
            reason: { type: 'string' },
            decisionId: { type: 'string', minLength: 1 },
          },
        },
      },
    },
  },
  {
    name: 'conductable_decision_escalate',
    description: 'Escalate a pending Decision to the next stage preserving the original DecisionId.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['decisionId', 'revision', 'reason'],
      properties: {
        requestId: { type: 'string', minLength: 1 },
        decisionId: { type: 'string', minLength: 1 },
        revision: { type: 'integer', minimum: 0 },
        reason: { type: 'string', minLength: 1 },
      },
    },
  },
  {
    name: 'conductable_session_get',
    description: 'Inspect the latest projection of a session within the authenticated caller read authority.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', minLength: 1 },
      },
    },
  },
  {
    name: 'conductable_session_history',
    description: 'Read paged native transcript history for a session within the authenticated caller read authority.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1 },
        cursor: { type: 'string', minLength: 1 },
      },
    },
  },
])

function validateArgsRecord(rawArgs: unknown, allowedKeys: readonly string[]): ResultV1<Record<string, unknown>> {
  if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return fail(conductableError('INVALID', 'tool arguments must be a plain object'))
  }
  const rec = rawArgs as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) {
      return fail(conductableError('FORBIDDEN', `tool arguments must not supply identity or secret field '${key}'`))
    }
    if (!allowedKeys.includes(key)) {
      return fail(conductableError('INVALID', `unexpected tool argument field '${key}'`))
    }
  }
  return { ok: true, value: rec }
}

function resolveRequestId(raw: unknown): ResultV1<RequestId> {
  if (raw === undefined) return { ok: true, value: asRequestId(`req_${randomUUID()}`) }
  if (!isNonEmptyString(raw)) {
    return fail(conductableError('INVALID', 'requestId must be a non-empty string when supplied'))
  }
  return { ok: true, value: asRequestId(raw) }
}

function checkForbiddenNestedKeys(value: unknown): ResultV1<void> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { ok: true, value: undefined }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) {
      return fail(conductableError('FORBIDDEN', `tool arguments must not supply identity or secret field '${key}'`))
    }
  }
  return { ok: true, value: undefined }
}

function isBoundToolClient(
  target: AgentToolExecutionTarget,
): target is Pick<BoundClientV1, 'messaging' | 'session' | 'coordination'> {
  return 'messaging' in target
}

/** Validate tool arguments and dispatch through the bound client views (`messaging`, `coordination`, `session`). */
export async function executeAgentTool(
  target: AgentToolExecutionTarget,
  toolName: string,
  rawArgs: unknown,
): Promise<ResultV1<unknown>> {
  const messaging = isBoundToolClient(target) ? target.messaging : target
  const coordination = isBoundToolClient(target) ? target.coordination : undefined
  const session = isBoundToolClient(target) ? target.session : undefined
  try {
    switch (toolName) {
      case 'conductable_send': {
        const checked = validateArgsRecord(rawArgs, ['requestId', 'to', 'scopeId', 'taskId', 'correlationId', 'kind', 'content', 'delivery', 'priority'])
        if (!checked.ok) return checked
        const a = checked.value
        if (!isNonEmptyString(a['to']) || !isNonEmptyString(a['scopeId'])) {
          return fail(conductableError('INVALID', 'to and scopeId are required'))
        }
        const reqId = resolveRequestId(a['requestId'])
        if (!reqId.ok) return reqId
        return messaging.command('send', {
          requestId: reqId.value,
          to: a['to'],
          scopeId: a['scopeId'],
          ...(isNonEmptyString(a['taskId']) ? { taskId: a['taskId'] } : {}),
          ...(isNonEmptyString(a['correlationId']) ? { correlationId: a['correlationId'] } : {}),
          kind: a['kind'] as MessageKind,
          content: a['content'] as readonly ContentPartV1[],
          delivery: a['delivery'] as DeliveryMode,
          ...(typeof a['priority'] === 'number' ? { priority: a['priority'] } : {}),
        })
      }
      case 'conductable_reply': {
        const checked = validateArgsRecord(rawArgs, ['requestId', 'replyTo', 'content', 'delivery', 'priority'])
        if (!checked.ok) return checked
        const a = checked.value
        if (!isNonEmptyString(a['replyTo'])) return fail(conductableError('INVALID', 'replyTo is required'))
        const reqId = resolveRequestId(a['requestId'])
        if (!reqId.ok) return reqId
        return messaging.command('reply', {
          requestId: reqId.value,
          replyTo: a['replyTo'],
          content: a['content'] as readonly ContentPartV1[],
          ...(typeof a['delivery'] === 'string' ? { delivery: a['delivery'] as DeliveryMode } : {}),
          ...(typeof a['priority'] === 'number' ? { priority: a['priority'] } : {}),
        })
      }
      case 'conductable_ack': {
        const checked = validateArgsRecord(rawArgs, ['requestId', 'deliveryId'])
        if (!checked.ok) return checked
        const a = checked.value
        if (!isNonEmptyString(a['deliveryId'])) return fail(conductableError('INVALID', 'deliveryId is required'))
        const reqId = resolveRequestId(a['requestId'])
        if (!reqId.ok) return reqId
        return messaging.command('ack', { requestId: reqId.value, deliveryId: a['deliveryId'] })
      }
      case 'conductable_inbox': {
        const checked = validateArgsRecord(rawArgs ?? {}, ['scopeId', 'states', 'limit', 'cursor'])
        if (!checked.ok) return checked
        const a = checked.value
        return messaging.query('inbox', {
          ...(isNonEmptyString(a['scopeId']) ? { scopeId: a['scopeId'] } : {}),
          ...(Array.isArray(a['states']) ? { states: a['states'] as readonly DeliveryState[] } : {}),
          ...(typeof a['limit'] === 'number' ? { limit: a['limit'] } : {}),
          ...(isNonEmptyString(a['cursor']) ? { cursor: asCursor(a['cursor']) } : {}),
        })
      }
      case 'conductable_decision_get': {
        const checked = validateArgsRecord(rawArgs, ['decisionId'])
        if (!checked.ok) return checked
        if (!coordination) return fail(conductableError('UNAVAILABLE', 'coordination service unavailable'))
        const query = validateDecisionIdQuery(checked.value, 'getDecision')
        if (!query.ok) return query
        return coordination.query('getDecision', query.value)
      }
      case 'conductable_decision_explain_route': {
        const checked = validateArgsRecord(rawArgs, ['decisionId'])
        if (!checked.ok) return checked
        if (!coordination) return fail(conductableError('UNAVAILABLE', 'coordination service unavailable'))
        const query = validateDecisionIdQuery(checked.value, 'explainDecisionRoute')
        if (!query.ok) return query
        return coordination.query('explainDecisionRoute', query.value)
      }
      case 'conductable_decision_respond': {
        const checked = validateArgsRecord(rawArgs, ['requestId', 'decisionId', 'revision', 'expectedActionDigest', 'decision'])
        if (!checked.ok) return checked
        const nestedCheck = checkForbiddenNestedKeys(checked.value['decision'])
        if (!nestedCheck.ok) return nestedCheck
        if (!coordination) return fail(conductableError('UNAVAILABLE', 'coordination service unavailable'))
        const reqId = resolveRequestId(checked.value['requestId'])
        if (!reqId.ok) return reqId
        const validated = validateRespondDecisionInput({ ...checked.value, requestId: reqId.value })
        if (!validated.ok) return validated
        return coordination.command('respondDecision', validated.value)
      }
      case 'conductable_decision_escalate': {
        const checked = validateArgsRecord(rawArgs, ['requestId', 'decisionId', 'revision', 'reason'])
        if (!checked.ok) return checked
        if (!coordination) return fail(conductableError('UNAVAILABLE', 'coordination service unavailable'))
        const reqId = resolveRequestId(checked.value['requestId'])
        if (!reqId.ok) return reqId
        const validated = validateEscalateDecisionInput({ ...checked.value, requestId: reqId.value })
        if (!validated.ok) return validated
        return coordination.command('escalateDecision', validated.value)
      }
      case 'conductable_session_get': {
        const checked = validateArgsRecord(rawArgs, ['sessionId'])
        if (!checked.ok) return checked
        if (!session) return fail(conductableError('UNAVAILABLE', 'session service unavailable'))
        const sid = checked.value['sessionId']
        if (!isNonEmptyString(sid)) return fail(conductableError('INVALID', 'sessionId is required'))
        return session.query('get', { sessionId: sid as SessionId })
      }
      case 'conductable_session_history': {
        const checked = validateArgsRecord(rawArgs, ['sessionId', 'limit', 'cursor'])
        if (!checked.ok) return checked
        if (!session) return fail(conductableError('UNAVAILABLE', 'session service unavailable'))
        const a = checked.value
        const sid = a['sessionId']
        if (!isNonEmptyString(sid)) return fail(conductableError('INVALID', 'sessionId is required'))
        if (a['limit'] !== undefined && (typeof a['limit'] !== 'number' || !Number.isSafeInteger(a['limit']) || a['limit'] <= 0)) {
          return fail(conductableError('INVALID', 'limit must be a positive integer'))
        }
        if (a['cursor'] !== undefined && !isNonEmptyString(a['cursor'])) {
          return fail(conductableError('INVALID', 'cursor must be a non-empty string'))
        }
        return session.query('history', {
          sessionId: sid as SessionId,
          ...(typeof a['limit'] === 'number' ? { limit: a['limit'] } : {}),
          ...(isNonEmptyString(a['cursor']) ? { cursor: asCursor(a['cursor']) } : {}),
        })
      }
      default:
        return fail(conductableError('NOT_FOUND', `unknown agent tool: ${toolName}`))
    }
  } catch (err) {
    return fail(toConductableError(err))
  }
}
