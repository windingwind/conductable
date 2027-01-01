/**
 * Canonical channel `EndpointRef` parser and syntactic validator for `@conductable/api-v1/organization`
 * (spec pp.18, 29, 30; ADR-0013 §§1, 4, A.3, A.6; AUTH-02 / P30-04).
 *
 * Enforces `<platform>:<botOrAppId>:<verifiedPlatformUserId>` where `platformUserId` is a positive
 * decimal platform user ID for Telegram/Discord or an app-scoped `ou_*` open_id for Feishu/Lark,
 * rejecting handles, mentions, negative group chat IDs, Feishu `oc_*` chat IDs / `om_*` message
 * IDs / `on_*` union IDs, control characters, and reserved container tokens. Because syntactic
 * validation alone cannot establish provenance (e.g. Discord guild/channel/user IDs share snowflake
 * syntax), channel adapters MUST still extract `platformUserId` exclusively from verified author
 * fields per ADR-0013 §4 and §A.3.
 *
 * Browser-safe: zero Node imports.
 */
import type { EndpointRef } from './types.js'

/** Human channel platforms subject to canonical user-identity `EndpointRef` validation. */
export const CHANNEL_ENDPOINT_PLATFORMS = ['telegram', 'discord', 'feishu'] as const

/** Supported human channel platform prefix. */
export type ChannelEndpointPlatform = (typeof CHANNEL_ENDPOINT_PLATFORMS)[number]

/** Parsed segments of a canonical channel `EndpointRef`. */
export interface ParsedChannelEndpointRefV1 {
  /** Platform prefix (`telegram`, `discord`, or `feishu`). */
  readonly platform: ChannelEndpointPlatform
  /** Bot or application identifier. */
  readonly botOrAppId: string
  /** Verified platform user identifier (decimal user ID for Telegram/Discord, `ou_*` open_id for Feishu/Lark). */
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
/** App-scoped Feishu/Lark open_id (rejects oc_* chat_id, om_* message_id, on_* union_id). */
const FEISHU_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{8,128}$/

/** Safe printable bot/application identifier segment starting with alphanumeric (preserves hyphenated aliases, rejects negative chat IDs). */
const BOT_OR_APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function isChannelPlatform(value: string): value is ChannelEndpointPlatform {
  return (CHANNEL_ENDPOINT_PLATFORMS as readonly string[]).includes(value)
}

/**
 * Returns `true` when `endpointRef` uses a known human channel prefix (`telegram:`, `discord:`,
 * or `feishu:`, matched case-insensitively so uppercase variants cannot bypass canonical
 * validation). Non-channel endpoints (e.g. `codex:...`, `claude:...`, `dsh:...`) return `false`.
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
 * or has an invalid `platformUserId` (rejecting handles like `@news_channel`, mentions like
 * `<#12345>`, negative Telegram group IDs, Feishu `oc_*` chat IDs / `om_*` message IDs / `on_*`
 * union IDs, and control characters).
 */
export function parseChannelEndpointRef(endpointRef: EndpointRef): ParsedChannelEndpointRefV1 | undefined {
  if (!endpointRef) return undefined
  const parts = endpointRef.split(':')
  if (parts.length !== 3) return undefined
  const [platform, botOrAppId, platformUserId] = parts
  if (!platform || !isChannelPlatform(platform)) return undefined
  if (!botOrAppId || !BOT_OR_APP_ID_RE.test(botOrAppId)) return undefined
  if (RESERVED_CONTAINER_TOKENS.has(botOrAppId.toLowerCase())) return undefined
  if (!platformUserId) return undefined
  const validUserId =
    platform === 'feishu'
      ? FEISHU_OPEN_ID_RE.test(platformUserId)
      : POSITIVE_DECIMAL_ID_RE.test(platformUserId)
  if (!validUserId) return undefined
  return { platform, botOrAppId, platformUserId }
}

/** Returns `true` when `endpointRef` passes canonical human channel user `EndpointRef` syntax. */
export function isValidChannelEndpointRef(endpointRef: EndpointRef): boolean {
  return parseChannelEndpointRef(endpointRef) !== undefined
}
