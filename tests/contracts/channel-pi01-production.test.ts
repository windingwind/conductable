/**
 * D326 PI-01 production-integration contract tests for `@conductable/channel-telegram`,
 * `@conductable/channel-discord`, and `@conductable/channel-feishu`:
 * - Zero-injected-callbacks production activation (native inbound loops + default `respondDecision`)
 * - Cordis `ctx.inject` service reload re-wiring with effect cleanup
 * - Loud `UNAVAILABLE` logging + status when dependencies/tokens are missing
 * - Independent channel start/stop toggle test
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type BoundClientV1,
  type IngressCredentialV1,
  type IngressVerifierV1,
} from '../../packages/api-v1/src/access/index.js'
import { ok } from '../../packages/api-v1/src/common/index.js'
import {
  MESSAGING_SERVICE_KEY,
  type EndpointTransportV1,
  type MessagingRegistryV1,
} from '../../packages/api-v1/src/messaging/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyTelegram,
  createTelegramPollingInboundSource,
  type TelegramChannelRuntime,
  type TelegramPluginStatus,
} from '../../packages/channel-telegram/src/index.js'
import {
  apply as applyDiscord,
  createDiscordChannelRuntime,
  createDiscordPollingInboundSource,
  FakeDiscordApiClient,
  type DiscordPluginStatus,
} from '../../packages/channel-discord/src/index.js'
import {
  apply as applyFeishu,
  createFeishuWebSocketInboundSource,
  encodeFeishuPbbp2Frame,
  type FeishuPluginStatus,
} from '../../packages/channel-feishu/src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

async function waitFor(pred: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('waitFor timed out')
}

function createFakeServices() {
  const ingresses = new Map<string, IngressVerifierV1>()
  const transports = new Map<string, EndpointTransportV1>()
  const sentMessages: Array<{ channel: string; text: string }> = []
  const decisionResponses: Array<Record<string, unknown>> = []

  const access: AccessServiceV1 = {
    register(kind: string, item: unknown) {
      if (kind === 'ingress') {
        const v = item as IngressVerifierV1
        ingresses.set(v.id, v)
        return () => {
          ingresses.delete(v.id)
        }
      }
      return () => {}
    },
    async authenticate(cred: IngressCredentialV1) {
      if (cred.kind !== 'channelIdentity') return { ok: false, error: { code: 'FORBIDDEN', message: 'bad cred', retryable: false } }
      const verifier = ingresses.get(cred.ingressId)
      if (!verifier) return { ok: false, error: { code: 'UNAVAILABLE', message: 'no verifier', retryable: true } }
      const verified = await verifier.verify(cred)
      if (!verified) return { ok: false, error: { code: 'FORBIDDEN', message: 'invalid assertion', retryable: false } }
      const client = {
        principal: { kind: 'participant', participantId: 'p_human_1', endpointRef: verified.endpointRef, bindingEpoch: 1 },
        messaging: {
          async command(_name: string, input: { content: Array<{ kind: string; text?: string }> }) {
            sentMessages.push({ channel: cred.ingressId, text: input.content[0]?.text ?? '' })
            return ok({ messageId: 'm_1' })
          },
        },
        coordination: {
          async command(name: string, input: Record<string, unknown>) {
            if (name === 'respondDecision') {
              decisionResponses.push(input)
              return ok({ decisionId: input['decisionId'], status: 'approved' })
            }
            return { ok: false, error: { code: 'INVALID', message: 'unexpected', retryable: false } }
          },
        },
      } as unknown as BoundClientV1
      return ok(client)
    },
    subscribe: () => () => {},
  } as unknown as AccessServiceV1

  const messaging: MessagingRegistryV1 = {
    register(kind: string, item: unknown) {
      if (kind === 'endpoint') {
        const t = item as EndpointTransportV1
        transports.set(t.id, t)
        return () => {
          transports.delete(t.id)
        }
      }
      return () => {}
    },
  } as unknown as MessagingRegistryV1

  return { access, messaging, ingresses, transports, sentMessages, decisionResponses }
}

describe('D326 PI-01 channel production integration (zero injected callbacks, ctx.inject reload, loud UNAVAILABLE, independent toggle)', () => {
  it('runs Telegram, Discord, and Feishu with NO injected onDecisionCallback/apiClient/inboundSource via native inbound loops and default respondDecision', async () => {
    const dir = makeTempDir('conductable-pi01-prod-')
    const svc = createFakeServices()
    const ctx = new Context()
    const svcForks: Array<{ dispose(): void }> = [
      ctx.plugin({ name: 'access-prod', apply: (c) => { c.provide(ACCESS_SERVICE_KEY, svc.access) } }),
      ctx.plugin({ name: 'messaging-prod', apply: (c) => { c.provide(MESSAGING_SERVICE_KEY, svc.messaging) } }),
    ]

    // 1. Telegram native getUpdates poll (message + <=64-byte opaque callback_query with real 64-hex SHA-256 digest)
    let tgPollCount = 0
    let tgCallbackToken = ''
    const realDigest = 'a'.repeat(64)
    const tgFetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/getUpdates')) {
        if (!tgCallbackToken) return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })
        tgPollCount += 1
        if (tgPollCount === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                { update_id: 10, message: { message_id: 101, from: { id: 10001, is_bot: false }, chat: { id: 10001, type: 'private' }, text: 'hello telegram' } },
                {
                  update_id: 11,
                  callback_query: {
                    id: 'cb_tg_1',
                    from: { id: 10001, is_bot: false },
                    data: tgCallbackToken,
                  },
                },
              ],
            }),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    }) as unknown as typeof fetch

    // 2. Discord native REST poll (message)
    let dcPollCount = 0
    const dcFetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.includes('/channels/990000000000000077/messages')) {
        dcPollCount += 1
        if (dcPollCount === 1) {
          return new Response(
            JSON.stringify([
              { id: '880000000000000001', channel_id: '990000000000000077', author: { id: '980000000000000002', bot: false }, content: 'hello discord' },
            ]),
            { status: 200 },
          )
        }
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response('unexpected', { status: 500 })
    }) as unknown as typeof fetch

    // 3. Feishu native WebSocket long-connection (im.message.receive_v1 + card.action.trigger -> default respondDecision)
    const fsFrames = [
      encodeFeishuPbbp2Frame({
        seqId: 1n,
        logId: 1n,
        service: 42,
        method: 1,
        headers: [{ key: 'type', value: 'event' }],
        payload: new TextEncoder().encode(
          JSON.stringify({
            header: { event_id: 'ev_fs_1', event_type: 'im.message.receive_v1', app_id: 'cli_pi01' },
            event: {
              sender: { sender_type: 'user', sender_id: { open_id: 'ou_pi01human_001' } },
              message: { chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hello feishu' }) },
            },
          }),
        ),
      }),
      encodeFeishuPbbp2Frame({
        seqId: 2n,
        logId: 2n,
        service: 42,
        method: 1,
        headers: [{ key: 'type', value: 'card' }],
        payload: new TextEncoder().encode(
          JSON.stringify({
            header: { event_id: 'ev_fs_card_1', event_type: 'card.action.trigger', app_id: 'cli_pi01' },
            event: {
              operator: { open_id: 'ou_pi01human_001' },
              context: { open_chat_id: 'oc_p2p_1' },
              action: { value: { decisionId: 'dec_fs_1', revision: 1, actionDigest: 'dig_fs_1', action: 'approve' } },
            },
          }),
        ),
      }),
    ]
    class FakeFeishuWs extends EventTarget {
      readyState = 0
      binaryType = 'arraybuffer'
      private timers: ReturnType<typeof setTimeout>[] = []
      constructor() {
        super()
        this.timers.push(
          setTimeout(() => {
            this.readyState = 1
            this.dispatchEvent(new Event('open'))
            fsFrames.forEach((frame, idx) => {
              this.timers.push(
                setTimeout(() => {
                  if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: frame }))
                }, 5 * (idx + 1)),
              )
            })
          }, 1),
        )
      }
      send() {}
      close() {
        this.readyState = 3
        for (const t of this.timers) clearTimeout(t)
        this.timers = []
      }
    }
    const fsFetch = (async (input: string | URL) => {
      if (String(input).includes('/callback/ws/endpoint')) {
        return new Response(
          JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }),
          { status: 200 },
        )
      }
      return new Response('unexpected', { status: 500 })
    }) as unknown as typeof fetch

    const forks: Array<{ dispose(): void }> = []
    try {
      forks.push(
        ctx.plugin({
          name: 'tg-prod',
          apply: (c) =>
            applyTelegram(c, {
              botId: 'bot42',
              botToken: 'tg_fake_token_pi01',
              dbPath: join(dir, 'tg.sqlite'),
              pollTimeoutSeconds: 0,
              retryDelayMs: 20,
              defaultTargetParticipantId: 'p_agent' as ParticipantId,
              defaultScopeId: 'scope_1' as ScopeId,
              fetchImpl: tgFetch,
              onRuntimeReady: (rt: TelegramChannelRuntime) => {
                tgCallbackToken = rt.registerDecisionCallback({
                  expectedSenderUserId: '10001',
                  decisionId: 'dec_tg_1',
                  revision: 0,
                  actionDigest: realDigest,
                  action: 'approve',
                })
                expect(Buffer.byteLength(tgCallbackToken, 'utf8')).toBeLessThanOrEqual(64)
              },
            }),
        }),
        ctx.plugin({
          name: 'dc-prod',
          apply: (c) =>
            applyDiscord(c, {
              appId: '120000000000000001',
              botToken: 'dc_fake_token_pi01',
              pollChannelIds: ['990000000000000077'],
              pollIntervalMs: 20,
              dbPath: join(dir, 'dc.sqlite'),
              defaultTargetParticipantId: 'p_agent' as ParticipantId,
              defaultScopeId: 'scope_1' as ScopeId,
              fetchImpl: dcFetch,
            }),
        }),
        ctx.plugin({
          name: 'fs-prod',
          apply: (c) =>
            applyFeishu(c, {
              appId: 'cli_pi01',
              appSecret: 'fs_fake_secret_pi01',
              dbPath: join(dir, 'fs.sqlite'),
              retryDelayMs: 20,
              defaultTargetParticipantId: 'p_agent' as ParticipantId,
              defaultScopeId: 'scope_1' as ScopeId,
              fetchImpl: fsFetch,
              wsImpl: FakeFeishuWs as unknown as typeof WebSocket,
            }),
        }),
      )

      await waitFor(() => svc.sentMessages.length >= 3 && svc.decisionResponses.length >= 2)
      expect(svc.sentMessages.map((m) => m.text).toSorted()).toEqual(['hello discord', 'hello feishu', 'hello telegram'])
      expect(svc.decisionResponses.map((d) => d['decisionId']).toSorted()).toEqual(['dec_fs_1', 'dec_tg_1'])

      // Also prove Discord default respondDecision works with NO injected onDecisionCallback
      const dcRt = createDiscordChannelRuntime({
        appId: '120000000000000001',
        dbPath: join(dir, 'dc-cb.sqlite'),
        apiClient: new FakeDiscordApiClient(),
        access: svc.access,
      })
      const disposeDcIng = svc.access.register('ingress', dcRt.ingressVerifier)
      const dcCbRes = await dcRt.handleInboundEvent({
        kind: 'interaction',
        interactionId: 'int_dc_1',
        user: { id: '980000000000000002' },
        customId: JSON.stringify({ decisionId: 'dec_dc_1', revision: 0, actionDigest: 'dig_dc_1', action: 'approve' }),
      })
      expect(dcCbRes.kind).toBe('dispatched')
      expect(svc.decisionResponses.some((d) => d['decisionId'] === 'dec_dc_1')).toBe(true)
      disposeDcIng()
      dcRt.dispose()
    } finally {
      for (const f of forks) f.dispose()
      for (const f of svcForks) f.dispose()
    }
  })

  it('re-wires after access service reload via ctx.inject, reports loud UNAVAILABLE when missing, and toggles each channel independently', async () => {
    const dir = makeTempDir('conductable-pi01-reload-')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const svc1 = createFakeServices()
    const svc2 = createFakeServices()

    const ctx = new Context()
    const loggerObj = (ctx as unknown as { logger?: { warn?: (m: string) => void } }).logger
    const loggerWarnSpy = typeof loggerObj?.warn === 'function' ? vi.spyOn(loggerObj, 'warn') : null

    const tgStatuses: TelegramPluginStatus[] = []
    const dcStatuses: DiscordPluginStatus[] = []
    const fsStatuses: FeishuPluginStatus[] = []

    const idleFetch = (async () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })) as unknown as typeof fetch

    const forks: Array<{ dispose(): void }> = []
    try {
      // Activate BEFORE services exist -> must report UNAVAILABLE loudly (log + status)
      const tgFork = ctx.plugin({
        name: 'tg-toggle',
        apply: (c) =>
          applyTelegram(c, {
            botId: 'bot42',
            botToken: 'tg_tok',
            dbPath: join(dir, 'tg.sqlite'),
            pollTimeoutSeconds: 0,
            retryDelayMs: 50,
            fetchImpl: idleFetch,
            onStatus: (s) => tgStatuses.push(s),
          }),
      })
      const dcFork = ctx.plugin({
        name: 'dc-toggle',
        apply: (c) =>
          applyDiscord(c, {
            appId: '120000000000000001',
            botToken: 'dc_tok',
            pollChannelIds: ['990000000000000077'],
            pollIntervalMs: 50,
            dbPath: join(dir, 'dc.sqlite'),
            fetchImpl: idleFetch,
            onStatus: (s) => dcStatuses.push(s),
          }),
      })
      const fsFork = ctx.plugin({
        name: 'fs-toggle',
        apply: (c) =>
          applyFeishu(c, {
            appId: 'cli_toggle',
            dbPath: join(dir, 'fs.sqlite'),
            onStatus: (s) => fsStatuses.push(s),
          }),
      })
      forks.push(tgFork, dcFork, fsFork)

      await waitFor(() => tgStatuses.length > 0 && dcStatuses.length > 0 && fsStatuses.length > 0)
      expect(tgStatuses[0]?.status).toBe('UNAVAILABLE')
      expect(dcStatuses[0]?.status).toBe('UNAVAILABLE')
      expect(fsStatuses[0]?.status).toBe('UNAVAILABLE')
      const warnCalls = [...warnSpy.mock.calls, ...(loggerWarnSpy?.mock.calls ?? [])].map((c) => String(c[0]))
      expect(warnCalls.some((m) => m.includes('UNAVAILABLE'))).toBe(true)

      // Provide services via Cordis plugins -> Telegram and Discord become ACTIVE and register on svc1
      const accessFork1 = ctx.plugin({ name: 'access-1', apply: (c) => { c.provide(ACCESS_SERVICE_KEY, svc1.access) } })
      const msgFork1 = ctx.plugin({ name: 'messaging-1', apply: (c) => { c.provide(MESSAGING_SERVICE_KEY, svc1.messaging) } })
      forks.push(msgFork1)
      await waitFor(() => svc1.ingresses.size === 3 && svc1.transports.size === 3)
      expect(tgStatuses.at(-1)?.status).toBe('ACTIVE')
      expect(dcStatuses.at(-1)?.status).toBe('ACTIVE')

      // Reload ACCESS_SERVICE_KEY plugin -> svc1 unregisters cleanly, svc2 automatically re-wires!
      accessFork1.dispose()
      await waitFor(() => svc1.ingresses.size === 0)
      expect(tgStatuses.at(-1)?.status).toBe('UNAVAILABLE')

      const accessFork2 = ctx.plugin({ name: 'access-2', apply: (c) => { c.provide(ACCESS_SERVICE_KEY, svc2.access) } })
      forks.push(accessFork2)
      await waitFor(() => svc2.ingresses.size === 3)
      expect(tgStatuses.at(-1)?.status).toBe('ACTIVE')

      // Independent toggle: stop ONLY Telegram while Discord and Feishu stay running!
      tgFork.dispose()
      await waitFor(() => !svc2.ingresses.has('channel-telegram') && !svc1.transports.has('telegram'))
      expect(svc2.ingresses.has('channel-discord')).toBe(true)
      expect(svc2.ingresses.has('channel-feishu')).toBe(true)
      expect(svc1.transports.has('discord')).toBe(true)
      expect(svc1.transports.has('feishu')).toBe(true)

      // Re-enable Telegram independently
      forks.push(
        ctx.plugin({
          name: 'tg-toggle-2',
          apply: (c) =>
            applyTelegram(c, {
              botId: 'bot42',
              botToken: 'tg_tok',
              dbPath: join(dir, 'tg.sqlite'),
              pollTimeoutSeconds: 0,
              retryDelayMs: 50,
              fetchImpl: idleFetch,
            }),
        }),
      )
      await waitFor(() => svc2.ingresses.has('channel-telegram') && svc1.transports.has('telegram'))
    } finally {
      for (const f of forks) f.dispose()
    }
  })

  it('enforces contiguous Telegram offset & ignored updates, Discord post-terminal cursor & DM retry, and Feishu post-handler ACK', async () => {
    // 1. Telegram: stops at UNAVAILABLE update 10 (does NOT advance past 10 when 11 is in same batch)
    // and advances past intentionally ignored update 20 (edited_message)
    const tgOffsets: number[] = []
    let tgBatch = 0
    const tgSrc = createTelegramPollingInboundSource({
      botToken: 'tg_cur_tok',
      pollTimeoutSeconds: 0,
      retryDelayMs: 5,
      fetchImpl: (async (_u: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { offset?: number }
        tgOffsets.push(body.offset ?? 0)
        tgBatch += 1
        if (tgBatch === 1) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                { update_id: 10, message: { message_id: 1, from: { id: 10001 }, chat: { id: 10001, type: 'private' }, text: 'a' } },
                { update_id: 11, message: { message_id: 2, from: { id: 10001 }, chat: { id: 10001, type: 'private' }, text: 'b' } },
              ],
            }),
            { status: 200 },
          )
        }
        if (tgBatch === 2) {
          return new Response(JSON.stringify({ ok: true, result: [{ update_id: 20, edited_message: { message_id: 3 } }] }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    const seenTg: number[] = []
    const stopTg = tgSrc.start(async (u) => {
      seenTg.push(u.updateId)
      if (u.updateId === 10) return { kind: 'rejected', code: 'UNAVAILABLE', externalNotice: 'x', message: 'transient' }
      return { kind: 'dispatched', requestId: `r_${u.updateId}` }
    })
    try {
      await waitFor(() => tgOffsets.length >= 3)
      expect(seenTg).toEqual([10])
      expect(tgOffsets.slice(0, 3)).toEqual([0, 0, 21])
    } finally {
      stopTg()
    }

    // 2. Discord: does not advance cursor past UNAVAILABLE msg 100, and retries failed DM recipient after 503
    let dmAttempts = 0
    let dmPolled = false
    const chAfterParams: Array<string | null> = []
    let failMsg100 = true
    const dcSrc = createDiscordPollingInboundSource({
      botToken: 'dc_cur_tok',
      pollChannelIds: ['990000000000000099'],
      dmRecipientIds: ['220000000000000022'],
      pollIntervalMs: 5,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.endsWith('/users/@me/channels')) {
          dmAttempts += 1
          if (dmAttempts === 1) return new Response('unavailable', { status: 503 })
          return new Response(JSON.stringify({ id: '770000000000000022', type: 1 }), { status: 200 })
        }
        if (url.includes('/channels/770000000000000022/messages')) {
          dmPolled = true
          return new Response(JSON.stringify([]), { status: 200 })
        }
        if (url.includes('/channels/990000000000000099/messages')) {
          chAfterParams.push(new URL(url).searchParams.get('after'))
          return new Response(
            JSON.stringify([
              { id: '101', channel_id: '990000000000000099', author: { id: '980000000000000002', bot: false }, content: 'second' },
              { id: '100', channel_id: '990000000000000099', author: { id: '980000000000000002', bot: false }, content: 'first' },
            ]),
            { status: 200 },
          )
        }
        return new Response('unexpected', { status: 500 })
      }) as unknown as typeof fetch,
    })
    const stopDc = dcSrc.start(async (ev) => {
      if (ev.kind === 'message' && ev.messageId === '100' && failMsg100) {
        failMsg100 = false
        return { kind: 'rejected', code: 'UNAVAILABLE', externalNotice: 'x', message: 'transient' }
      }
      return { kind: 'dispatched', requestId: `r_${ev.kind}` }
    })
    try {
      await waitFor(() => dmPolled && chAfterParams.length >= 3)
      expect(chAfterParams.slice(0, 3)).toEqual([null, null, '101'])
      expect(dmAttempts).toBeGreaterThanOrEqual(2)
      expect(dmPolled).toBe(true)
    } finally {
      stopDc()
    }

    // 3. Feishu: NEVER sends {code:200} ACK before onEvent settles, and skips ACK on UNAVAILABLE/throw
    const ackCount: number[] = []
    let releaseHandler!: () => void
    const heldGate = new Promise<void>((r) => {
      releaseHandler = r
    })
    const fsEventFrame = (id: string, seqId: bigint) =>
      encodeFeishuPbbp2Frame({
        seqId,
        logId: seqId,
        service: 42,
        method: 1,
        headers: [{ key: 'type', value: 'event' }],
        payload: new TextEncoder().encode(
          JSON.stringify({
            header: { event_id: id, event_type: 'im.message.receive_v1', app_id: 'cli_ack' },
            event: {
              sender: { sender_type: 'user', sender_id: { open_id: 'ou_ackhuman_001' } },
              message: { chat_id: 'oc_p2p_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
            },
          }),
        ),
      })
    let wsInstance: { emitFrame: (f: Uint8Array) => void } | undefined
    class ControlledWs extends EventTarget {
      readyState = 0
      binaryType = 'arraybuffer'
      constructor() {
        super()
        wsInstance = {
          emitFrame: (f) => {
            this.dispatchEvent(new MessageEvent('message', { data: f }))
          },
        }
        setTimeout(() => {
          this.readyState = 1
          this.dispatchEvent(new Event('open'))
        }, 1)
      }
      send() {
        ackCount.push(1)
      }
      close() {
        this.readyState = 3
      }
    }
    const fsSrc = createFeishuWebSocketInboundSource({
      appId: 'cli_ack',
      appSecret: 'fs_ack_sec',
      retryDelayMs: 50,
      wsImpl: ControlledWs as unknown as typeof WebSocket,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }),
          { status: 200 },
        )) as unknown as typeof fetch,
    })
    const stopFs = fsSrc.start({
      mode: 'websocket',
      async onEvent(ev) {
        if (ev.eventId === 'ev_held') {
          await heldGate
          return { kind: 'dispatched', requestId: 'r_held' }
        }
        if (ev.eventId === 'ev_unavail') {
          return { kind: 'rejected', code: 'UNAVAILABLE', externalNotice: 'x', message: 'transient' }
        }
        throw new Error('boom')
      },
      async onHttpWebhook() {
        return { kind: 'dispatched', requestId: 'unused' }
      },
    })
    try {
      await waitFor(() => wsInstance !== undefined)
      await new Promise((r) => setTimeout(r, 10))
      wsInstance!.emitFrame(fsEventFrame('ev_held', 1n))
      await new Promise((r) => setTimeout(r, 15))
      expect(ackCount.length).toBe(0)
      releaseHandler()
      await waitFor(() => ackCount.length === 1)

      wsInstance!.emitFrame(fsEventFrame('ev_unavail', 2n))
      wsInstance!.emitFrame(fsEventFrame('ev_throw', 3n))
      await new Promise((r) => setTimeout(r, 20))
      expect(ackCount.length).toBe(1)
    } finally {
      if (typeof stopFs === 'function') stopFs()
    }
  })
})
