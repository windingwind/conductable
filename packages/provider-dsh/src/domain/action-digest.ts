/**
 * Deterministic action digest computation and DSH session-event to `HistoryEntryV1` projection.
 *
 * Pure helpers with no host I/O so approval binding and transcript mapping are trivially testable.
 */
import {
  computeActionDigest as computeSharedActionDigest,
  type ActionDigest,
  type JsonValue,
} from '@conductable/api-v1/common'
import type { HistoryEntryV1, PendingRequestKind } from '@conductable/api-v1/session'
import type { DshSessionEvent } from '../infra/dsh-host-port.js'

/**
 * Computes a deterministic RFC 8785 SHA-256 `ActionDigest` binding a volatile native request's
 * kind and payload via `@conductable/api-v1/common`'s shared `computeActionDigest`.
 * Rejects with `RangeError` for non-finite numbers (`NaN`, `Infinity`, `-Infinity`) or other
 * non-canonicalizable inputs.
 */
export async function computeActionDigest(
  kind: PendingRequestKind,
  payload: Readonly<Record<string, unknown>>,
): Promise<ActionDigest> {
  return computeSharedActionDigest({ kind, payload } as JsonValue)
}

function normalizeArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

/** Looks up tool call arguments for `callId` from the session's `tool/call` or `assistant/message` events. */
export function extractToolCallArguments(
  events: readonly DshSessionEvent[],
  callId: string | undefined,
): unknown {
  if (!callId) return undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev || typeof ev.data !== 'object' || ev.data === null) continue
    const data = ev.data as Record<string, unknown>
    if (ev.type === 'tool/call' && data['callId'] === callId && 'arguments' in data) {
      return normalizeArguments(data['arguments'])
    }
    if (ev.type === 'assistant/message') {
      const msg = (typeof data['message'] === 'object' && data['message'] !== null
        ? data['message']
        : data) as Record<string, unknown>
      const content = msg['content']
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (typeof block !== 'object' || block === null) continue
        const b = block as Record<string, unknown>
        if (b['type'] === 'tool-call' && b['id'] === callId && 'arguments' in b) {
          return normalizeArguments(b['arguments'])
        }
      }
    }
  }
  return undefined
}

/** Outcome derived from a DSH `turn/end` session event after a `send` command settles. */
export interface TurnSettlement {
  /** Whether the turn completed normally, failed/aborted, or lacked correlation (`in-doubt`). */
  readonly outcome: 'completed' | 'failed' | 'in-doubt'
  /** Native DSH `turn/end` reason kind when present (e.g. `'completed'`, `'aborted'`, `'error'`). */
  readonly turnEndReason?: string
}

function readTurnEndKind(event: DshSessionEvent): string | undefined {
  if (event.type !== 'turn/end' || typeof event.data !== 'object' || event.data === null) return undefined
  const reason = (event.data as Record<string, unknown>)['reason']
  if (typeof reason === 'string') return reason
  if (typeof reason === 'object' && reason !== null) {
    const kind = (reason as Record<string, unknown>)['kind']
    if (typeof kind === 'string') return kind
  }
  return undefined
}

const COMPLETED_TURN_REASONS = new Set(['completed', 'max-tokens'])
const FAILED_TURN_REASONS = new Set(['aborted', 'error', 'blocked', 'interrupted', 'forked'])

/**
 * Derives the real command settlement outcome for `requestId` from durable DSH session events.
 *
 * Requires both a matching `user/message` (`data.id === requestId`) after `baselineSeq` and a
 * subsequent `turn/end` event with a recognized reason; returns `'in-doubt'` when correlation
 * is missing or the terminal reason is unrecognized.
 */
export function resolveTurnOutcome(
  events: readonly DshSessionEvent[],
  baselineSeq: number,
  requestId: string,
): TurnSettlement {
  const after = events.filter((ev) => ev.seq > baselineSeq)
  const userIdx = after.findIndex(
    (ev) =>
      ev.type === 'user/message' &&
      typeof ev.data === 'object' &&
      ev.data !== null &&
      (ev.data as Record<string, unknown>)['id'] === requestId,
  )
  if (userIdx < 0) return { outcome: 'in-doubt' }
  const turnEnd = after.slice(userIdx + 1).find((ev) => ev.type === 'turn/end')
  const kind = turnEnd ? readTurnEndKind(turnEnd) : undefined
  if (!kind) return { outcome: 'in-doubt' }
  if (COMPLETED_TURN_REASONS.has(kind)) {
    return { outcome: 'completed', turnEndReason: kind }
  }
  if (FAILED_TURN_REASONS.has(kind)) {
    return { outcome: 'failed', turnEndReason: kind }
  }
  return { outcome: 'in-doubt' }
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null) return ''
      const text = (block as { text?: unknown }).text
      return typeof text === 'string' ? text : ''
    })
    .filter((t) => t.length > 0)
    .join('\n')
}

/** Projects one durable DSH `SessionEvent` into a `HistoryEntryV1`, or `undefined` for non-transcript events. */
export function mapDshHistoryEntry(event: DshSessionEvent): HistoryEntryV1 | undefined {
  const data = (typeof event.data === 'object' && event.data !== null ? event.data : {}) as Record<
    string,
    unknown
  >
  if (event.type === 'user/message') {
    return {
      id: `dsh-ev-${event.seq}`,
      role: 'user',
      content: extractTextContent(data['content']),
    }
  }
  if (event.type === 'assistant/message') {
    const msg = (typeof data['message'] === 'object' && data['message'] !== null
      ? data['message']
      : data) as Record<string, unknown>
    return {
      id: `dsh-ev-${event.seq}`,
      role: 'assistant',
      content: extractTextContent(msg['content']),
    }
  }
  if (event.type === 'system/message') {
    return {
      id: `dsh-ev-${event.seq}`,
      role: 'system',
      content: extractTextContent(data['content']),
    }
  }
  if (event.type === 'tool/result') {
    const msg = (typeof data['message'] === 'object' && data['message'] !== null
      ? data['message']
      : data) as Record<string, unknown>
    return {
      id: `dsh-ev-${event.seq}`,
      role: 'tool',
      content: extractTextContent(msg['content']),
    }
  }
  return undefined
}
