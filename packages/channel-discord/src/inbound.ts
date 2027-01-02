/**
 * Native outbound-only Discord REST polling inbound source (ADR-0013, D326 PI-01).
 *
 * Polls configured channel IDs (and optional DM recipient IDs resolved via
 * `POST /users/@me/channels`, verifying `type === 1 && !guild_id`) via Discord REST API,
 * emits `DiscordInboundEvent` messages into the runtime, and stops cleanly on dispose.
 */
import type { Disposer } from '@conductable/api-v1/common'
import { redactDiscordSecrets } from './redact.js'
import type { DiscordInboundEvent, DiscordInboundOutcome } from './runtime.js'

/** Inbound event source interface wired by `apply()` and disposed on plugin unload. */
export interface DiscordInboundSource {
  start(onEvent: (event: DiscordInboundEvent) => Promise<DiscordInboundOutcome>): Disposer
}

/** Options for the native outbound-only Discord REST polling inbound source. */
export interface DiscordPollingInboundOptions {
  readonly botToken: string
  readonly pollChannelIds?: readonly string[]
  readonly dmRecipientIds?: readonly string[]
  readonly apiBaseUrl?: string
  readonly pollIntervalMs?: number
  readonly fetchImpl?: typeof fetch
  readonly onError?: (message: string) => void
}

interface DiscordRestMessage {
  readonly id?: unknown
  readonly channel_id?: unknown
  readonly guild_id?: unknown
  readonly content?: unknown
  readonly author?: { readonly id?: unknown; readonly bot?: unknown }
}

/** Create a native outbound-only Discord REST polling inbound source. */
export function createDiscordPollingInboundSource(
  options: DiscordPollingInboundOptions,
): DiscordInboundSource {
  const baseUrl = (options.apiBaseUrl ?? 'https://discord.com/api/v10').replace(/\/+$/, '')
  const pollIntervalMs = options.pollIntervalMs ?? 2_000
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const secrets = [options.botToken]
  const headers = {
    authorization: `Bot ${options.botToken}`,
    'content-type': 'application/json',
  }

  return {
    start(onEvent: (event: DiscordInboundEvent) => Promise<DiscordInboundOutcome>): Disposer {
      let stopped = false
      let controller: AbortController | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let seq = 0
      const lastSeenByChannel = new Map<string, string>()

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms)
        })

      const resolvedDmChannels = new Map<string, string>()

      const resolvePendingDmChannels = async (): Promise<void> => {
        for (const recipientId of options.dmRecipientIds ?? []) {
          if (stopped || resolvedDmChannels.has(recipientId)) continue
          try {
            controller = new AbortController()
            const res = await fetchFn(`${baseUrl}/users/@me/channels`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ recipient_id: recipientId }),
              signal: controller.signal,
            })
            if (!res.ok) {
              options.onError?.(`discord create DM HTTP ${res.status}`)
              continue
            }
            const json = (await res.json()) as { id?: unknown; type?: unknown; guild_id?: unknown }
            if (typeof json.id === 'string' && json.id.length > 0 && json.type === 1 && !json.guild_id) {
              resolvedDmChannels.set(recipientId, json.id)
            } else {
              options.onError?.('discord create DM returned non-DM channel')
            }
          } catch (err) {
            if (stopped) return
            const msg = redactDiscordSecrets(
              err instanceof Error ? err.message : 'discord create DM error',
              secrets,
            )
            options.onError?.(msg)
          }
        }
      }

      const loop = async () => {
        while (!stopped) {
          try {
            await resolvePendingDmChannels()
            const targets: Array<{ channelId: string; isDm: boolean }> = [
              ...(options.pollChannelIds ?? []).map((channelId) => ({ channelId, isDm: false })),
              ...[...resolvedDmChannels.values()].map((channelId) => ({ channelId, isDm: true })),
            ]
            if (targets.length === 0) {
              if (!stopped) await sleep(pollIntervalMs)
              continue
            }
            for (const target of targets) {
              if (stopped) break
              const after = lastSeenByChannel.get(target.channelId)
              const query = after ? `?after=${encodeURIComponent(after)}&limit=50` : '?limit=10'
              controller = new AbortController()
              const res = await fetchFn(
                `${baseUrl}/channels/${encodeURIComponent(target.channelId)}/messages${query}`,
                { method: 'GET', headers, signal: controller.signal },
              )
              if (stopped) break
              if (!res.ok) {
                options.onError?.(`discord poll messages HTTP ${res.status}`)
                continue
              }
              const list = (await res.json()) as DiscordRestMessage[]
              if (!Array.isArray(list) || list.length === 0) continue
              // Discord returns newest-first; process oldest-first and advance cursor only after terminal handling.
              const ordered = list.toReversed()
              for (const m of ordered) {
                if (stopped) break
                const id = typeof m.id === 'string' ? m.id : ''
                if (!id) continue
                if (!m.author || typeof m.author.id !== 'string' || m.author.bot === true) {
                  lastSeenByChannel.set(target.channelId, id)
                  continue
                }
                if (target.isDm && typeof m.guild_id === 'string' && m.guild_id.length > 0) {
                  lastSeenByChannel.set(target.channelId, id)
                  continue
                }
                const content = typeof m.content === 'string' ? m.content : ''
                seq += 1
                let outcome: DiscordInboundOutcome
                try {
                  outcome = await onEvent({
                    kind: 'message',
                    sequence: seq,
                    messageId: id,
                    channelId: typeof m.channel_id === 'string' ? m.channel_id : target.channelId,
                    ...(!target.isDm && typeof m.guild_id === 'string' ? { guildId: m.guild_id } : {}),
                    author: { id: m.author.id, bot: false },
                    content,
                  })
                } catch (err) {
                  const msg = redactDiscordSecrets(
                    err instanceof Error ? err.message : 'discord event handler error',
                    secrets,
                  )
                  options.onError?.(msg)
                  break
                }
                if (
                  outcome.kind === 'rejected' &&
                  (outcome.code === 'UNAVAILABLE' || outcome.code === 'IN_DOUBT')
                ) {
                  // Stop this channel's batch on transient rejection so later messages cannot advance past it.
                  break
                }
                lastSeenByChannel.set(target.channelId, id)
              }
            }
          } catch (err) {
            if (stopped) break
            const msg = redactDiscordSecrets(
              err instanceof Error ? err.message : 'discord poll error',
              secrets,
            )
            options.onError?.(msg)
          }
          if (!stopped) await sleep(pollIntervalMs)
        }
      }

      void loop()
      return () => {
        stopped = true
        if (timer) clearTimeout(timer)
        controller?.abort()
      }
    },
  }
}
