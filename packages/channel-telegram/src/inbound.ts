/**
 * Native outbound-only Telegram `getUpdates` long-polling inbound source (ADR-0013, D326 PI-01).
 *
 * Polls `POST /bot<token>/getUpdates`, parses message and callback_query updates into
 * `TelegramInboundUpdate`, forwards them to the runtime, and aborts cleanly on `stop()`.
 */
import type { Disposer } from '@conductable/api-v1/common'
import { redactTelegramSecrets } from './redact.js'
import type { TelegramInboundOutcome, TelegramInboundUpdate } from './runtime.js'

/** Inbound event source interface wired by `apply()` and disposed on plugin unload. */
export interface TelegramInboundSource {
  start(onUpdate: (update: TelegramInboundUpdate) => Promise<TelegramInboundOutcome>): Disposer
}

/** Options for the native Telegram `getUpdates` long-polling inbound source. */
export interface TelegramPollingInboundOptions {
  readonly botToken: string
  readonly apiBaseUrl?: string
  readonly initialOffset?: number
  readonly pollTimeoutSeconds?: number
  readonly retryDelayMs?: number
  readonly fetchImpl?: typeof fetch
  readonly onError?: (message: string) => void
}

function parseTelegramUpdate(raw: unknown): TelegramInboundUpdate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const updateId = rec['update_id']
  if (typeof updateId !== 'number' || !Number.isSafeInteger(updateId)) return undefined

  const rawCb = rec['callback_query']
  if (rawCb && typeof rawCb === 'object' && !Array.isArray(rawCb)) {
    const cb = rawCb as Record<string, unknown>
    const cbId = cb['id']
    if (typeof cbId !== 'string' || cbId.length === 0) return undefined
    const rawFrom = cb['from'] as Record<string, unknown> | undefined
    const fromId = rawFrom?.['id']
    const from =
      typeof fromId === 'number' || typeof fromId === 'string'
        ? { id: fromId, ...(typeof rawFrom?.['is_bot'] === 'boolean' ? { isBot: rawFrom['is_bot'] } : {}) }
        : undefined
    return {
      updateId,
      callbackQuery: {
        id: cbId,
        ...(from ? { from } : {}),
        ...(typeof cb['data'] === 'string' ? { data: cb['data'] } : {}),
      },
    }
  }

  const rawMsg = rec['message']
  if (rawMsg && typeof rawMsg === 'object' && !Array.isArray(rawMsg)) {
    const msg = rawMsg as Record<string, unknown>
    const msgId = msg['message_id']
    const rawChat = msg['chat'] as Record<string, unknown> | undefined
    const chatId = rawChat?.['id']
    const chatType = rawChat?.['type']
    if (
      (typeof msgId !== 'number' && typeof msgId !== 'string') ||
      (typeof chatId !== 'number' && typeof chatId !== 'string') ||
      (chatType !== 'private' && chatType !== 'group' && chatType !== 'supergroup' && chatType !== 'channel')
    ) {
      return undefined
    }
    const rawFrom = msg['from'] as Record<string, unknown> | undefined
    const fromId = rawFrom?.['id']
    const from =
      typeof fromId === 'number' || typeof fromId === 'string'
        ? { id: fromId, ...(typeof rawFrom?.['is_bot'] === 'boolean' ? { isBot: rawFrom['is_bot'] } : {}) }
        : undefined
    const threadId = msg['message_thread_id']
    return {
      updateId,
      message: {
        messageId: msgId,
        ...(from ? { from } : {}),
        chat: { id: chatId, type: chatType },
        ...(typeof msg['text'] === 'string' ? { text: msg['text'] } : {}),
        ...(typeof threadId === 'number' || typeof threadId === 'string' ? { threadId } : {}),
      },
    }
  }
  return undefined
}

/** Create a native outbound-only Telegram `getUpdates` long-polling inbound source. */
export function createTelegramPollingInboundSource(
  options: TelegramPollingInboundOptions,
): TelegramInboundSource {
  const baseUrl = (options.apiBaseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '')
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25
  const retryDelayMs = options.retryDelayMs ?? 1_000
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const secrets = [options.botToken]

  return {
    start(onUpdate: (update: TelegramInboundUpdate) => Promise<TelegramInboundOutcome>): Disposer {
      let stopped = false
      let offset = options.initialOffset ?? 0
      let controller: AbortController | undefined
      let retryTimer: ReturnType<typeof setTimeout> | undefined

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          retryTimer = setTimeout(resolve, ms)
        })

      const loop = async () => {
        while (!stopped) {
          controller = new AbortController()
          try {
            const res = await fetchFn(`${baseUrl}/bot${options.botToken}/getUpdates`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ offset, timeout: pollTimeoutSeconds }),
              signal: controller.signal,
            })
            if (stopped) break
            if (!res.ok) {
              options.onError?.(`telegram getUpdates HTTP ${res.status}`)
              await sleep(retryDelayMs)
              continue
            }
            const json = (await res.json()) as { ok?: boolean; result?: unknown[] }
            const updates = Array.isArray(json.result) ? json.result : []
            let hadTransientFailure = false
            for (const raw of updates) {
              if (stopped) break
              const rawId =
                raw && typeof raw === 'object' && !Array.isArray(raw)
                  ? (raw as Record<string, unknown>)['update_id']
                  : undefined
              const parsed = parseTelegramUpdate(raw)
              if (!parsed) {
                // Advance past intentionally ignored valid updates (e.g. edited_message, my_chat_member)
                // so the polling offset never stalls on unsupported update kinds.
                if (typeof rawId === 'number' && Number.isSafeInteger(rawId)) {
                  offset = Math.max(offset, rawId + 1)
                }
                continue
              }
              let outcome: TelegramInboundOutcome
              try {
                outcome = await onUpdate(parsed)
              } catch (err) {
                const msg = redactTelegramSecrets(
                  err instanceof Error ? err.message : 'telegram update handler error',
                  secrets,
                )
                options.onError?.(msg)
                hadTransientFailure = true
                break
              }
              if (
                outcome.kind === 'rejected' &&
                (outcome.code === 'UNAVAILABLE' || outcome.code === 'IN_DOUBT')
              ) {
                // Stop the batch at the first transient failure so later updates cannot advance
                // the Telegram confirmation offset past this unresolved update.
                hadTransientFailure = true
                break
              }
              offset = Math.max(offset, parsed.updateId + 1)
            }
            if (!stopped && (hadTransientFailure || (updates.length === 0 && pollTimeoutSeconds === 0))) {
              await sleep(retryDelayMs)
            }
          } catch (err) {
            if (stopped) break
            const msg = redactTelegramSecrets(
              err instanceof Error ? err.message : 'telegram poll error',
              secrets,
            )
            options.onError?.(msg)
            await sleep(retryDelayMs)
          }
        }
      }

      void loop()
      return () => {
        stopped = true
        if (retryTimer) clearTimeout(retryTimer)
        controller?.abort()
      }
    },
  }
}
