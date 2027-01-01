/**
 * Canonical channel `EndpointRef` parser and syntactic validator for `@conductable/api-v1/organization`
 * (spec pp.18, 29, 30; ADR-0013 §§1, 4; AUTH-02 / P30-04).
 *
 * Enforces `<platform>:<botOrAppId>:<verifiedPlatformUserId>` where `platformUserId` is a positive
 * decimal platform user ID (Telegram user ID or Discord snowflake), rejecting handles, mentions,
 * negative group chat IDs, control characters, and reserved container tokens. Because syntactic
 * validation alone cannot establish provenance (e.g. Discord guild/channel/user IDs share snowflake
 * syntax), channel adapters MUST still extract `platformUserId` exclusively from verified author
 * fields per ADR-0013 §4.
 *
 * Browser-safe: zero Node imports.
 */
import type { EndpointRef } from './types.js'

/** Human channel platforms subject to canonical user-identity `EndpointRef` validation. */
export const CHANNEL_ENDPOINT_PLATFORMS = ['telegram', 'discord'] as const

/** Supported human channel platform prefix. */
export type ChannelEndpointPlatform = (typeof CHANNEL_ENDPOINT_PLATFORMS)[number]

/** Parsed segments of a canonical channel `EndpointRef`. */
export interface ParsedChannelEndpointRefV1 {
  /** Platform prefix (`telegram` or `discord`). */
  readonly platform: ChannelEndpointPlatform
  /** Bot or application identifier. */
  readonly botOrAppId: string
  /** Verified positive decimal platform user identifier (preserved as a string). */
  readonly platformUserId: string
}

const RESERVED_CONTAINER_TOKENS = new Set([
  'chat',
  'group',
  'supergroup',
  'channel',
  'guild',
  'server',
  'room',
  'thread',
])

/** Positive unsigned decimal ID (Telegram Bot API integer user ID or Discord snowflake). */
const POSITIVE_DECIMAL_ID_RE = /^[1-9]\d*$/

/** Safe printable bot/application identifier segment starting with alphanumeric (preserves hyphenated aliases, rejects negative chat IDs). */
const BOT_OR_APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function isChannelPlatform(value: string): value is ChannelEndpointPlatform {
  return (CHANNEL_ENDPOINT_PLATFORMS as readonly string[]).includes(value)
}

/**
 * Returns `true` when `endpointRef` uses a known human channel prefix (`telegram:` or `discord:`,
 * matched case-insensitively so uppercase variants cannot bypass canonical validation).
 * Non-channel endpoints (e.g. `codex:...`, `claude:...`, `dsh:...`) return `false`.
 */
export function isChannelEndpointRef(endpointRef: EndpointRef): boolean {
  const idx = endpointRef.indexOf(':')
  if (idx <= 0) return false
  return isChannelPlatform(endpointRef.slice(0, idx).toLowerCase())
}

/**
 * Parses a canonical channel `EndpointRef` of the form
 * `<platform>:<botOrAppId>:<verifiedPlatformUserId>`.
 *
 * Returns `undefined` if the ref is not a lowercase recognized channel platform, does not have
 * exactly three segments, uses a reserved container token or unsafe characters in `botOrAppId`,
 * or has a non-numeric / non-positive `platformUserId` (rejecting handles like `@news_channel`,
 * mentions like `<#12345>`, negative Telegram group IDs, and control characters).
 */
export function parseChannelEndpointRef(endpointRef: EndpointRef): ParsedChannelEndpointRefV1 | undefined {
  if (!endpointRef) return undefined
  const parts = endpointRef.split(':')
  if (parts.length !== 3) return undefined
  const [platform, botOrAppId, platformUserId] = parts
  if (!platform || !isChannelPlatform(platform)) return undefined
  if (!botOrAppId || !BOT_OR_APP_ID_RE.test(botOrAppId)) return undefined
  if (RESERVED_CONTAINER_TOKENS.has(botOrAppId.toLowerCase())) return undefined
  if (!platformUserId || !POSITIVE_DECIMAL_ID_RE.test(platformUserId)) return undefined
  return { platform, botOrAppId, platformUserId }
}

/** Returns `true` when `endpointRef` passes canonical human channel user `EndpointRef` syntax. */
export function isValidChannelEndpointRef(endpointRef: EndpointRef): boolean {
  return parseChannelEndpointRef(endpointRef) !== undefined
}
