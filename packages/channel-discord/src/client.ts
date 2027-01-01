/**
 * Discord REST API client abstraction, deterministic contract fake, and HTTP fetch implementation
 * (ADR-0013 §2, §3).
 *
 * The bot token is passed only into `createDiscordHttpClient` from credential/secret storage and
 * never leaves this module in DTOs, receipts, or error strings.
 */
import { redactDiscordSecrets } from './redact.js'

/** Outbound send request passed to `DiscordApiClient.sendMessage`. */
export interface DiscordSendMessageRequest {
  readonly channelId: string
  readonly content: string
}

/** Outcome returned by `DiscordApiClient.sendMessage`. */
export type DiscordSendMessageResult =
  | { readonly kind: 'ok'; readonly messageId: string }
  | { readonly kind: 'timeout'; readonly message: string }
  | { readonly kind: 'error'; readonly status: number; readonly message: string }

/** Minimal Discord REST transport interface (injectable for contract fakes and live HTTP). */
export interface DiscordApiClient {
  sendMessage(req: DiscordSendMessageRequest): Promise<DiscordSendMessageResult>
}

/** Deterministic in-memory fake Discord API client for contract and e2e tests. */
export class FakeDiscordApiClient implements DiscordApiClient {
  private readonly queued: DiscordSendMessageResult[] = []
  readonly sent: DiscordSendMessageRequest[] = []
  private seq = 0

  /** Queue the next result returned by `sendMessage`. */
  queueSendResult(result: DiscordSendMessageResult): void {
    this.queued.push(result)
  }

  async sendMessage(req: DiscordSendMessageRequest): Promise<DiscordSendMessageResult> {
    this.sent.push(req)
    const next = this.queued.shift()
    if (next) return next
    this.seq += 1
    return { kind: 'ok', messageId: `fake_dc_${this.seq}` }
  }
}

/** Options for the real Discord REST HTTP client. */
export interface DiscordHttpClientOptions {
  /** Bot token sourced exclusively from DSH credential store or isolated env. */
  readonly botToken: string
  /** Optional API base URL override (defaults to `https://discord.com/api/v10`). */
  readonly apiBaseUrl?: string
  /** Request timeout in milliseconds (defaults to 10_000). */
  readonly timeoutMs?: number
  /** Optional fetch implementation override. */
  readonly fetchImpl?: typeof fetch
}

/**
 * Create a real Discord REST HTTP client using `fetch`.
 * All returned error strings are scrubbed so `botToken` never escapes.
 */
export function createDiscordHttpClient(options: DiscordHttpClientOptions): DiscordApiClient {
  const baseUrl = (options.apiBaseUrl ?? 'https://discord.com/api/v10').replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 10_000
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const secrets = [options.botToken]

  return {
    async sendMessage(req: DiscordSendMessageRequest): Promise<DiscordSendMessageResult> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetchFn(`${baseUrl}/channels/${encodeURIComponent(req.channelId)}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bot ${options.botToken}`,
          },
          body: JSON.stringify({ content: req.content }),
          signal: controller.signal,
        })
        if (!response.ok) {
          const bodyText = await response.text().catch(() => '')
          return {
            kind: 'error',
            status: response.status,
            message: redactDiscordSecrets(`discord sendMessage HTTP ${response.status}: ${bodyText}`, secrets),
          }
        }
        const json = (await response.json()) as { id?: string }
        const msgIdStr = typeof json.id === 'string' ? json.id : ''
        if (!/^[1-9][0-9]{15,21}$/.test(msgIdStr)) {
          return { kind: 'error', status: 502, message: 'discord sendMessage returned malformed message id' }
        }
        return { kind: 'ok', messageId: msgIdStr }
      } catch (err) {
        const msg = redactDiscordSecrets(err instanceof Error ? err.message : 'network error', secrets)
        return { kind: 'timeout', message: msg }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
