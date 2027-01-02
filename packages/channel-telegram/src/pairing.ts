/**
 * Owner-issued one-time `/pair <code>` command parsing, per-sender rate limiting, and code
 * redaction for `@conductable/channel-telegram` (D325 / ADR-0013 Q3).
 */
import type { EndpointRef } from '@conductable/api-v1/organization'
import { redactTelegramSecrets } from './redact.js'

/** Generic notice returned when `/pair` is attempted outside a DM (no code-existence oracle). */
export const GENERIC_PAIRING_DM_ONLY_NOTICE = 'Pairing is only available in a direct message.'
/** Generic notice returned on successful DM pairing. */
export const GENERIC_PAIRING_SUCCESS_NOTICE = 'Pairing complete.'
/** Generic notice returned on every DM pairing failure (no code-existence oracle). */
export const GENERIC_PAIRING_FAILURE_NOTICE = 'Pairing failed.'

const TELEGRAM_PAIR_CMD_RE = /^\s*\/pair(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i
const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_WINDOW_MS = 60_000
const MAX_TRACKED_SENDERS = 10_000

/** Parsed `/pair` command (`code` is trimmed; empty string if omitted). */
export interface ParsedPairingCommand {
  readonly code: string
}

/** Optional per-sender pairing rate-limit configuration. */
export interface PairingRateLimitOptions {
  readonly maxAttempts?: number
  readonly windowMs?: number
}

/**
 * Returns a `ParsedPairingCommand` when `text` invokes `/pair` (including `/pair@bot`),
 * or `undefined` for ordinary messages (including `/pairing`).
 */
export function parseTelegramPairingCommand(text: string): ParsedPairingCommand | undefined {
  const match = TELEGRAM_PAIR_CMD_RE.exec(text)
  if (!match) return undefined
  return { code: (match[1] ?? '').trim() }
}

/** Scrub a pairing code (raw, URL-encoded, base64, base64url, hex) plus channel secrets. */
export function scrubTelegramPairingText(
  text: string,
  channelSecrets: readonly string[],
  code: string,
): string {
  const extras = code.length > 0 ? [...channelSecrets, code] : channelSecrets
  let out = redactTelegramSecrets(text, extras)
  if (code.length >= 4) {
    const hex = Buffer.from(code, 'utf8').toString('hex')
    for (const h of [hex, hex.toUpperCase()]) {
      if (out.includes(h)) out = out.split(h).join('[REDACTED]')
    }
  }
  return out
}

/** Bounded sliding-window per-sender rate limiter for distinct `/pair` event attempts. */
export class PairingRateLimiter {
  private readonly maxAttempts: number
  private readonly windowMs: number
  private readonly clock: () => number
  private readonly attempts = new Map<EndpointRef, Map<string, number>>()

  constructor(clock: () => number, opts?: PairingRateLimitOptions) {
    this.clock = clock
    this.maxAttempts = opts?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.windowMs = opts?.windowMs ?? DEFAULT_WINDOW_MS
  }

  /**
   * Record an attempt for `(sender, eventId)` and return `true` if allowed, `false` if rate-limited.
   * Retries of the same `eventId` (e.g. after transient `UNAVAILABLE`/`IN_DOUBT`) do not consume
   * additional budget slots.
   */
  consume(sender: EndpointRef, eventId: string): boolean {
    const now = this.clock()
    const cutoff = now - this.windowMs
    if (this.attempts.size >= MAX_TRACKED_SENDERS && !this.attempts.has(sender)) {
      for (const [key, map] of this.attempts) {
        for (const [ev, ts] of map) {
          if (ts <= cutoff) map.delete(ev)
        }
        if (map.size === 0) this.attempts.delete(key)
      }
      if (this.attempts.size >= MAX_TRACKED_SENDERS) return false
    }
    const map = this.attempts.get(sender) ?? new Map<string, number>()
    for (const [ev, ts] of map) {
      if (ts <= cutoff) map.delete(ev)
    }
    if (map.has(eventId)) {
      map.set(eventId, now)
      this.attempts.set(sender, map)
      return true
    }
    if (map.size >= this.maxAttempts) {
      this.attempts.set(sender, map)
      return false
    }
    map.set(eventId, now)
    this.attempts.set(sender, map)
    return true
  }

  clear(): void {
    this.attempts.clear()
  }
}
