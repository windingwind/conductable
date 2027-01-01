/**
 * Canonical Discord `EndpointRef` builder and parser (ADR-0013 §1, §4).
 *
 * Format: `discord:<appId>:<verifiedUserId>`
 * Discord application and user IDs are numeric snowflakes; guild/channel-prefixed identifiers are
 * rejected so guild/channel IDs can never be bound as human identity (`P30-04`, `AUTH-02`,
 * `spec p.18`, `spec p.29`, `spec p.30`).
 */
import { conductableError } from '@conductable/api-v1/common'
import type { EndpointRef } from '@conductable/api-v1/organization'

const DISCORD_SNOWFLAKE_RE = /^[1-9][0-9]{15,21}$/

/** Parsed canonical Discord endpoint reference. */
export interface ParsedDiscordEndpointRef {
  readonly platform: 'discord'
  readonly appId: string
  readonly userId: string
}

/**
 * Build a canonical `discord:<appId>:<verifiedUserId>` endpoint reference.
 * Throws `ConductableErrorV1('INVALID')` for invalid app IDs or non-snowflake/guild/channel IDs.
 */
export function buildDiscordEndpointRef(appId: string, verifiedUserId: string): EndpointRef {
  if (!DISCORD_SNOWFLAKE_RE.test(appId)) {
    throw conductableError('INVALID', 'Discord EndpointRef requires a numeric snowflake appId')
  }
  if (!DISCORD_SNOWFLAKE_RE.test(verifiedUserId)) {
    throw conductableError('INVALID', 'Discord EndpointRef requires a numeric snowflake userId (guild/channel IDs forbidden)')
  }
  return `discord:${appId}:${verifiedUserId}`
}

/**
 * Parse and validate a canonical `discord:<appId>:<verifiedUserId>` endpoint reference.
 * Returns `undefined` if the string does not strictly match the canonical format.
 */
export function parseDiscordEndpointRef(ref: string): ParsedDiscordEndpointRef | undefined {
  const parts = ref.split(':')
  if (parts.length !== 3) return undefined
  const [platform, appId, userId] = parts
  if (platform !== 'discord' || !appId || !userId) return undefined
  if (!DISCORD_SNOWFLAKE_RE.test(appId) || !DISCORD_SNOWFLAKE_RE.test(userId)) return undefined
  return { platform: 'discord', appId, userId }
}
