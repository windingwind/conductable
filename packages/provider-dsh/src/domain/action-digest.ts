/**
 * Deterministic action digest computation and DSH session-event to `HistoryEntryV1` projection.
 *
 * Pure helpers with no host I/O so approval binding and transcript mapping are trivially testable.
 */
import { createHash } from 'node:crypto'
import type { IsoTimestamp } from '@conductable/api-v1/common'
import type { HistoryEntryV1, PendingRequestKind } from '@conductable/api-v1/session'
import type { DshSessionEvent } from '../infra/dsh-host-port.js'

/** Returns the current wall-clock time branded as an `IsoTimestamp`. */
export function nowIso(): IsoTimestamp {
  return new Date().toISOString() as IsoTimestamp
}

/** Computes a deterministic SHA-256 digest binding a volatile native request's kind and payload. */
export function computeActionDigest(
  kind: PendingRequestKind,
  payload: Readonly<Record<string, unknown>>,
): string {
  const canonical = JSON.stringify({ kind, payload })
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`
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
