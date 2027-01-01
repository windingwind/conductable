/**
 * Telegram Bot API client abstraction, deterministic contract fake, and HTTP fetch implementation
 * (ADR-0013 §2, §3).
 *
 * The bot token is passed only into `createTelegramHttpClient` from credential/secret storage and
 * never leaves this module in DTOs, receipts, or error strings.
 */
import { redactTelegramSecrets } from './redact.js'

/** Outbound send request passed to `TelegramApiClient.sendMessage`. */
export interface TelegramSendMessageRequest {
  readonly chatId: string
  readonly text: string
  readonly replyToMessageId?: string
  readonly threadId?: string
}

/** Outcome returned by `TelegramApiClient.sendMessage`. */
export type TelegramSendMessageResult =
  | { readonly kind: 'ok'; readonly messageId: string }
  | { readonly kind: 'timeout'; readonly message: string }
  | { readonly kind: 'error'; readonly status: number; readonly message: string }

/** Minimal Telegram Bot API transport interface (injectable for contract fakes and live HTTP). */
export interface TelegramApiClient {
  sendMessage(req: TelegramSendMessageRequest): Promise<TelegramSendMessageResult>
}

/** Deterministic in-memory fake Telegram Bot API client for contract and e2e tests. */
export class FakeTelegramApiClient implements TelegramApiClient {
  private readonly queued: TelegramSendMessageResult[] = []
  readonly sent: TelegramSendMessageRequest[] = []
  private seq = 0

  /** Queue the next result returned by `sendMessage`. */
  queueSendResult(result: TelegramSendMessageResult): void {
    this.queued.push(result)
  }

  async sendMessage(req: TelegramSendMessageRequest): Promise<TelegramSendMessageResult> {
    this.sent.push(req)
    const next = this.queued.shift()
    if (next) return next
    this.seq += 1
    return { kind: 'ok', messageId: `fake_tg_${this.seq}` }
  }
}

/** Options for the real Telegram Bot API HTTP client. */
export interface TelegramHttpClientOptions {
  /** Bot token sourced exclusively from DSH credential store or isolated env. */
  readonly botToken: string
  /** Optional API base URL override (defaults to `https://api.telegram.org`). */
  readonly apiBaseUrl?: string
  /** Request timeout in milliseconds (defaults to 10_000). */
  readonly timeoutMs?: number
  /** Optional fetch implementation override. */
  readonly fetchImpl?: typeof fetch
}

/**
 * Create a real Telegram Bot API HTTP client using `fetch`.
 * All returned error strings are scrubbed so `botToken` never escapes.
 */
export function createTelegramHttpClient(options: TelegramHttpClientOptions): TelegramApiClient {
  const baseUrl = (options.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? 10_000
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const secrets = [options.botToken]

  return {
    async sendMessage(req: TelegramSendMessageRequest): Promise<TelegramSendMessageResult> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const payload: Record<string, unknown> = {
          chat_id: req.chatId,
          text: req.text,
        }
        if (req.threadId !== undefined) payload['message_thread_id'] = Number(req.threadId)
        const response = await fetchFn(`${baseUrl}/bot${options.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
        if (!response.ok) {
          const bodyText = await response.text().catch(() => '')
          return {
            kind: 'error',
            status: response.status,
            message: redactTelegramSecrets(`telegram sendMessage HTTP ${response.status}: ${bodyText}`, secrets),
          }
        }
        const json = (await response.json()) as { ok?: boolean; result?: { message_id?: unknown } }
        const rawId = json.result?.message_id
        let msgIdStr: string | undefined
        if (typeof rawId === 'number') {
          if (Number.isSafeInteger(rawId) && rawId > 0) msgIdStr = String(rawId)
        } else if (typeof rawId === 'string' && /^[1-9][0-9]{0,19}$/.test(rawId)) {
          msgIdStr = rawId
        }
        if (!json.ok || msgIdStr === undefined) {
          return { kind: 'error', status: 502, message: 'telegram sendMessage returned malformed message_id' }
        }
        return { kind: 'ok', messageId: msgIdStr }
      } catch (err) {
        const msg = redactTelegramSecrets(err instanceof Error ? err.message : 'network error', secrets)
        return { kind: 'timeout', message: msg }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
