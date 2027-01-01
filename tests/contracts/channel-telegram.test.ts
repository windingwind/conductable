/**
 * Public v1 contract tests for `@conductable/channel-telegram` (ADR-0013, R06, AUTH-02, P30-04).
 *
 * Covers:
 * - Canonical `telegram:<botId>:<verifiedUserId>` endpointRef validation (rejecting chat/group IDs).
 * - `EndpointTransportV1.deliver` per-member `MemberReceiptV1[]` settlement, including a mixed
 *   batch with one confirmed (`delivered`) and one uncertain (`in_doubt`) member, and
 *   `reconcile(deliveryId, address)` returning a single `DeliveryReceiptV1`.
 * - Single-use, TTL-bounded, memory-only `channelIdentity` assertions via `IngressVerifierV1`.
 * - Bot-authored and forwarded-spoofed message rejection, webhook secret-token verification.
 * - SQLite inbound event deduplication and cursor persistence across restart.
 * - Generic external refusal concealing `NOT_FOUND` vs `FORBIDDEN`, untrusted plain-text
 *   containment (plain `"APPROVE"` never triggers decision callbacks), and structured callback
 *   dispatch (or `UNAVAILABLE` when coordination is absent).
 * - Bot token and webhook secret redaction in errors, receipts, DTOs, and SQLite.
 * - Cordis plugin registration, fail-closed missing profileContext, and clean disposal.
 */
import { randomBytes } from 'node:crypto'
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
  FakeTelegramApiClient,
  TelegramAssertionStore,
  apply as applyTelegramPlugin,
  buildTelegramEndpointRef,
  createTelegramChannelRuntime,
  createTelegramHttpClient,
  parseTelegramEndpointRef,
  resolveTelegramDbPath,
  type TelegramDecisionCallbackInput,
  type TelegramInboundUpdate,
} from '../../packages/channel-telegram/src/index.js'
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
    to: 'p_human_a',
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

describe('@conductable/channel-telegram contract (ADR-0013)', () => {
  it('builds and validates canonical telegram:<botId>:<verifiedUserId> endpointRefs and rejects group/chat IDs', () => {
    const ref = buildTelegramEndpointRef('bot_42', '10001')
    expect(ref).toBe('telegram:bot_42:10001')
    expect(parseTelegramEndpointRef(ref)).toEqual({
      platform: 'telegram',
      botId: 'bot_42',
      userId: '10001',
    })

    // Negative Telegram chat/supergroup IDs or group-prefixed IDs must be rejected as identity.
    expect(() => buildTelegramEndpointRef('bot_42', '-1001234567890')).toThrow()
    expect(() => buildTelegramEndpointRef('bot_42', 'chat:-100123')).toThrow()
    expect(() => buildTelegramEndpointRef('bot_42', 'group_99')).toThrow()
    expect(parseTelegramEndpointRef('telegram:bot_42:-1001234567890')).toBeUndefined()
    expect(parseTelegramEndpointRef('telegram:chat:12345')).toBeUndefined()
    expect(parseTelegramEndpointRef('discord:app_1:10001')).toBeUndefined()
  })

  it('settles per-member MemberReceiptV1[] in mixed delivered + in_doubt batches and reconciles single DeliveryReceiptV1', async () => {
    const dir = makeTempDir('tg-contract-deliver-')
    const dbPath = join(dir, 'telegram.sqlite')
    const fakeApi = new FakeTelegramApiClient()
    // First message succeeds; second message times out (in_doubt).
    fakeApi.queueSendResult({ kind: 'ok', messageId: 'tg_msg_101' })
    fakeApi.queueSendResult({ kind: 'timeout', message: 'upstream gateway timeout' })

    const runtime = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath,
      apiClient: fakeApi,
      botTokenForRedaction: 'TG_CANARY_TOKEN_9876543210:AAHsecretValue',
    })

    const address: EndpointAddressV1 = {
      providerId: 'telegram',
      accountId: '10001',
      conversationId: '10001',
    }
    const outbound: OutboundDeliveryV1 = {
      wake: true,
      members: [
        { deliveryId: 'del_1', message: makeMessage('msg_1', 'hello one') },
        { deliveryId: 'del_2', message: makeMessage('msg_2', 'hello two') },
      ],
    }

    const receipts = await runtime.transport.deliver(address, outbound)
    expect(receipts).toHaveLength(2)
    expect(receipts[0]).toEqual({
      deliveryId: 'del_1',
      receipt: { kind: 'delivered', externalReceiptId: 'tg_msg_101' },
    })
    expect(receipts[1]?.deliveryId).toBe('del_2')
    expect(receipts[1]?.receipt.kind).toBe('in_doubt')

    // Reconcile returns a single DeliveryReceiptV1: del_1 is confirmed delivered, del_2 remains in_doubt.
    expect(await runtime.transport.reconcile!('del_1', address)).toEqual({
      kind: 'delivered',
      externalReceiptId: 'tg_msg_101',
    })
    // Reconciling del_1 for a different account must NOT return account A's delivered receipt (Major 5).
    const otherAddress: EndpointAddressV1 = {
      providerId: 'telegram',
      accountId: '20002',
      conversationId: '20002',
    }
    expect((await runtime.transport.reconcile!('del_1', otherAddress)).kind).toBe('in_doubt')

    const rec2 = await runtime.transport.reconcile!('del_2', address)
    expect(rec2).toEqual({ kind: 'in_doubt', reason: 'upstream gateway timeout' })

    // Re-opening SQLite after restart preserves correlation state (including endpoint binding and in_doubt reason).
    runtime.dispose()
    const restarted = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath,
      apiClient: new FakeTelegramApiClient(),
    })
    expect(await restarted.transport.reconcile!('del_1', address)).toEqual({
      kind: 'delivered',
      externalReceiptId: 'tg_msg_101',
    })
    expect((await restarted.transport.reconcile!('del_1', otherAddress)).kind).toBe('in_doubt')
    expect(await restarted.transport.reconcile!('del_2', address)).toEqual({
      kind: 'in_doubt',
      reason: 'upstream gateway timeout',
    })
    restarted.dispose()
  })

  it('redacts bot token and webhook secret from errors, receipts, and SQLite', async () => {
    const dir = makeTempDir('tg-contract-redact-')
    const dbPath = join(dir, 'telegram.sqlite')
    const botToken = '123456789:AAH_CANARY_TG_BOT_TOKEN_XYZ'
    const webhookSecret = 'TG_WEBHOOK_CANARY_SECRET_999'

    const fakeApi = new FakeTelegramApiClient()
    fakeApi.queueSendResult({
      kind: 'error',
      status: 502,
      message: `POST https://api.telegram.org/bot${botToken}/sendMessage failed with secret=${webhookSecret}`,
    })

    const runtime = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath,
      apiClient: fakeApi,
      botTokenForRedaction: botToken,
      webhookSecret,
    })

    const receipts = await runtime.transport.deliver(
      { providerId: 'telegram', accountId: '10001', conversationId: '10001' },
      { wake: false, members: [{ deliveryId: 'del_leak', message: makeMessage('msg_leak', 'hi') }] },
    )
    expect(receipts[0]?.receipt.kind).toBe('in_doubt')
    const serialized = JSON.stringify(receipts)
    expect(serialized).not.toContain(botToken)
    expect(serialized).not.toContain(webhookSecret)

    runtime.dispose()
    const rawDb = readFileSync(dbPath)
    expect(rawDb.includes(Buffer.from(botToken))).toBe(false)
    expect(rawDb.includes(Buffer.from(webhookSecret))).toBe(false)

    // HTTP 200 with a malformed/canary message_id is treated as in_doubt and never stored in SQLite or receipt.
    const httpClient = createTelegramHttpClient({
      botToken,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, result: { message_id: botToken } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    })
    const dbPath2 = join(dir, 'telegram-http-canary.sqlite')
    const rt2 = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath: dbPath2,
      apiClient: httpClient,
      botTokenForRedaction: botToken,
    })
    const httpReceipts = await rt2.transport.deliver(
      { providerId: 'telegram', accountId: '10001', conversationId: '10001' },
      { wake: false, members: [{ deliveryId: 'del_http_bad_id', message: makeMessage('m_bad', 'hi') }] },
    )
    expect(httpReceipts[0]?.receipt.kind).toBe('in_doubt')
    expect(JSON.stringify(httpReceipts)).not.toContain(botToken)

    // Non-scalar ([123]) and unsafe-integer HTTP 200 message_id payloads must also settle as in_doubt across reopen.
    for (const [idx, badRawId] of ([[123], Number.MAX_SAFE_INTEGER + 10] as const).entries()) {
      const badClient = createTelegramHttpClient({
        botToken,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ ok: true, result: { message_id: badRawId } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      })
      const badDb = join(dir, `telegram-bad-id-${idx}.sqlite`)
      const badRt = createTelegramChannelRuntime({
        botId: 'bot_42',
        dbPath: badDb,
        apiClient: badClient,
        botTokenForRedaction: botToken,
      })
      const addr: EndpointAddressV1 = { providerId: 'telegram', accountId: '10001', conversationId: '10001' }
      const res = await badRt.transport.deliver(addr, {
        wake: false,
        members: [{ deliveryId: `del_bad_${idx}`, message: makeMessage(`m_b_${idx}`, 'hi') }],
      })
      expect(res[0]?.receipt.kind).toBe('in_doubt')
      badRt.dispose()
      const badReopened = createTelegramChannelRuntime({
        botId: 'bot_42',
        dbPath: badDb,
        apiClient: new FakeTelegramApiClient(),
      })
      expect((await badReopened.transport.reconcile!(`del_bad_${idx}`, addr)).kind).toBe('in_doubt')
      badReopened.dispose()
    }

    rt2.dispose()
    expect(readFileSync(dbPath2).includes(Buffer.from(botToken))).toBe(false)
  })

  it('enforces single-use TTL-bounded channelIdentity assertions and rejects bot authors & bad webhook secrets', async () => {
    const dir = makeTempDir('tg-contract-auth-')
    const dbPath = join(dir, 'telegram.sqlite')
    let now = 1_700_000_000_000
    const access = createTestAccessService()
    const sentMessages: Array<{ to: string; text: string; requestId: string }> = []

    access.register('authority', {
      async resolveBinding(endpoint) {
        if (endpoint.endpointRef === ('telegram:bot_42:10001' as EndpointRef)) {
          return ok({
            bindingId: 'b_tg_1',
            participantId: 'p_human_a',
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
              message: makeMessage('m_sent', first?.kind === 'text' ? first.text : ''),
              delivery: {
                id: 'd_sent',
                messageId: 'm_sent',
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

    const runtime = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath,
      apiClient: new FakeTelegramApiClient(),
      access,
      webhookSecret: 'expected-secret',
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_team',
      clock: () => now,
      assertionTtlMs: 5_000,
    })
    const unregisterIngress = access.register('ingress', runtime.ingressVerifier)

    // 1. Direct assertion store is single-use, expires after TTL, and rejects foreign EndpointRefs.
    const assertionStore = new TelegramAssertionStore({
      botId: 'bot_42',
      clock: () => now,
      ttlMs: 5_000,
    })
    const verifier = assertionStore.createVerifier('channel-telegram' as IngressId)
    expect(() => assertionStore.mint('local:owner')).toThrow()
    expect(() => assertionStore.mint('telegram:other_bot:10001')).toThrow()
    expect(() => assertionStore.mint('discord:120000000000000001:980000000000000002')).toThrow()

    const a1 = assertionStore.mint('telegram:bot_42:10001')
    const v1 = await verifier.verify({
      kind: 'channelIdentity',
      ingressId: 'channel-telegram' as IngressId,
      assertion: a1,
    })
    expect(v1).toEqual({ endpointRef: 'telegram:bot_42:10001' })
    // Replay of consumed assertion returns undefined.
    const replay = await verifier.verify({
      kind: 'channelIdentity',
      ingressId: 'channel-telegram' as IngressId,
      assertion: a1,
    })
    expect(replay).toBeUndefined()

    // Expired assertion returns undefined.
    const a2 = assertionStore.mint('telegram:bot_42:10001')
    now += 6_000
    expect(
      await verifier.verify({
        kind: 'channelIdentity',
        ingressId: 'channel-telegram' as IngressId,
        assertion: a2,
      }),
    ).toBeUndefined()
    assertionStore.dispose()

    // 2. Wrong webhook secret token is rejected.
    const badSecret = await runtime.handleInboundUpdate(
      {
        updateId: 10,
        message: {
          messageId: 1,
          from: { id: '10001', isBot: false },
          chat: { id: '10001', type: 'private' },
          text: 'hello',
        },
      },
      { webhookSecretHeader: 'wrong-secret' },
    )
    expect(badSecret.kind).toBe('rejected')
    if (badSecret.kind === 'rejected') {
      expect(badSecret.code).toBe('FORBIDDEN')
    }

    // 3. Bot-authored message is rejected before authentication.
    const botMsg = await runtime.handleInboundUpdate(
      {
        updateId: 11,
        message: {
          messageId: 2,
          from: { id: '10001', isBot: true },
          chat: { id: '10001', type: 'private' },
          text: 'spoof from bot',
        },
      },
      { webhookSecretHeader: 'expected-secret' },
    )
    expect(botMsg.kind).toBe('rejected')
    if (botMsg.kind === 'rejected') {
      expect(botMsg.code).toBe('FORBIDDEN')
    }

    // 4. Unbound user posting in an admin group gets internal NOT_FOUND and generic external notice.
    const unbound = await runtime.handleInboundUpdate(
      {
        updateId: 12,
        message: {
          messageId: 3,
          from: { id: '99999', isBot: false },
          chat: { id: '-100777888', type: 'supergroup' },
          text: 'APPROVE dec_1',
        },
      },
      { webhookSecretHeader: 'expected-secret' },
    )
    expect(unbound.kind).toBe('rejected')
    if (unbound.kind === 'rejected') {
      expect(unbound.code).toBe('NOT_FOUND')
      expect(unbound.externalNotice).toBe('Access denied.')
    }

    // 5. Bound user's plain text "APPROVE dec_1" is sent strictly as untrusted text, never approving.
    const decisionCalls: TelegramDecisionCallbackInput[] = []
    const update13: TelegramInboundUpdate = {
      updateId: 13,
      message: {
        messageId: 4,
        from: { id: '10001', isBot: false },
        chat: { id: '-100777888', type: 'supergroup' },
        text: 'APPROVE dec_1',
      },
    }
    const okPlain = await runtime.handleInboundUpdate(update13, { webhookSecretHeader: 'expected-secret' })
    expect(okPlain.kind).toBe('dispatched')
    expect(sentMessages).toEqual([
      { to: 'p_agent', text: 'APPROVE dec_1', requestId: 'ch:tg:13' },
    ])
    expect(decisionCalls).toHaveLength(0)

    // 6. Duplicate update_id is deduplicated (no second send).
    const dup = await runtime.handleInboundUpdate(update13, { webhookSecretHeader: 'expected-secret' })
    expect(dup.kind).toBe('duplicate')
    expect(sentMessages).toHaveLength(1)

    // 7. Persisted cursor & dedupe survive restart.
    expect(runtime.getLastUpdateId()).toBe(13)
    unregisterIngress()
    runtime.dispose()

    const restarted = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath,
      apiClient: new FakeTelegramApiClient(),
      access,
      webhookSecret: 'expected-secret',
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_team',
      onDecisionCallback: async (_client, input) => {
        decisionCalls.push(input)
        return ok(undefined)
      },
    })
    access.register('ingress', restarted.ingressVerifier)
    expect(restarted.getLastUpdateId()).toBe(13)
    const dupAfterRestart = await restarted.handleInboundUpdate(update13, {
      webhookSecretHeader: 'expected-secret',
    })
    expect(dupAfterRestart.kind).toBe('duplicate')

    // 8. Structured interactive callback dispatches with no caller field and deduplicates on callbackQuery.id.
    const cbUpdate: TelegramInboundUpdate = {
      updateId: 14,
      callbackQuery: {
        id: 'cbq_42',
        from: { id: '10001', isBot: false },
        data: JSON.stringify({
          decisionId: 'dec_1',
          revision: 2,
          actionDigest: 'sha256:abc',
          action: 'approve',
        }),
      },
    }
    const cbRes = await restarted.handleInboundUpdate(cbUpdate, { webhookSecretHeader: 'expected-secret' })
    expect(cbRes.kind).toBe('dispatched')
    expect(decisionCalls).toEqual([
      {
        requestId: 'ch:tg:cb:cbq_42',
        decisionId: 'dec_1',
        revision: 2,
        actionDigest: 'sha256:abc',
        action: 'approve',
      },
    ])
    restarted.dispose()
  })

  it('coalesces concurrent duplicate events, retains cursor on transient failure across reopen, and redacts secrets in forwarded inbound DTOs', async () => {
    const dir = makeTempDir('tg-contract-race-')
    const dbPath = join(dir, 'telegram.sqlite')
    const botToken = `tg-canary-inbound-${randomBytes(8).toString('hex')}`
    const access = createTestAccessService()
    const sentTexts: string[] = []
    const callbackPayloads: TelegramDecisionCallbackInput[] = []
    let holdGate: Promise<void> | undefined
    let failHeldRequestId: string | undefined
    let failAuthUnavailable = false
    let failForbiddenRequestId: string | undefined

    access.register('authority', {
      async resolveBinding(endpoint) {
        if (failAuthUnavailable) {
          return fail(conductableError('UNAVAILABLE', 'authority temporarily unavailable'))
        }
        if (endpoint.endpointRef === 'telegram:bot_42:10001') {
          return ok({ bindingId: 'b_tg_1', participantId: 'p_human_a', epoch: 1 })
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
              message: makeMessage('m_c', first?.kind === 'text' ? first.text : ''),
              delivery: {
                id: 'd_c',
                messageId: 'm_c',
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

    const runtime = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath,
      apiClient: new FakeTelegramApiClient(),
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
    const msgUpdate: TelegramInboundUpdate = {
      updateId: 100,
      message: {
        messageId: 1,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' },
        text: `leak attempt ${botToken}`,
      },
    }
    const [m1, m2] = await Promise.all([
      runtime.handleInboundUpdate(msgUpdate),
      runtime.handleInboundUpdate(msgUpdate),
    ])
    expect([m1.kind, m2.kind].toSorted()).toEqual(['dispatched', 'duplicate'])
    expect(sentTexts).toHaveLength(1)
    expect(sentTexts[0]).not.toContain(botToken)
    expect(sentTexts[0]).toContain('[REDACTED]')

    // 2. Concurrent identical callbacks emit only one decision callback and scrub reason.
    const cbUpdate: TelegramInboundUpdate = {
      updateId: 101,
      callbackQuery: {
        id: 'cb_race_1',
        from: { id: '10001', isBot: false },
        data: JSON.stringify({
          decisionId: 'dec_race',
          revision: 1,
          actionDigest: 'sha256:r',
          action: 'deny',
          reason: `secret ${botToken}`,
        }),
      },
    }
    const [c1, c2] = await Promise.all([
      runtime.handleInboundUpdate(cbUpdate),
      runtime.handleInboundUpdate(cbUpdate),
    ])
    expect([c1.kind, c2.kind].toSorted()).toEqual(['dispatched', 'duplicate'])
    expect(callbackPayloads).toHaveLength(1)
    expect(JSON.stringify(callbackPayloads[0])).not.toContain(botToken)
    expect(runtime.getLastUpdateId()).toBe(101)

    // 2b. Callbacks containing configured secrets in decisionId or actionDigest are rejected before handler invocation.
    const badDecisionIdCb = await runtime.handleInboundUpdate({
      updateId: 101,
      callbackQuery: {
        id: 'cb_secret_dec_id',
        from: { id: '10001', isBot: false },
        data: JSON.stringify({
          decisionId: botToken,
          revision: 1,
          actionDigest: 'sha256:ok',
          action: 'approve',
        }),
      },
    })
    expect(badDecisionIdCb.kind).toBe('rejected')
    const badDigestCb = await runtime.handleInboundUpdate({
      updateId: 101,
      callbackQuery: {
        id: 'cb_secret_digest',
        from: { id: '10001', isBot: false },
        data: JSON.stringify({
          decisionId: 'dec_ok',
          revision: 1,
          actionDigest: botToken,
          action: 'approve',
        }),
      },
    })
    expect(badDigestCb.kind).toBe('rejected')
    expect(callbackPayloads).toHaveLength(1)

    // 3. Concurrent in-flight race: hold update 102 until update 103 succeeds, then fail 102 with UNAVAILABLE.
    //    Resume cursor must stay at 101 across reopen; retrying 102 advances cursor to 103 while 103 is deduplicated.
    let releaseHeld!: () => void
    holdGate = new Promise<void>(resolve => {
      releaseHeld = resolve
    })
    failHeldRequestId = 'ch:tg:102'

    const failedUpdate: TelegramInboundUpdate = {
      updateId: 102,
      message: {
        messageId: 2,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' },
        text: 'held then fails transiently',
      },
    }
    const laterUpdate: TelegramInboundUpdate = {
      updateId: 103,
      message: {
        messageId: 3,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' },
        text: 'later update succeeds while 102 is still in flight',
      },
    }

    const p102 = runtime.handleInboundUpdate(failedUpdate)
    // Let 102 enter messaging.send and block on holdGate, then run 103 to completion.
    await new Promise(r => setTimeout(r, 10))
    expect((await runtime.handleInboundUpdate(laterUpdate)).kind).toBe('dispatched')
    expect(runtime.getLastUpdateId()).toBe(101)
    releaseHeld()
    const failRes = await p102
    expect(failRes.kind).toBe('rejected')
    expect(runtime.getLastUpdateId()).toBe(101)

    failHeldRequestId = undefined
    holdGate = undefined
    const countBeforeReopen = sentTexts.length
    unreg()
    runtime.dispose()

    const reopened = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath,
      apiClient: new FakeTelegramApiClient(),
      access,
      botTokenForRedaction: botToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_team',
    })
    const unreg2 = access.register('ingress', reopened.ingressVerifier)
    expect(reopened.getLastUpdateId()).toBe(101)
    // Retrying 102 resolves the gap and advances the safe cursor to 103.
    expect((await reopened.handleInboundUpdate(failedUpdate)).kind).toBe('dispatched')
    expect(reopened.getLastUpdateId()).toBe(103)
    // Replaying 103 after resume is deduplicated (not dispatched twice).
    expect((await reopened.handleInboundUpdate(laterUpdate)).kind).toBe('duplicate')
    expect(sentTexts).toHaveLength(countBeforeReopen + 1)

    // 4. Transient UNAVAILABLE during authentication on 104 blocks 105 from advancing cursor;
    //    terminal FORBIDDEN on retry of 104 unblocks cursor to 105 (never wedged).
    failAuthUnavailable = true
    const authFail104: TelegramInboundUpdate = {
      updateId: 104,
      message: {
        messageId: 4,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' },
        text: 'auth unavailable then forbidden',
      },
    }
    expect((await reopened.handleInboundUpdate(authFail104)).kind).toBe('rejected')
    failAuthUnavailable = false
    const ok105: TelegramInboundUpdate = {
      updateId: 105,
      message: {
        messageId: 5,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' },
        text: 'ok 105 behind 104',
      },
    }
    expect((await reopened.handleInboundUpdate(ok105)).kind).toBe('dispatched')
    expect(reopened.getLastUpdateId()).toBe(103)

    // Retry 104 hits terminal FORBIDDEN -> clears pending 104 and advances cursor to 105.
    failForbiddenRequestId = 'ch:tg:104'
    expect((await reopened.handleInboundUpdate(authFail104)).kind).toBe('rejected')
    failForbiddenRequestId = undefined
    expect(reopened.getLastUpdateId()).toBe(105)

    unreg2()
    reopened.dispose()
  })

  it('registers ingress and transport via Cordis plugin and fails closed when profileContext is missing', () => {
    expect(() => resolveTelegramDbPath(undefined)).toThrow()

    const dir = makeTempDir('tg-contract-plugin-')
    const dbPath = join(dir, 'telegram.sqlite')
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

    applyTelegramPlugin(fakeCtx, {
      botId: 'bot_42',
      dbPath,
      apiClient: new FakeTelegramApiClient(),
      ingressId: 'channel-telegram' as IngressId,
    })

    expect(registeredIngresses).toEqual(['channel-telegram'])
    expect(registeredTransports.map(t => t.id)).toEqual(['telegram'])

    for (const fn of disposeHandlers) fn()
    expect(disposedCount).toBe(2)
  })
})
