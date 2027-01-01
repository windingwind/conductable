/**
 * Public v1 contract tests for `@conductable/channel-discord` (ADR-0013, R06, AUTH-02, P30-04).
 *
 * Covers:
 * - Canonical `discord:<appId>:<verifiedUserId>` endpointRef validation (rejecting guild/channel IDs).
 * - `EndpointTransportV1.deliver` per-member `MemberReceiptV1[]` settlement, including a mixed
 *   batch with one confirmed (`delivered`) and one uncertain (`in_doubt`) member, and
 *   `reconcile(deliveryId, address)` returning a single `DeliveryReceiptV1`.
 * - Single-use, TTL-bounded, memory-only `channelIdentity` assertions via `IngressVerifierV1`.
 * - Real Ed25519 signature verification for Discord webhook interactions (`verifyDiscordSignature`),
 *   bot-authored message rejection, and guild/channel ID isolation.
 * - SQLite inbound event deduplication and sequence cursor persistence across restart.
 * - Generic external refusal concealing `NOT_FOUND` vs `FORBIDDEN`, untrusted plain-text
 *   containment (plain `"APPROVE"` never triggers decision callbacks), and structured component
 *   interaction dispatch (or `UNAVAILABLE` when coordination is absent).
 * - Bot token redaction in errors, receipts, DTOs, and SQLite.
 * - Cordis plugin registration, fail-closed missing profileContext, and clean disposal.
 */
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type IngressId,
} from '../../packages/api-v1/src/access/index.js'
import {
  conductableError,
  fail,
  ok,
  type IsoTimestamp,
} from '../../packages/api-v1/src/common/index.js'
import {
  MESSAGING_SERVICE_KEY,
  type EndpointAddressV1,
  type EndpointTransportV1,
  type MessageRecordV1,
  type MessagingRegistryV1,
  type OutboundDeliveryV1,
  type SendRequestV1,
} from '../../packages/api-v1/src/messaging/index.js'
import type { EndpointRef } from '../../packages/api-v1/src/organization/index.js'
import {
  DiscordAssertionStore,
  FakeDiscordApiClient,
  apply as applyDiscordPlugin,
  buildDiscordEndpointRef,
  createDiscordChannelRuntime,
  createDiscordHttpClient,
  parseDiscordEndpointRef,
  resolveDiscordDbPath,
  verifyDiscordSignature,
  type DiscordDecisionCallbackInput,
  type DiscordInboundEvent,
} from '../../packages/channel-discord/src/index.js'
import { createTestAccessService } from './access-fixture.js'

const TEMP_ROOT = join(process.cwd(), 'artifacts', 'tmp')
const dirsToClean: string[] = []

function makeTempDir(prefix: string): string {
  mkdirSync(TEMP_ROOT, { recursive: true })
  const dir = mkdtempSync(join(TEMP_ROOT, prefix))
  dirsToClean.push(dir)
  return dir
}

afterEach(() => {
  while (dirsToClean.length > 0) {
    const dir = dirsToClean.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeMessage(id: string, text: string): MessageRecordV1 {
  return {
    id,
    from: 'p_agent',
    fromBindingEpoch: 1,
    to: 'p_human_b',
    scopeId: 'scope_team',
    correlationId: `corr_${id}`,
    kind: 'direct',
    content: [{ kind: 'text', text }],
    delivery: 'wake',
    priority: 0,
    hopCount: 0,
    createdAt: '2027-01-01T00:00:00.000Z' as IsoTimestamp,
  }
}

describe('@conductable/channel-discord contract (ADR-0013)', () => {
  it('builds and validates canonical discord:<appId>:<verifiedUserId> endpointRefs and rejects guild/channel IDs', () => {
    const ref = buildDiscordEndpointRef('120000000000000001', '980000000000000002')
    expect(ref).toBe('discord:120000000000000001:980000000000000002')
    expect(parseDiscordEndpointRef(ref)).toEqual({
      platform: 'discord',
      appId: '120000000000000001',
      userId: '980000000000000002',
    })

    // Guild/channel-prefixed or non-snowflake IDs must be rejected as identity.
    expect(() => buildDiscordEndpointRef('120000000000000001', 'guild:555')).toThrow()
    expect(() => buildDiscordEndpointRef('120000000000000001', 'channel_123')).toThrow()
    expect(parseDiscordEndpointRef('discord:120000000000000001:guild:555')).toBeUndefined()
    expect(parseDiscordEndpointRef('telegram:bot_1:10001')).toBeUndefined()
  })

  it('verifies Discord Ed25519 webhook signatures accurately', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    // Raw 32-byte Ed25519 public key (last 32 bytes of SPKI DER encoding).
    const spki = publicKey.export({ type: 'spki', format: 'der' })
    const rawPubHex = spki.subarray(spki.length - 32).toString('hex')

    const timestamp = '1700000000'
    const rawBody = '{"id":"int_1","type":3}'
    const signatureHex = sign(null, Buffer.from(timestamp + rawBody, 'utf8'), privateKey).toString('hex')

    expect(verifyDiscordSignature({ publicKeyHex: rawPubHex, timestamp, rawBody, signatureHex })).toBe(true)
    expect(verifyDiscordSignature({ publicKeyHex: rawPubHex, timestamp, rawBody: rawBody + ' ', signatureHex })).toBe(false)
    expect(verifyDiscordSignature({ publicKeyHex: rawPubHex, timestamp: '1700000001', rawBody, signatureHex })).toBe(false)
    expect(verifyDiscordSignature({ publicKeyHex: 'not-hex', timestamp, rawBody, signatureHex })).toBe(false)
  })

  it('settles per-member MemberReceiptV1[] in mixed delivered + in_doubt batches and reconciles single DeliveryReceiptV1', async () => {
    const dir = makeTempDir('dc-contract-deliver-')
    const dbPath = join(dir, 'discord.sqlite')
    const fakeApi = new FakeDiscordApiClient()
    fakeApi.queueSendResult({ kind: 'ok', messageId: 'dc_msg_201' })
    fakeApi.queueSendResult({ kind: 'timeout', message: 'discord gateway timeout' })

    const runtime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: fakeApi,
      botTokenForRedaction: 'MTIzNDU2Nzg5.CANARY_DC_TOKEN.SecretSig',
    })

    const address: EndpointAddressV1 = {
      providerId: 'discord',
      accountId: '980000000000000002',
      conversationId: 'dm_channel_77',
    }
    const outbound: OutboundDeliveryV1 = {
      wake: true,
      members: [
        { deliveryId: 'del_dc_1', message: makeMessage('msg_dc_1', 'hello discord 1') },
        { deliveryId: 'del_dc_2', message: makeMessage('msg_dc_2', 'hello discord 2') },
      ],
    }

    const receipts = await runtime.transport.deliver(address, outbound)
    expect(receipts).toHaveLength(2)
    expect(receipts[0]).toEqual({
      deliveryId: 'del_dc_1',
      receipt: { kind: 'delivered', externalReceiptId: 'dc_msg_201' },
    })
    expect(receipts[1]?.deliveryId).toBe('del_dc_2')
    expect(receipts[1]?.receipt.kind).toBe('in_doubt')

    expect(await runtime.transport.reconcile!('del_dc_1', address)).toEqual({
      kind: 'delivered',
      externalReceiptId: 'dc_msg_201',
    })
    // Reconciling del_dc_1 for a different account must NOT return account A's delivered receipt (Major 5).
    const otherAddress: EndpointAddressV1 = {
      providerId: 'discord',
      accountId: '980000000000000099',
      conversationId: 'dm_other',
    }
    expect((await runtime.transport.reconcile!('del_dc_1', otherAddress)).kind).toBe('in_doubt')

    expect(await runtime.transport.reconcile!('del_dc_2', address)).toEqual({
      kind: 'in_doubt',
      reason: 'discord gateway timeout',
    })

    runtime.dispose()
    const restarted = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: new FakeDiscordApiClient(),
    })
    expect(await restarted.transport.reconcile!('del_dc_1', address)).toEqual({
      kind: 'delivered',
      externalReceiptId: 'dc_msg_201',
    })
    expect((await restarted.transport.reconcile!('del_dc_1', otherAddress)).kind).toBe('in_doubt')
    expect(await restarted.transport.reconcile!('del_dc_2', address)).toEqual({
      kind: 'in_doubt',
      reason: 'discord gateway timeout',
    })
    restarted.dispose()
  })

  it('redacts bot token from errors, receipts, and SQLite', async () => {
    const dir = makeTempDir('dc-contract-redact-')
    const dbPath = join(dir, 'discord.sqlite')
    const botToken = 'MTIzNDU2Nzg5.CANARY_DC_BOT_TOKEN.SecretXYZ'

    const fakeApi = new FakeDiscordApiClient()
    fakeApi.queueSendResult({
      kind: 'error',
      status: 503,
      message: `Authorization: Bot ${botToken} failed upstream`,
    })

    const runtime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: fakeApi,
      botTokenForRedaction: botToken,
    })

    const receipts = await runtime.transport.deliver(
      { providerId: 'discord', accountId: '980000000000000002', conversationId: 'dm_77' },
      { wake: false, members: [{ deliveryId: 'del_leak', message: makeMessage('msg_leak', 'hi') }] },
    )
    expect(receipts[0]?.receipt.kind).toBe('in_doubt')
    expect(JSON.stringify(receipts)).not.toContain(botToken)

    runtime.dispose()
    const rawDb = readFileSync(dbPath)
    expect(rawDb.includes(Buffer.from(botToken))).toBe(false)

    // HTTP 200 with a malformed/canary id is treated as in_doubt and never stored in SQLite or receipt.
    const httpClient = createDiscordHttpClient({
      botToken,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ id: botToken }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    })
    const dbPath2 = join(dir, 'discord-http-canary.sqlite')
    const rt2 = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath: dbPath2,
      apiClient: httpClient,
      botTokenForRedaction: botToken,
    })
    const httpReceipts = await rt2.transport.deliver(
      { providerId: 'discord', accountId: '980000000000000002', conversationId: 'dm_77' },
      { wake: false, members: [{ deliveryId: 'del_dc_http_bad_id', message: makeMessage('m_bad', 'hi') }] },
    )
    expect(httpReceipts[0]?.receipt.kind).toBe('in_doubt')
    expect(JSON.stringify(httpReceipts)).not.toContain(botToken)
    rt2.dispose()
    expect(readFileSync(dbPath2).includes(Buffer.from(botToken))).toBe(false)
  })

  it('enforces single-use assertions, Ed25519 signature check, bot rejection, dedupe, plain-text containment, and component callbacks', async () => {
    const dir = makeTempDir('dc-contract-auth-')
    const dbPath = join(dir, 'discord.sqlite')
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const spki = publicKey.export({ type: 'spki', format: 'der' })
    const rawPubHex = spki.subarray(spki.length - 32).toString('hex')

    const access = createTestAccessService()
    const sentMessages: Array<{ to: string; text: string; requestId: string }> = []
    const decisionCalls: DiscordDecisionCallbackInput[] = []

    access.register('authority', {
      async resolveBinding(endpoint) {
        if (endpoint.endpointRef === ('discord:120000000000000001:980000000000000002' as EndpointRef)) {
          return ok({
            bindingId: 'b_dc_1',
            participantId: 'p_human_b',
            epoch: 1,
          })
        }
        return fail(conductableError('NOT_FOUND', `no binding for ${endpoint.endpointRef}`))
      },
      isBindingActive: () => true,
      ownerParticipant: () => 'p_owner',
      authorize: async () => ok(undefined),
      onBindingInvalidated: () => () => {},
    })
    access.register('view', {
      kind: 'messaging',
      open: () => ({
        query: async () => fail(conductableError('UNAVAILABLE', 'not used')),
        command: async (name, input) => {
          if (name === 'send') {
            const req = input as SendRequestV1
            const first = req.content[0]
            sentMessages.push({
              to: req.to,
              text: first?.kind === 'text' ? first.text : '',
              requestId: req.requestId,
            })
            return ok({
              message: makeMessage('m_dc_sent', first?.kind === 'text' ? first.text : ''),
              delivery: {
                id: 'd_dc_sent',
                messageId: 'm_dc_sent',
                recipientId: req.to,
                state: 'accepted',
                attempts: 0,
                createdAt: '2027-01-01T00:00:00.000Z' as IsoTimestamp,
                updatedAt: '2027-01-01T00:00:00.000Z' as IsoTimestamp,
              },
            } as never)
          }
          return fail(conductableError('UNAVAILABLE', 'not used'))
        },
        subscribe: () => () => {},
      }),
    })

    let now = 1_700_000_000_000
    const runtime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: new FakeDiscordApiClient(),
      access,
      publicKeyHex: rawPubHex,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_team',
      clock: () => now,
      onDecisionCallback: async (_client, input) => {
        decisionCalls.push(input)
        return ok(undefined)
      },
    })
    const unregisterIngress = access.register('ingress', runtime.ingressVerifier)

    // 0. Assertion store rejects foreign EndpointRefs and enforces single-use replay + TTL expiry via verifier.
    const dcStore = new DiscordAssertionStore({
      appId: '120000000000000001',
      clock: () => now,
      ttlMs: 5_000,
    })
    const dcVerifier = dcStore.createVerifier('channel-discord' as IngressId)
    expect(() => dcStore.mint('local:owner')).toThrow()
    expect(() => dcStore.mint('discord:999999999999999999:980000000000000002')).toThrow()
    expect(() => dcStore.mint('telegram:bot_42:10001')).toThrow()
    const dcAssertion1 = dcStore.mint('discord:120000000000000001:980000000000000002')
    expect(
      await dcVerifier.verify({
        kind: 'channelIdentity',
        ingressId: 'channel-discord' as IngressId,
        assertion: dcAssertion1,
      }),
    ).toEqual({
      endpointRef: 'discord:120000000000000001:980000000000000002',
    })
    // Replaying the same assertion is rejected.
    expect(
      await dcVerifier.verify({
        kind: 'channelIdentity',
        ingressId: 'channel-discord' as IngressId,
        assertion: dcAssertion1,
      }),
    ).toBeUndefined()
    // Expired assertion is rejected under the injected clock.
    const dcAssertion2 = dcStore.mint('discord:120000000000000001:980000000000000002')
    now += 6_000
    expect(
      await dcVerifier.verify({
        kind: 'channelIdentity',
        ingressId: 'channel-discord' as IngressId,
        assertion: dcAssertion2,
      }),
    ).toBeUndefined()
    dcStore.dispose()

    // 1. Bot-authored message rejected.
    const botRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 101,
      messageId: 'msg_bot_1',
      channelId: 'ch_admin_guild',
      guildId: 'guild_admin',
      author: { id: '980000000000000002', bot: true },
      content: 'spoof',
    })
    expect(botRes.kind).toBe('rejected')
    if (botRes.kind === 'rejected') {
      expect(botRes.code).toBe('FORBIDDEN')
    }

    // 2. Unbound user in an admin guild channel gets internal NOT_FOUND and generic external notice.
    const unboundRes = await runtime.handleInboundEvent({
      kind: 'message',
      sequence: 102,
      messageId: 'msg_unbound_1',
      channelId: 'ch_admin_guild',
      guildId: 'guild_admin',
      author: { id: '770000000000000099', bot: false },
      content: 'APPROVE dec_1',
    })
    expect(unboundRes.kind).toBe('rejected')
    if (unboundRes.kind === 'rejected') {
      expect(unboundRes.code).toBe('NOT_FOUND')
      expect(unboundRes.externalNotice).toBe('Access denied.')
    }

    // 3. Bound user's plain chat text "APPROVE dec_1" goes strictly to messaging.send, never decision callback.
    const plainEvent: DiscordInboundEvent = {
      kind: 'message',
      sequence: 103,
      messageId: 'msg_bound_1',
      channelId: 'ch_admin_guild',
      guildId: 'guild_admin',
      author: { id: '980000000000000002', bot: false },
      content: 'APPROVE dec_1',
    }
    const plainRes = await runtime.handleInboundEvent(plainEvent)
    expect(plainRes.kind).toBe('dispatched')
    expect(sentMessages).toEqual([
      { to: 'p_agent', text: 'APPROVE dec_1', requestId: 'ch:dc:msg_bound_1' },
    ])
    expect(decisionCalls).toHaveLength(0)

    // 4. Duplicate messageId is deduplicated.
    expect((await runtime.handleInboundEvent(plainEvent)).kind).toBe('duplicate')
    expect(sentMessages).toHaveLength(1)

    // 5. Webhook component interaction with invalid signature is rejected.
    const customIdPayload = JSON.stringify({
      decisionId: 'dec_2',
      revision: 1,
      actionDigest: 'sha256:def',
      action: 'deny',
      reason: 'not approved',
    })
    const fullSignedBody = JSON.stringify({
      id: 'int_99',
      member: { user: { id: '980000000000000002', bot: false } },
      data: { custom_id: customIdPayload },
      channel_id: 'ch_admin_guild',
      guild_id: 'guild_admin',
    })
    const ts = String(Math.floor(now / 1000))
    const badSigRes = await runtime.handleInboundEvent(
      {
        kind: 'interaction',
        interactionId: 'int_99',
        channelId: 'ch_admin_guild',
        guildId: 'guild_admin',
        user: { id: '980000000000000002', bot: false },
        customId: customIdPayload,
      },
      { webhookSignature: { timestamp: ts, rawBody: fullSignedBody, signatureHex: '00'.repeat(64) } },
    )
    expect(badSigRes.kind).toBe('rejected')
    if (badSigRes.kind === 'rejected') {
      expect(badSigRes.code).toBe('FORBIDDEN')
    }

    // 5b. Valid Ed25519 signature paired with mismatched caller-supplied event fields is rejected.
    const validSig = sign(null, Buffer.from(ts + fullSignedBody, 'utf8'), privateKey).toString('hex')
    const mismatchedRes = await runtime.handleInboundEvent(
      {
        kind: 'interaction',
        interactionId: 'int_99',
        channelId: 'ch_admin_guild',
        guildId: 'guild_admin',
        user: { id: '770000000000000099', bot: false },
        customId: JSON.stringify({
          decisionId: 'dec_2',
          revision: 1,
          actionDigest: 'sha256:def',
          action: 'approve',
        }),
      },
      { webhookSignature: { timestamp: ts, rawBody: fullSignedBody, signatureHex: validSig } },
    )
    expect(mismatchedRes.kind).toBe('rejected')
    if (mismatchedRes.kind === 'rejected') {
      expect(mismatchedRes.code).toBe('FORBIDDEN')
    }
    expect(decisionCalls).toHaveLength(0)

    // 5c. Valid Ed25519 signature with a stale timestamp (> 5 minutes old) is rejected.
    const staleTs = String(Math.floor(now / 1000) - 600)
    const staleSig = sign(null, Buffer.from(staleTs + fullSignedBody, 'utf8'), privateKey).toString('hex')
    const staleRes = await runtime.handleInboundEvent(
      {
        kind: 'interaction',
        interactionId: 'int_99',
        channelId: 'ch_admin_guild',
        guildId: 'guild_admin',
        user: { id: '980000000000000002', bot: false },
        customId: customIdPayload,
      },
      { webhookSignature: { timestamp: staleTs, rawBody: fullSignedBody, signatureHex: staleSig } },
    )
    expect(staleRes.kind).toBe('rejected')
    if (staleRes.kind === 'rejected') {
      expect(staleRes.code).toBe('FORBIDDEN')
    }
    expect(decisionCalls).toHaveLength(0)

    // 6. Valid Ed25519 signature over full interaction JSON with fresh timestamp dispatches decision callback.
    //    Unsigned sequence=9999 on the webhook interaction MUST NOT advance the gateway cursor (Major 3).
    const okIntRes = await runtime.handleInboundEvent(
      {
        kind: 'interaction',
        sequence: 9999,
        interactionId: 'int_99',
        channelId: 'ch_admin_guild',
        guildId: 'guild_admin',
        user: { id: '980000000000000002', bot: false },
        customId: customIdPayload,
      },
      { webhookSignature: { timestamp: ts, rawBody: fullSignedBody, signatureHex: validSig } },
    )
    expect(okIntRes.kind).toBe('dispatched')
    expect(decisionCalls).toEqual([
      {
        requestId: 'ch:dc:int:int_99',
        decisionId: 'dec_2',
        revision: 1,
        actionDigest: 'sha256:def',
        action: 'deny',
        reason: 'not approved',
      },
    ])

    // 7. Sequence cursor and inbound dedupe survive restart (with fresh event as positive control).
    expect(runtime.getLastSequence()).toBe(103)
    unregisterIngress()
    runtime.dispose()
    const restarted = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: new FakeDiscordApiClient(),
      access,
      publicKeyHex: rawPubHex,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_team',
      clock: () => now,
      onDecisionCallback: async (_client, input) => {
        decisionCalls.push(input)
        return ok(undefined)
      },
    })
    const unregisterRestarted = access.register('ingress', restarted.ingressVerifier)
    expect(restarted.getLastSequence()).toBe(103)
    expect((await restarted.handleInboundEvent(plainEvent)).kind).toBe('duplicate')
    expect(sentMessages).toHaveLength(1)

    const freshEvent: DiscordInboundEvent = {
      kind: 'message',
      sequence: 104,
      messageId: 'msg_bound_2',
      channelId: 'ch_admin_guild',
      guildId: 'guild_admin',
      author: { id: '980000000000000002', bot: false },
      content: 'hello after restart',
    }
    expect((await restarted.handleInboundEvent(freshEvent)).kind).toBe('dispatched')
    expect(sentMessages).toHaveLength(2)
    expect(restarted.getLastSequence()).toBe(104)
    unregisterRestarted()
    restarted.dispose()
  })

  it('coalesces concurrent duplicate events, retains cursor on transient failure across reopen, and redacts secrets in forwarded inbound DTOs', async () => {
    const dir = makeTempDir('dc-contract-race-')
    const dbPath = join(dir, 'discord.sqlite')
    const botToken = `dc-canary-inbound-${randomBytes(8).toString('hex')}`
    const access = createTestAccessService()
    const sentTexts: string[] = []
    const callbackPayloads: DiscordDecisionCallbackInput[] = []
    let holdGate: Promise<void> | undefined
    let failHeldRequestId: string | undefined
    let failAuthUnavailable = false
    let failForbiddenRequestId: string | undefined

    access.register('authority', {
      async resolveBinding(endpoint) {
        if (failAuthUnavailable) {
          return fail(conductableError('UNAVAILABLE', 'authority temporarily unavailable'))
        }
        if (endpoint.endpointRef === 'discord:120000000000000001:980000000000000002') {
          return ok({ bindingId: 'b_dc_1', participantId: 'p_human_b', epoch: 1 })
        }
        return fail(conductableError('NOT_FOUND', 'no binding'))
      },
      isBindingActive: () => true,
      ownerParticipant: () => 'p_owner',
      authorize: async () => ok(undefined),
      onBindingInvalidated: () => () => {},
    })
    access.register('view', {
      kind: 'messaging',
      open: () => ({
        query: async () => fail(conductableError('UNAVAILABLE', 'not used')),
        command: async (name, input) => {
          if (name === 'send') {
            const req = input as SendRequestV1
            if (failHeldRequestId === req.requestId && holdGate) {
              await holdGate
              return fail(conductableError('UNAVAILABLE', 'transient outbox failure'))
            }
            if (failForbiddenRequestId === req.requestId) {
              return fail(conductableError('FORBIDDEN', 'terminal policy denial'))
            }
            await new Promise(r => setTimeout(r, 15))
            const first = req.content[0]
            sentTexts.push(first?.kind === 'text' ? first.text : '')
            return ok({
              message: makeMessage('m_dc_c', first?.kind === 'text' ? first.text : ''),
              delivery: {
                id: 'd_dc_c',
                messageId: 'm_dc_c',
                recipientId: req.to,
                state: 'accepted',
                attempts: 0,
                createdAt: '2027-01-01T00:00:00.000Z' as IsoTimestamp,
                updatedAt: '2027-01-01T00:00:00.000Z' as IsoTimestamp,
              },
            } as never)
          }
          return fail(conductableError('UNAVAILABLE', 'not used'))
        },
        subscribe: () => () => {},
      }),
    })

    const runtime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: new FakeDiscordApiClient(),
      access,
      botTokenForRedaction: botToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_team',
      onDecisionCallback: async (_client, input) => {
        await new Promise(r => setTimeout(r, 15))
        callbackPayloads.push(input)
        return ok(undefined)
      },
    })
    const unreg = access.register('ingress', runtime.ingressVerifier)

    // 1. Concurrent identical messages emit only one messaging.send and scrub embedded canary secrets.
    const msgEvent: DiscordInboundEvent = {
      kind: 'message',
      sequence: 200,
      messageId: 'dc_race_msg_1',
      channelId: 'dm_77',
      author: { id: '980000000000000002', bot: false },
      content: `leak attempt ${botToken}`,
    }
    const [m1, m2] = await Promise.all([
      runtime.handleInboundEvent(msgEvent),
      runtime.handleInboundEvent(msgEvent),
    ])
    expect([m1.kind, m2.kind].toSorted()).toEqual(['dispatched', 'duplicate'])
    expect(sentTexts).toHaveLength(1)
    expect(sentTexts[0]).not.toContain(botToken)
    expect(sentTexts[0]).toContain('[REDACTED]')

    // 2. Concurrent identical component interactions emit only one decision callback and scrub reason.
    const intEvent: DiscordInboundEvent = {
      kind: 'interaction',
      interactionId: 'dc_race_int_1',
      user: { id: '980000000000000002', bot: false },
      customId: JSON.stringify({
        decisionId: 'dec_race',
        revision: 1,
        actionDigest: 'sha256:r',
        action: 'deny',
        reason: `secret ${botToken}`,
      }),
    }
    const [c1, c2] = await Promise.all([
      runtime.handleInboundEvent(intEvent),
      runtime.handleInboundEvent(intEvent),
    ])
    expect([c1.kind, c2.kind].toSorted()).toEqual(['dispatched', 'duplicate'])
    expect(callbackPayloads).toHaveLength(1)
    expect(JSON.stringify(callbackPayloads[0])).not.toContain(botToken)
    expect(runtime.getLastSequence()).toBe(200)

    // 2b. Callbacks containing configured secrets in decisionId or actionDigest are rejected before handler invocation.
    const badDecisionIdInt = await runtime.handleInboundEvent({
      kind: 'interaction',
      interactionId: 'dc_secret_dec_id',
      user: { id: '980000000000000002', bot: false },
      customId: JSON.stringify({
        decisionId: botToken,
        revision: 1,
        actionDigest: 'sha256:ok',
        action: 'approve',
      }),
    })
    expect(badDecisionIdInt.kind).toBe('rejected')
    const badDigestInt = await runtime.handleInboundEvent({
      kind: 'interaction',
      interactionId: 'dc_secret_digest',
      user: { id: '980000000000000002', bot: false },
      customId: JSON.stringify({
        decisionId: 'dec_ok',
        revision: 1,
        actionDigest: botToken,
        action: 'approve',
      }),
    })
    expect(badDigestInt.kind).toBe('rejected')
    expect(callbackPayloads).toHaveLength(1)

    // 3. Concurrent in-flight race: hold sequence 201 until sequence 202 succeeds, then fail 201 with UNAVAILABLE.
    //    Resume cursor must stay at 200 across reopen; retrying 201 advances cursor to 202 while 202 is deduplicated.
    let releaseHeld!: () => void
    holdGate = new Promise<void>(resolve => {
      releaseHeld = resolve
    })
    failHeldRequestId = 'ch:dc:dc_transient_fail_1'

    const failedEvent: DiscordInboundEvent = {
      kind: 'message',
      sequence: 201,
      messageId: 'dc_transient_fail_1',
      channelId: 'dm_77',
      author: { id: '980000000000000002', bot: false },
      content: 'held then fails transiently',
    }
    const laterEvent: DiscordInboundEvent = {
      kind: 'message',
      sequence: 202,
      messageId: 'dc_later_ok_1',
      channelId: 'dm_77',
      author: { id: '980000000000000002', bot: false },
      content: 'later message succeeds while 201 is still in flight',
    }

    const p201 = runtime.handleInboundEvent(failedEvent)
    await new Promise(r => setTimeout(r, 10))
    expect((await runtime.handleInboundEvent(laterEvent)).kind).toBe('dispatched')
    expect(runtime.getLastSequence()).toBe(200)
    releaseHeld()
    const failRes = await p201
    expect(failRes.kind).toBe('rejected')
    expect(runtime.getLastSequence()).toBe(200)

    failHeldRequestId = undefined
    holdGate = undefined
    const countBeforeReopen = sentTexts.length
    unreg()
    runtime.dispose()

    const reopened = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath,
      apiClient: new FakeDiscordApiClient(),
      access,
      botTokenForRedaction: botToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_team',
    })
    const unreg2 = access.register('ingress', reopened.ingressVerifier)
    expect(reopened.getLastSequence()).toBe(200)
    expect((await reopened.handleInboundEvent(failedEvent)).kind).toBe('dispatched')
    expect(reopened.getLastSequence()).toBe(202)
    expect((await reopened.handleInboundEvent(laterEvent)).kind).toBe('duplicate')
    expect(sentTexts).toHaveLength(countBeforeReopen + 1)

    // 4. Transient UNAVAILABLE during authentication on 203 blocks 204 from advancing cursor;
    //    terminal FORBIDDEN on retry of 203 unblocks cursor to 204 (never wedged).
    failAuthUnavailable = true
    const authFail203: DiscordInboundEvent = {
      kind: 'message',
      sequence: 203,
      messageId: 'dc_auth_fail_203',
      channelId: 'dm_77',
      author: { id: '980000000000000002', bot: false },
      content: 'auth unavailable then forbidden',
    }
    expect((await reopened.handleInboundEvent(authFail203)).kind).toBe('rejected')
    failAuthUnavailable = false
    const ok204: DiscordInboundEvent = {
      kind: 'message',
      sequence: 204,
      messageId: 'dc_ok_204',
      channelId: 'dm_77',
      author: { id: '980000000000000002', bot: false },
      content: 'ok 204 behind 203',
    }
    expect((await reopened.handleInboundEvent(ok204)).kind).toBe('dispatched')
    expect(reopened.getLastSequence()).toBe(202)

    // Retry 203 hits terminal FORBIDDEN -> clears pending 203 and advances cursor to 204.
    failForbiddenRequestId = 'ch:dc:dc_auth_fail_203'
    expect((await reopened.handleInboundEvent(authFail203)).kind).toBe('rejected')
    failForbiddenRequestId = undefined
    expect(reopened.getLastSequence()).toBe(204)

    unreg2()
    reopened.dispose()
  })

  it('registers ingress and transport via Cordis plugin and fails closed when profileContext is missing', () => {
    expect(() => resolveDiscordDbPath(undefined)).toThrow()

    const dir = makeTempDir('dc-contract-plugin-')
    const dbPath = join(dir, 'discord.sqlite')
    const registeredIngresses: string[] = []
    const registeredTransports: EndpointTransportV1[] = []
    let disposedCount = 0
    const disposeHandlers: Array<() => void> = []

    const fakeAccess: Partial<AccessServiceV1> = {
      register: ((kind: string, item: unknown) => {
        if (kind === 'ingress' && item && typeof item === 'object' && 'id' in item) {
          registeredIngresses.push(String((item as { id: string }).id))
        }
        return () => {
          disposedCount += 1
        }
      }) as AccessServiceV1['register'],
    }
    const fakeMessaging: Partial<MessagingRegistryV1> = {
      register: ((kind: string, item: EndpointTransportV1) => {
        if (kind === 'endpoint') registeredTransports.push(item)
        return () => {
          disposedCount += 1
        }
      }) as MessagingRegistryV1['register'],
    }

    const fakeCtx = {
      get(key: string) {
        if (key === ACCESS_SERVICE_KEY) return fakeAccess
        if (key === MESSAGING_SERVICE_KEY) return fakeMessaging
        return undefined
      },
      effect(cb: () => () => void) {
        const cleanup = cb()
        if (typeof cleanup === 'function') disposeHandlers.push(cleanup)
      },
    } as unknown as Context

    applyDiscordPlugin(fakeCtx, {
      appId: '120000000000000001',
      dbPath,
      apiClient: new FakeDiscordApiClient(),
      ingressId: 'channel-discord' as IngressId,
    })

    expect(registeredIngresses).toEqual(['channel-discord'])
    expect(registeredTransports.map(t => t.id)).toEqual(['discord'])

    for (const fn of disposeHandlers) fn()
    expect(disposedCount).toBe(2)
  })
})
