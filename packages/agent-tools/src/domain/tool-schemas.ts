/**
 * Strict JSON schemas and bound-client execution for the 4 minimal conductable
 * agent collaboration tools (`send`, `reply`, `ack`, `inbox`; ADR-0006, D300c).
 *
 * Schemas set `additionalProperties: false` and NEVER expose sender, reader,
 * hopCount, causationId, or credential fields.
 */
import { randomUUID } from 'node:crypto'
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
import type {
  ContentPartV1,
  DeliveryMode,
  DeliveryState,
  MessageKind,
  MessagingClientV1,
} from '@conductable/api-v1/messaging'

/** Supported minimal agent tool names (D300c). */
export type AgentToolName =
  | 'conductable_send'
  | 'conductable_reply'
  | 'conductable_ack'
  | 'conductable_inbox'

/** MCP-compatible tool descriptor with strict schema. */
export interface AgentToolDescriptor {
  readonly name: AgentToolName
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

const FORBIDDEN_IDENTITY_KEYS = new Set(['from', 'sender', 'senderId', 'reader', 'readerId', 'token', 'secret'])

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

/** Validate tool arguments and dispatch through the bound `MessagingClientV1`. */
export async function executeAgentTool(
  messaging: MessagingClientV1,
  toolName: string,
  rawArgs: unknown,
): Promise<ResultV1<unknown>> {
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
      default:
        return fail(conductableError('NOT_FOUND', `unknown agent tool: ${toolName}`))
    }
  } catch (err) {
    return fail(toConductableError(err))
  }
}
