/**
 * Contract tests for G3 `/pair <code>` channel pairing across `@conductable/channel-telegram`,
 * `@conductable/channel-discord`, and `@conductable/channel-feishu` (owner D325 / ADR-0013 Q3).
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { IngressId, IngressVerifierV1 } from '../../packages/api-v1/src/access/index.js'
import { conductableError, fail, ok, type ResultV1 } from '../../packages/api-v1/src/common/index.js'
import {
  ORGANIZATION_SERVICE_KEY,
  type ChannelEndpointPlatform,
  type EndpointRef,
  type OrganizationRegistryV1,
  type RedeemPairingCodeInputV1,
  type RedeemPairingCodeReceiptV1,
} from '../../packages/api-v1/src/organization/index.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FakeTelegramApiClient,
  apply as applyTelegram,
  createTelegramChannelRuntime,
} from '../../packages/channel-telegram/src/index.js'
import {
  FakeDiscordApiClient,
  apply as applyDiscord,
  createDiscordChannelRuntime,
} from '../../packages/channel-discord/src/index.js'
import {
  FakeFeishuApiClient,
  apply as applyFeishu,
  createFeishuChannelRuntime,
} from '../../packages/channel-feishu/src/index.js'
import { expandSecretForms } from '../smoke/channels.mjs'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

interface FakeCodeEntry {
  readonly code: string
  readonly channel: ChannelEndpointPlatform
  readonly participantId: string
  readonly expiresAt: number
  redeemed: boolean
}

function createFakePairingOrg(clock: () => number, opts?: { echoCodeInError?: boolean }) {
  const slots = new Map<ChannelEndpointPlatform, IngressVerifierV1>()
  const byId = new Set<IngressId>()
  const codes = new Map<string, FakeCodeEntry>()
  let redeemCalls = 0

  const registry: OrganizationRegistryV1 = {
    register: () => () => {},
    registerPairingIngress(channel, verifier) {
      if (slots.has(channel) || byId.has(verifier.id)) {
        throw conductableError('CONFLICT', `pairing ingress already registered for ${channel}`)
      }
      slots.set(channel, verifier)
      byId.add(verifier.id)
      return () => {
        slots.delete(channel)
        byId.delete(verifier.id)
      }
    },
    async redeemPairingCode(input: RedeemPairingCodeInputV1): Promise<ResultV1<RedeemPairingCodeReceiptV1>> {
      redeemCalls++
      const entry = codes.get(input.code)
      const echo = opts?.echoCodeInError
        ? ` raw=${input.code} b64=${Buffer.from(input.code).toString('base64')} hex=${Buffer.from(input.code).toString('hex')}`
        : ''
      if (!entry) return fail(conductableError('NOT_FOUND', `invalid pairing code${echo}`))
      if (entry.redeemed) return fail(conductableError('CONFLICT', `pairing code already redeemed${echo}`))
      if (clock() > entry.expiresAt) return fail(conductableError('CONFLICT', `pairing code expired${echo}`))

      const verifier = slots.get(entry.channel)
      if (!verifier || verifier.id !== input.credential.ingressId) {
        return fail(conductableError('FORBIDDEN', `wrong channel or unregistered ingress${echo}`))
      }
      const verified = await verifier.verify(input.credential)
      if (!verified) {
        return fail(conductableError('FORBIDDEN', `invalid channel identity assertion${echo}`))
      }
      entry.redeemed = true
      return ok({
        bindingId: `bind_${entry.channel}_1`,
        participantId: entry.participantId,
        endpointRef: verified.endpointRef as EndpointRef,
        epoch: 1,
      })
    },
  }

  return {
    registry,
    issue(channel: ChannelEndpointPlatform, participantId: string, ttlMs = 60_000): string {
      const code = `PAIR_${randomBytes(8).toString('hex')}`
      codes.set(code, { code, channel, participantId, expiresAt: clock() + ttlMs, redeemed: false })
      return code
    },
    getRedeemCalls: () => redeemCalls,
    hasSlot: (ch: ChannelEndpointPlatform) => slots.has(ch),
  }
}

function assertCodeAbsentFromDbAndText(dbPath: string, text: string, code: string) {
  const forms = expandSecretForms('pairingCode', code)
  for (const f of forms) {
    expect(text, `code form leaked in text`).not.toContain(f.needle)
  }
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`
    if (!existsSync(p)) continue
    const raw = readFileSync(p).toString('latin1')
    for (const f of forms) {
      expect(raw, `code form leaked in ${p}`).not.toContain(f.needle)
    }
  }
}

describe('G3 channel pairing contract (Telegram, Discord, Feishu)', () => {
  it('registers single-slot pairing ingress per channel via apply() and throws CONFLICT on duplicate', async () => {
    const now = 1_000_000
    const org = createFakePairingOrg(() => now)
    const dir = makeTempDir('conductable-pair-slot-')

    const ctx = new Context()
    const forks: Array<{ dispose(): void }> = [
      ctx.plugin({ name: 'org-slot', apply: (c) => { c.provide(ORGANIZATION_SERVICE_KEY, org.registry) } }),
    ]

    try {
      forks.push(
        ctx.plugin({ name: 'tg-1', apply: (c) => applyTelegram(c, { botId: 'bot1', dbPath: join(dir, 'tg1.sqlite') }) }),
        ctx.plugin({ name: 'dc-1', apply: (c) => applyDiscord(c, { appId: '120000000000000001', dbPath: join(dir, 'dc1.sqlite') }) }),
        ctx.plugin({ name: 'fs-1', apply: (c) => applyFeishu(c, { appId: 'cli_slot1', dbPath: join(dir, 'fs1.sqlite') }) }),
      )
      await new Promise((r) => setTimeout(r, 15))
      expect(org.hasSlot('telegram')).toBe(true)
      expect(org.hasSlot('discord')).toBe(true)
      expect(org.hasSlot('feishu')).toBe(true)

      // Direct duplicate registration for each channel throws CONFLICT
      for (const ch of ['telegram', 'discord', 'feishu'] as const) {
        let caught: unknown
        try {
          org.registry.registerPairingIngress!(ch, {
            id: `rogue-${ch}` as IngressId,
            accepts: ['channelIdentity'],
            verify: async () => undefined,
          })
        } catch (e) {
          caught = e
        }
        expect((caught as { code?: string })?.code).toBe('CONFLICT')
      }
    } finally {
      for (const f of forks.toReversed()) f.dispose()
      await new Promise((r) => setTimeout(r, 15))
    }
    expect(org.hasSlot('telegram')).toBe(false)
    expect(org.hasSlot('discord')).toBe(false)
    expect(org.hasSlot('feishu')).toBe(false)
  })

  it('Telegram: DM success, group refused, replay, expired, wrong channel, impostor, rate limit, and canary scan', async () => {
    let now = 2_000_000
    const dir = makeTempDir('conductable-pair-tg-')
    const dbPath = join(dir, 'tg.sqlite')
    const org = createFakePairingOrg(() => now, { echoCodeInError: true })
    const runtime = createTelegramChannelRuntime({
      botId: 'bot42',
      dbPath,
      apiClient: new FakeTelegramApiClient(),
      organization: org.registry,
      clock: () => now,
      pairingRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    })
    const disposeSlot = org.registry.registerPairingIngress!('telegram', runtime.ingressVerifier)

    const validCode = org.issue('telegram', 'p_human_1', 30_000)
    const expiredCode = org.issue('telegram', 'p_human_2', 5_000)
    const discordCode = org.issue('discord', 'p_human_3', 30_000)

    // Group refused without calling redeemPairingCode
    const groupRes = await runtime.handleInboundUpdate({
      updateId: 1,
      message: { messageId: 1, from: { id: 10001 }, chat: { id: -100999, type: 'supergroup' }, text: `/pair ${validCode}` },
    })
    expect(groupRes.kind).toBe('rejected')
    expect(groupRes.kind === 'rejected' && groupRes.code).toBe('FORBIDDEN')
    expect(groupRes.kind === 'rejected' && groupRes.externalNotice).toBe('Pairing is only available in a direct message.')
    expect(org.getRedeemCalls()).toBe(0)

    // Bot impostor refused before redemption
    const botRes = await runtime.handleInboundUpdate({
      updateId: 2,
      message: { messageId: 2, from: { id: 10001, isBot: true }, chat: { id: 10001, type: 'private' }, text: `/pair ${validCode}` },
    })
    expect(botRes.kind).toBe('rejected')
    expect(org.getRedeemCalls()).toBe(0)

    // DM success
    const okRes = await runtime.handleInboundUpdate({
      updateId: 3,
      message: { messageId: 3, from: { id: 10001 }, chat: { id: 10001, type: 'private' }, text: `/pair ${validCode}` },
    })
    expect(okRes).toEqual({ kind: 'paired', requestId: 'ch:tg:3', externalNotice: 'Pairing complete.' })

    // Replay returns generic failure notice (no oracle) and scrubs code
    const replayRes = await runtime.handleInboundUpdate({
      updateId: 4,
      message: { messageId: 4, from: { id: 10001 }, chat: { id: 10001, type: 'private' }, text: `/pair ${validCode}` },
    })
    expect(replayRes.kind).toBe('rejected')
    expect(replayRes.kind === 'rejected' && replayRes.externalNotice).toBe('Pairing failed.')

    // 3rd attempt in window hits per-sender rate limit (no extra redeem call)
    const beforeRl = org.getRedeemCalls()
    const rlRes = await runtime.handleInboundUpdate({
      updateId: 5,
      message: { messageId: 5, from: { id: 10001 }, chat: { id: 10001, type: 'private' }, text: `/pair ${validCode}` },
    })
    expect(rlRes.kind).toBe('rejected')
    expect(rlRes.kind === 'rejected' && rlRes.externalNotice).toBe('Pairing failed.')
    expect(org.getRedeemCalls()).toBe(beforeRl)

    // Advance past rate-limit window and expiredCode TTL
    now += 61_000
    const expRes = await runtime.handleInboundUpdate({
      updateId: 6,
      message: { messageId: 6, from: { id: 10001 }, chat: { id: 10001, type: 'private' }, text: `/pair ${expiredCode}` },
    })
    expect(expRes.kind).toBe('rejected')
    expect(expRes.kind === 'rejected' && expRes.externalNotice).toBe('Pairing failed.')

    // Wrong channel (discord code submitted on telegram) returns same generic notice
    const wrongChRes = await runtime.handleInboundUpdate({
      updateId: 7,
      message: { messageId: 7, from: { id: 10001 }, chat: { id: 10001, type: 'private' }, text: `/pair ${discordCode}` },
    })
    expect(wrongChRes.kind).toBe('rejected')
    expect(wrongChRes.kind === 'rejected' && wrongChRes.externalNotice).toBe('Pairing failed.')

    disposeSlot()
    runtime.dispose()
    const serialized = JSON.stringify([groupRes, botRes, okRes, replayRes, rlRes, expRes, wrongChRes])
    for (const c of [validCode, expiredCode, discordCode]) {
      assertCodeAbsentFromDbAndText(dbPath, serialized, c)
    }
  })

  it('Discord: DM success, group refused, replay, expired, wrong channel, impostor, rate limit, and canary scan', async () => {
    let now = 3_000_000
    const dir = makeTempDir('conductable-pair-dc-')
    const dbPath = join(dir, 'dc.sqlite')
    const org = createFakePairingOrg(() => now, { echoCodeInError: true })
    const runtime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: new FakeDiscordApiClient(),
      organization: org.registry,
      clock: () => now,
      pairingRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    })
    const disposeSlot = org.registry.registerPairingIngress!('discord', runtime.ingressVerifier)

    const validCode = org.issue('discord', 'p_human_dc', 30_000)
    const expiredCode = org.issue('discord', 'p_human_dc2', 5_000)
    const tgCode = org.issue('telegram', 'p_human_tg', 30_000)

    // Guild channel WITH guildId refused without calling redeemPairingCode
    const guildRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 1,
      messageId: 'm1',
      channelId: '990000000000000077',
      guildId: '550000000000000001',
      isDm: false,
      author: { id: '980000000000000002' },
      content: `/pair ${validCode}`,
    })
    expect(guildRes.kind).toBe('rejected')
    expect(guildRes.kind === 'rejected' && guildRes.externalNotice).toBe('Pairing is only available in a direct message.')
    expect(org.getRedeemCalls()).toBe(0)

    // Guild channel WITHOUT guildId (e.g. REST-polled guild message missing guild_id and isDm) MUST ALSO fail closed!
    const missingGuildIdRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 10,
      messageId: 'm1b',
      channelId: '990000000000000077',
      author: { id: '980000000000000002' },
      content: `/pair ${validCode}`,
    })
    expect(missingGuildIdRes.kind).toBe('rejected')
    expect(missingGuildIdRes.kind === 'rejected' && missingGuildIdRes.externalNotice).toBe('Pairing is only available in a direct message.')
    expect(org.getRedeemCalls()).toBe(0)

    // Bot impostor refused
    const botRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 2,
      messageId: 'm2',
      channelId: '770000000000000001',
      isDm: true,
      author: { id: '980000000000000002', bot: true },
      content: `/pair ${validCode}`,
    })
    expect(botRes.kind).toBe('rejected')
    expect(org.getRedeemCalls()).toBe(0)

    // DM success (positive isDm: true, no guildId)
    const okRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 3,
      messageId: 'm3',
      channelId: '770000000000000001',
      isDm: true,
      author: { id: '980000000000000002' },
      content: `/pair ${validCode}`,
    })
    expect(okRes).toEqual({ kind: 'paired', requestId: 'ch:dc:m3', externalNotice: 'Pairing complete.' })

    // Replay + rate limit
    const replayRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 4,
      messageId: 'm4',
      channelId: '770000000000000001',
      isDm: true,
      author: { id: '980000000000000002' },
      content: `/pair ${validCode}`,
    })
    expect(replayRes.kind === 'rejected' && replayRes.externalNotice).toBe('Pairing failed.')

    const beforeRl = org.getRedeemCalls()
    const rlRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 5,
      messageId: 'm5',
      channelId: '770000000000000001',
      isDm: true,
      author: { id: '980000000000000002' },
      content: `/pair ${validCode}`,
    })
    expect(rlRes.kind === 'rejected' && rlRes.externalNotice).toBe('Pairing failed.')
    expect(org.getRedeemCalls()).toBe(beforeRl)

    // Expired + wrong channel
    now += 61_000
    const expRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 6,
      messageId: 'm6',
      channelId: '770000000000000001',
      isDm: true,
      author: { id: '980000000000000002' },
      content: `/pair ${expiredCode}`,
    })
    expect(expRes.kind === 'rejected' && expRes.externalNotice).toBe('Pairing failed.')

    const wrongChRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 7,
      messageId: 'm7',
      channelId: '770000000000000001',
      isDm: true,
      author: { id: '980000000000000002' },
      content: `/pair ${tgCode}`,
    })
    expect(wrongChRes.kind === 'rejected' && wrongChRes.externalNotice).toBe('Pairing failed.')

    disposeSlot()
    runtime.dispose()
    const serialized = JSON.stringify([guildRes, missingGuildIdRes, botRes, okRes, replayRes, rlRes, expRes, wrongChRes])
    for (const c of [validCode, expiredCode, tgCode]) {
      assertCodeAbsentFromDbAndText(dbPath, serialized, c)
    }
  })

  it('Feishu: DM success, group refused, replay, expired, wrong channel, impostor, rate limit, and canary scan', async () => {
    let now = 4_000_000
    const dir = makeTempDir('conductable-pair-fs-')
    const dbPath = join(dir, 'fs.sqlite')
    const org = createFakePairingOrg(() => now, { echoCodeInError: true })
    const runtime = createFeishuChannelRuntime({
      appId: 'cli_pairA',
      dbPath,
      apiClient: new FakeFeishuApiClient(),
      organization: org.registry,
      clock: () => now,
      pairingRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    })
    const disposeSlot = org.registry.registerPairingIngress!('feishu', runtime.ingressVerifier)

    const validCode = org.issue('feishu', 'p_human_fs', 30_000)
    const expiredCode = org.issue('feishu', 'p_human_fs2', 5_000)
    const tgCode = org.issue('telegram', 'p_human_tg', 30_000)

    // Group refused
    const groupRes = await runtime.handleInboundEvent({
      kind: 'im.message.receive_v1',
      eventId: 'ev1',
      sequence: 1,
      chatId: 'oc_group_1',
      chatType: 'group',
      messageType: 'text',
      sender: { openId: 'ou_pairhuman_001', senderType: 'user' },
      content: JSON.stringify({ text: `/pair ${validCode}` }),
    })
    expect(groupRes.kind === 'rejected' && groupRes.externalNotice).toBe('Pairing is only available in a direct message.')
    expect(org.getRedeemCalls()).toBe(0)

    // Bot impostor refused
    const botRes = await runtime.handleInboundEvent({
      kind: 'im.message.receive_v1',
      eventId: 'ev2',
      sequence: 2,
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      sender: { openId: 'ou_pairhuman_001', senderType: 'bot' },
      content: JSON.stringify({ text: `/pair ${validCode}` }),
    })
    expect(botRes.kind).toBe('rejected')
    expect(org.getRedeemCalls()).toBe(0)

    // p2p DM success
    const okRes = await runtime.handleInboundEvent({
      kind: 'im.message.receive_v1',
      eventId: 'ev3',
      sequence: 3,
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      sender: { openId: 'ou_pairhuman_001', senderType: 'user' },
      content: JSON.stringify({ text: `/pair ${validCode}` }),
    })
    expect(okRes).toEqual({ kind: 'paired', requestId: 'ch:fs:ev3', externalNotice: 'Pairing complete.' })

    // Replay + rate limit
    const replayRes = await runtime.handleInboundEvent({
      kind: 'im.message.receive_v1',
      eventId: 'ev4',
      sequence: 4,
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      sender: { openId: 'ou_pairhuman_001', senderType: 'user' },
      content: JSON.stringify({ text: `/pair ${validCode}` }),
    })
    expect(replayRes.kind === 'rejected' && replayRes.externalNotice).toBe('Pairing failed.')

    const beforeRl = org.getRedeemCalls()
    const rlRes = await runtime.handleInboundEvent({
      kind: 'im.message.receive_v1',
      eventId: 'ev5',
      sequence: 5,
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      sender: { openId: 'ou_pairhuman_001', senderType: 'user' },
      content: JSON.stringify({ text: `/pair ${validCode}` }),
    })
    expect(rlRes.kind === 'rejected' && rlRes.externalNotice).toBe('Pairing failed.')
    expect(org.getRedeemCalls()).toBe(beforeRl)

    // Expired + wrong channel
    now += 61_000
    const expRes = await runtime.handleInboundEvent({
      kind: 'im.message.receive_v1',
      eventId: 'ev6',
      sequence: 6,
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      sender: { openId: 'ou_pairhuman_001', senderType: 'user' },
      content: JSON.stringify({ text: `/pair ${expiredCode}` }),
    })
    expect(expRes.kind === 'rejected' && expRes.externalNotice).toBe('Pairing failed.')

    const wrongChRes = await runtime.handleInboundEvent({
      kind: 'im.message.receive_v1',
      eventId: 'ev7',
      sequence: 7,
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      messageType: 'text',
      sender: { openId: 'ou_pairhuman_001', senderType: 'user' },
      content: JSON.stringify({ text: `/pair ${tgCode}` }),
    })
    expect(wrongChRes.kind === 'rejected' && wrongChRes.externalNotice).toBe('Pairing failed.')

    disposeSlot()
    runtime.dispose()
    const serialized = JSON.stringify([groupRes, botRes, okRes, replayRes, rlRes, expRes, wrongChRes])
    for (const c of [validCode, expiredCode, tgCode]) {
      assertCodeAbsentFromDbAndText(dbPath, serialized, c)
    }
  })

  it('preserves retry budget for redelivered DMs across UNAVAILABLE/throw and scrubs thrown redemption errors across all 3 adapters', async () => {
    const now = 5_000_000
    const dir = makeTempDir('conductable-pair-retry-')
    const org = createFakePairingOrg(() => now)

    const tgCode = org.issue('telegram', 'p_tg_r', 60_000)
    const dcCode = org.issue('discord', 'p_dc_r', 60_000)
    const fsCode = org.issue('feishu', 'p_fs_r', 60_000)

    const throwingOrg: OrganizationRegistryV1 = {
      register: () => () => {},
      async redeemPairingCode(input) {
        throw new Error(`db crashed on code=${input.code}`)
      },
    }

    // 1. Telegram: 5 retries while org absent + 1 throw with code canary -> still pairs on recovery with zero leak
    const tgDb = join(dir, 'tg-r.sqlite')
    const tgRt = createTelegramChannelRuntime({
      botId: 'bot42',
      dbPath: tgDb,
      apiClient: new FakeTelegramApiClient(),
      clock: () => now,
      pairingRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    })
    const dispTg = org.registry.registerPairingIngress!('telegram', tgRt.ingressVerifier)
    const tgUpdate = {
      updateId: 100,
      message: { messageId: 100, from: { id: 10001 }, chat: { id: 10001, type: 'private' as const }, text: `/pair ${tgCode}` },
    }
    for (let i = 0; i < 5; i++) {
      const r = await tgRt.handleInboundUpdate(tgUpdate)
      expect(r.kind === 'rejected' && r.code).toBe('UNAVAILABLE')
    }
    tgRt.setOrganization(throwingOrg)
    const tgThrowRes = await tgRt.handleInboundUpdate(tgUpdate)
    expect(tgThrowRes.kind === 'rejected' && tgThrowRes.code).toBe('UNAVAILABLE')
    expect(tgThrowRes.kind === 'rejected' && tgThrowRes.externalNotice).toBe('Pairing failed.')
    tgRt.setOrganization(org.registry)
    const tgOk = await tgRt.handleInboundUpdate(tgUpdate)
    expect(tgOk.kind).toBe('paired')
    dispTg()
    tgRt.dispose()
    assertCodeAbsentFromDbAndText(tgDb, JSON.stringify([tgThrowRes, tgOk]), tgCode)

    // 2. Discord: 5 retries while org absent + 1 throw with code canary -> still pairs on recovery with zero leak
    const dcDb = join(dir, 'dc-r.sqlite')
    const dcRt = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath: dcDb,
      apiClient: new FakeDiscordApiClient(),
      clock: () => now,
      pairingRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    })
    const dispDc = org.registry.registerPairingIngress!('discord', dcRt.ingressVerifier)
    const dcEvent = {
      kind: 'message' as const,
      sequence: 100,
      messageId: 'm_retry_1',
      channelId: '770000000000000001',
      isDm: true,
      author: { id: '980000000000000002' },
      content: `/pair ${dcCode}`,
    }
    for (let i = 0; i < 5; i++) {
      const r = await dcRt.handleInboundEvent(dcEvent)
      expect(r.kind === 'rejected' && r.code).toBe('UNAVAILABLE')
    }
    dcRt.setOrganization(throwingOrg)
    const dcThrowRes = await dcRt.handleInboundEvent(dcEvent)
    expect(dcThrowRes.kind === 'rejected' && dcThrowRes.code).toBe('UNAVAILABLE')
    expect(dcThrowRes.kind === 'rejected' && dcThrowRes.externalNotice).toBe('Pairing failed.')
    dcRt.setOrganization(org.registry)
    const dcOk = await dcRt.handleInboundEvent(dcEvent)
    expect(dcOk.kind).toBe('paired')
    dispDc()
    dcRt.dispose()
    assertCodeAbsentFromDbAndText(dcDb, JSON.stringify([dcThrowRes, dcOk]), dcCode)

    // 3. Feishu: 5 retries while org absent + 1 throw with code canary -> still pairs on recovery with zero leak
    const fsDb = join(dir, 'fs-r.sqlite')
    const fsRt = createFeishuChannelRuntime({
      appId: 'cli_retryA',
      dbPath: fsDb,
      apiClient: new FakeFeishuApiClient(),
      clock: () => now,
      pairingRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    })
    const dispFs = org.registry.registerPairingIngress!('feishu', fsRt.ingressVerifier)
    const fsEvent = {
      kind: 'im.message.receive_v1' as const,
      eventId: 'ev_retry_1',
      sequence: 100,
      chatId: 'oc_p2p_1',
      chatType: 'p2p' as const,
      messageType: 'text' as const,
      sender: { openId: 'ou_pairhuman_001', senderType: 'user' as const },
      content: JSON.stringify({ text: `/pair ${fsCode}` }),
    }
    for (let i = 0; i < 5; i++) {
      const r = await fsRt.handleInboundEvent(fsEvent)
      expect(r.kind === 'rejected' && r.code).toBe('UNAVAILABLE')
    }
    fsRt.setOrganization(throwingOrg)
    const fsThrowRes = await fsRt.handleInboundEvent(fsEvent)
    expect(fsThrowRes.kind === 'rejected' && fsThrowRes.code).toBe('UNAVAILABLE')
    expect(fsThrowRes.kind === 'rejected' && fsThrowRes.externalNotice).toBe('Pairing failed.')
    fsRt.setOrganization(org.registry)
    const fsOk = await fsRt.handleInboundEvent(fsEvent)
    expect(fsOk.kind).toBe('paired')
    dispFs()
    fsRt.dispose()
    assertCodeAbsentFromDbAndText(fsDb, JSON.stringify([fsThrowRes, fsOk]), fsCode)
  })
})
