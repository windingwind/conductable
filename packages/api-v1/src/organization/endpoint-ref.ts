/**
 * Canonical channel `EndpointRef` parser and validator for `@conductable/api-v1/organization`
 * (spec pp.18, 29, 30; ADR-0009 §1; AUTH-02 / P30-04).
 *
 * Enforces `<platform>:<botOrAppId>:<verifiedPlatformUserId>` for human channel adapters and
 * rejects group, chat, channel, or guild identifiers from ever being bound as participant identity.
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
  /** Verified platform user identifier (never a group/chat/channel/guild ID). */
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

const WHITESPACE_RE = /\s/

function isChannelPlatform(value: string): value is ChannelEndpointPlatform {
  return (CHANNEL_ENDPOINT_PLATFORMS as readonly string[]).includes(value)
}

function isReservedContainerSegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  if (RESERVED_CONTAINER_TOKENS.has(lower)) return true
  // Telegram group/supergroup/channel chat IDs are negative integers (e.g. -1001234567890).
  if (lower.startsWith('-')) return true
  return false
}

/**
 * Returns `true` when `endpointRef` uses a known human channel prefix (`telegram:` or `discord:`).
 * Non-channel endpoints (e.g. `codex:...`, `claude:...`, `dsh:...`) return `false`.
 */
export function isChannelEndpointRef(endpointRef: EndpointRef): boolean {
  const idx = endpointRef.indexOf(':')
  if (idx <= 0) return false
  return isChannelPlatform(endpointRef.slice(0, idx))
}

/**
 * Parses a canonical channel `EndpointRef` of the form
 * `<platform>:<botOrAppId>:<verifiedPlatformUserId>`.
 *
 * Returns `undefined` if the ref is not a recognized channel platform, does not have exactly three
 * non-empty whitespace-free segments, or uses a container/group/chat/guild identifier.
 */
export function parseChannelEndpointRef(endpointRef: EndpointRef): ParsedChannelEndpointRefV1 | undefined {
  if (!endpointRef || WHITESPACE_RE.test(endpointRef)) return undefined
  const parts = endpointRef.split(':')
  if (parts.length !== 3) return undefined
  const [platform, botOrAppId, platformUserId] = parts
  if (!platform || !isChannelPlatform(platform)) return undefined
  if (!botOrAppId || !platformUserId) return undefined
  if (isReservedContainerSegment(botOrAppId) || isReservedContainerSegment(platformUserId)) return undefined
  return { platform, botOrAppId, platformUserId }
}

/** Returns `true` when `endpointRef` is a valid canonical human channel user `EndpointRef`. */
export function isValidChannelEndpointRef(endpointRef: EndpointRef): boolean {
  return parseChannelEndpointRef(endpointRef) !== undefined
}
