/**
 * Canonical Telegram `EndpointRef` builder and parser (ADR-0013 §1, §4).
 *
 * Format: `telegram:<botId>:<verifiedUserId>`
 * Telegram user IDs are strictly positive decimal integers; negative chat/supergroup IDs and
 * group-prefixed identifiers are rejected so chat/group IDs can never be bound as human identity
 * (`P30-04`, `AUTH-02`, `spec p.18`, `spec p.29`, `spec p.30`).
 */
import { conductableError } from '@conductable/api-v1/common'
import type { EndpointRef } from '@conductable/api-v1/organization'

const SAFE_BOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const POSITIVE_TG_USER_ID_RE = /^[1-9][0-9]{0,19}$/

/** Parsed canonical Telegram endpoint reference. */
export interface ParsedTelegramEndpointRef {
  readonly platform: 'telegram'
  readonly botId: string
  readonly userId: string
}

/**
 * Build a canonical `telegram:<botId>:<verifiedUserId>` endpoint reference.
 * Throws `ConductableErrorV1('INVALID')` for invalid bot IDs or non-user (e.g. negative group/chat) IDs.
 */
export function buildTelegramEndpointRef(botId: string, verifiedUserId: string): EndpointRef {
  if (!SAFE_BOT_ID_RE.test(botId) || botId === 'chat' || botId === 'group' || botId === 'channel') {
    throw conductableError('INVALID', 'invalid Telegram botId for canonical EndpointRef')
  }
  if (!POSITIVE_TG_USER_ID_RE.test(verifiedUserId)) {
    throw conductableError('INVALID', 'Telegram EndpointRef requires a positive numeric userId (group/chat IDs forbidden)')
  }
  return `telegram:${botId}:${verifiedUserId}`
}

/**
 * Parse and validate a canonical `telegram:<botId>:<verifiedUserId>` endpoint reference.
 * Returns `undefined` if the string does not strictly match the canonical format.
 */
export function parseTelegramEndpointRef(ref: string): ParsedTelegramEndpointRef | undefined {
  const parts = ref.split(':')
  if (parts.length !== 3) return undefined
  const [platform, botId, userId] = parts
  if (platform !== 'telegram' || !botId || !userId) return undefined
  if (!SAFE_BOT_ID_RE.test(botId) || botId === 'chat' || botId === 'group' || botId === 'channel') return undefined
  if (!POSITIVE_TG_USER_ID_RE.test(userId)) return undefined
  return { platform: 'telegram', botId, userId }
}
