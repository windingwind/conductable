/**
 * Contract tests for `@conductable/channel-feishu` (ADR-0013 Amendment A, R06, AUTH-02, D315).
 *
 * Covers:
 * - Canonical `feishu:<appId>:<openId>` and `EndpointAddressV1.accountId` (`<appId>:<openId>`) validation
 * - Feishu (`open.feishu.cn`) vs Lark (`open.larksuite.com`) allowlisted domain resolution
 * - WebSocket (default) + mandatory-encrypted HTTP webhook verification (startup guard, encrypted
 *   envelope, SHA-256 signature, ±300s freshness, full-window fail-closed nonce cache, AES-256-CBC
 *   decrypt, Verification Token, shared signed path for `im.message.receive_v1` & `card.action.trigger`)
 * - Bot-author drop, untrusted plain-text containment, structured card callback routing
 * - In-memory `tenant_access_token` acquisition, proactive refresh, and `dispose()` clearing
 * - Per-member `MemberReceiptV1[]` settlement (delivered, strict `om_*` validation, `in_doubt`,
 *   rate-limit `FS_RATE_LIMIT`, non-retryable 4xx, `FS_APP_MISMATCH` zero-I/O guard)
 * - Cross-account and same-`openId`/different-`appId` restart `deliver`/`reconcile` isolation
 * - Concurrent in-flight dedupe, restart dedupe, and unresolved-cursor watermark barrier
 * - 4-secret redaction (`appSecret`, `verificationToken`, `encryptKey`, `tenantAccessToken`) across
 *   errors, receipts, forwarded inbound text/callbacks, and SQLite persistence
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AccessCredentialV1,
  AccessServiceV1,
  BoundClientV1,
  IngressVerifierV1,
} from '../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
} from '../../packages/api-v1/src/common/index.js'
import type {
  DeliveryId,
  MessageId,
  OutboundDeliveryV1,
} from '../../packages/api-v1/src/messaging/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  FakeFeishuApiClient,
  FeishuAssertionStore,
  apply,
  buildFeishuEndpointRef,
  createFeishuChannelRuntime,
  createFeishuHttpClient,
  encryptFeishuPayloadForTest,
  name as pluginName,
  parseFeishuAccountId,
  parseFeishuEndpointRef,
  resolveFeishuBaseUrl,
  signFeishuWebhookForTest,
  type FeishuDecisionCallbackInput,
} from '../../packages/channel-feishu/src/index.js'

const tempDirs: string[] = []
function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'conductable-feishu-contract-'))
  tempDirs.push(dir)
  return join(dir, 'channel.sqlite')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeMockAccess(options?: {
  allowedEndpointRefs?: ReadonlySet<string>
  onSend?: (req: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: ReturnType<typeof conductableError> }>
}): {
  access: AccessServiceV1
  sentCommands: unknown[]
  getVerifier: () => IngressVerifierV1 | undefined
} {
  let verifier: IngressVerifierV1 | undefined
  const sentCommands: unknown[] = []
  const access: AccessServiceV1 = {
    register(kind: string, target: unknown) {
      if (kind === 'ingress') verifier = target as IngressVerifierV1
      return () => {
        if (kind === 'ingress' && verifier === target) verifier = undefined
      }
    },
    async authenticate(credential: AccessCredentialV1) {
      if (credential.kind !== 'channelIdentity' || !verifier) {
        return fail(conductableError('FORBIDDEN', 'unregistered ingress'))
      }
      const verified = await verifier.verify(credential)
      if (!verified) {
        return fail(conductableError('FORBIDDEN', 'invalid or replayed channel assertion'))
      }
      if (options?.allowedEndpointRefs && !options.allowedEndpointRefs.has(verified.endpointRef)) {
        return fail(conductableError('NOT_FOUND', 'unbound endpoint'))
      }
      const client = {
        principal: {
          participantId: 'p_human_1' as ParticipantId,
          endpointRef: verified.endpointRef,
        },
        messaging: {
          async command(_name: string, payload: unknown) {
            sentCommands.push(payload)
            if (options?.onSend) return options.onSend(payload)
            return ok({ accepted: true })
          },
        },
      } as unknown as BoundClientV1
      return ok(client)
    },
  } as unknown as AccessServiceV1
  return { access, sentCommands, getVerifier: () => verifier }
}

function makeOutbound(deliveryPrefix: string, texts: readonly string[]): OutboundDeliveryV1 {
  return {
    members: texts.map((text, idx) => ({
      deliveryId: (texts.length === 1 ? deliveryPrefix : `${deliveryPrefix}_${idx}`) as DeliveryId,
      message: {
        id: `msg_${deliveryPrefix}_${idx}` as MessageId,
        from: 'p_conductor' as ParticipantId,
        fromBindingEpoch: 1,
        to: 'p_human_1' as ParticipantId,
        scopeId: 'scope_root' as ScopeId,
        kind: 'direct' as const,
        content: [{ kind: 'text' as const, text }],
        delivery: 'wake' as const,
        state: 'accepted' as const,
        createdAt: 1_700_000_000_000 + idx,
      },
    })),
  } as unknown as OutboundDeliveryV1
}

function buildSignedEncryptedWebhook(params: {
  payload: Record<string, unknown>
  encryptKey: string
  timestampSec: number
  nonce: string
}) {
  const encrypted = encryptFeishuPayloadForTest(JSON.stringify(params.payload), params.encryptKey)
  const rawBody = JSON.stringify({ encrypt: encrypted })
  const timestamp = String(params.timestampSec)
  const signatureHex = signFeishuWebhookForTest(timestamp, params.nonce, params.encryptKey, rawBody)
  return { timestamp, nonce: params.nonce, signatureHex, rawBody }
}

describe('@conductable/channel-feishu contract (ADR-0013 Amendment A)', () => {
  it('validates canonical feishu:<appId>:<openId> and <appId>:<openId> accountId, rejecting oc_*/om_*/on_* and bare IDs', () => {
    expect(buildFeishuEndpointRef('cli_appA', 'ou_12345678abcd')).toBe('feishu:cli_appA:ou_12345678abcd')
    expect(parseFeishuEndpointRef('feishu:cli_appA:ou_12345678abcd')).toEqual({
      platform: 'feishu',
      appId: 'cli_appA',
      openId: 'ou_12345678abcd',
    })
    expect(parseFeishuAccountId('cli_appA:ou_12345678abcd')).toEqual({
      appId: 'cli_appA',
      openId: 'ou_12345678abcd',
    })

    for (const badId of ['oc_12345678abcd', 'om_12345678abcd', 'on_12345678abcd', '1234567890', 'ou_short']) {
      expect(() => buildFeishuEndpointRef('cli_appA', badId)).toThrow()
      expect(parseFeishuEndpointRef(`feishu:cli_appA:${badId}`)).toBeUndefined()
      expect(parseFeishuAccountId(`cli_appA:${badId}`)).toBeUndefined()
    }
    // Bare openId without appId is rejected for EndpointAddressV1.accountId
    expect(parseFeishuAccountId('ou_12345678abcd')).toBeUndefined()
    expect(parseFeishuAccountId('cli_appA:ou_12345678abcd:extra')).toBeUndefined()
  })

  it('resolves allowlisted Feishu and Lark domains and rejects unknown domains', () => {
    expect(resolveFeishuBaseUrl()).toBe('https://open.feishu.cn')
    expect(resolveFeishuBaseUrl('feishu')).toBe('https://open.feishu.cn')
    expect(resolveFeishuBaseUrl('lark')).toBe('https://open.larksuite.com')
    expect(() => resolveFeishuBaseUrl('evil.example' as never)).toThrow()
  })

  it('enforces single-use, app-scoped channelIdentity assertions', () => {
    let now = 1_700_000_000_000
    const store = new FeishuAssertionStore({ appId: 'cli_appA', clock: () => now, ttlMs: 5_000 })
    expect(() => store.mint('feishu:cli_other:ou_12345678abcd')).toThrow()
    expect(() => store.mint('telegram:bot1:12345')).toThrow()

    const a1 = store.mint('feishu:cli_appA:ou_12345678abcd')
    expect(store.consume(a1)).toEqual({ endpointRef: 'feishu:cli_appA:ou_12345678abcd' })
    // Single-use: replay returns undefined
    expect(store.consume(a1)).toBeUndefined()

    const a2 = store.mint('feishu:cli_appA:ou_12345678abcd')
    now += 6_000
    expect(store.consume(a2)).toBeUndefined()
    store.dispose()
  })

  it('refuses to start HTTP webhook mode without both Encrypt Key and Verification Token', () => {
    const dbPath = makeTempDb()
    const apiClient = new FakeFeishuApiClient()
    expect(() =>
      createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient, mode: 'http' }),
    ).toThrow(/encryptKey and verificationToken/)
    expect(() =>
      createFeishuChannelRuntime({
        appId: 'cli_appA',
        dbPath,
        apiClient,
        mode: 'http',
        encryptKey: 'k_only',
      }),
    ).toThrow(/encryptKey and verificationToken/)
    expect(() =>
      createFeishuChannelRuntime({
        appId: 'cli_appA',
        dbPath,
        apiClient,
        mode: 'http',
        verificationToken: 'v_only',
      }),
    ).toThrow(/encryptKey and verificationToken/)
  })

  it('enforces encrypted envelope, SHA-256 signature, ±300s freshness, fail-closed nonce cache, and Verification Token for both messages and card callbacks', async () => {
    const dbPath = makeTempDb()
    const apiClient = new FakeFeishuApiClient()
    const encryptKey = `ek_${randomBytes(12).toString('hex')}`
    const verificationToken = `vt_${randomBytes(12).toString('hex')}`
    let nowMs = 1_700_000_000_000
    const callbacks: FeishuDecisionCallbackInput[] = []
    const { access, sentCommands } = makeMockAccess({
      allowedEndpointRefs: new Set(['feishu:cli_appA:ou_12345678abcd']),
    })

    const runtime = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath,
      apiClient,
      access,
      mode: 'http',
      encryptKey,
      verificationToken,
      maxNonceCacheEntries: 2,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
      defaultScopeId: 'scope_root' as ScopeId,
      onDecisionCallback: async (_client, input) => {
        callbacks.push(input)
        return ok({ recorded: true })
      },
      clock: () => nowMs,
    })
    const unregister = access.register('ingress', runtime.ingressVerifier)

    try {
      // Direct handleInboundEvent is forbidden in http mode
      const directRes = await runtime.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_direct',
        sender: { openId: 'ou_12345678abcd', senderType: 'user' },
        content: JSON.stringify({ text: 'hello' }),
      })
      expect(directRes.kind).toBe('rejected')
      if (directRes.kind === 'rejected') expect(directRes.code).toBe('FORBIDDEN')

      const nowSec = Math.floor(nowMs / 1000)

      // 1. Unencrypted body rejected with FORBIDDEN
      const plainRaw = JSON.stringify({ header: { token: verificationToken, event_id: 'e1' }, event: {} })
      const plainSig = signFeishuWebhookForTest(String(nowSec), 'n_plain', encryptKey, plainRaw)
      const unencRes = await runtime.handleHttpWebhook({
        timestamp: String(nowSec),
        nonce: 'n_plain',
        signatureHex: plainSig,
        rawBody: plainRaw,
      })
      expect(unencRes.kind).toBe('rejected')
      if (unencRes.kind === 'rejected') expect(unencRes.code).toBe('FORBIDDEN')

      // 2. Valid encrypted + signed im.message.receive_v1 succeeds (plain text APPROVE stays text)
      const msgHook = buildSignedEncryptedWebhook({
        encryptKey,
        timestampSec: nowSec,
        nonce: 'n_msg_1',
        payload: {
          schema: '2.0',
          header: {
            event_id: 'evt_http_msg_1',
            event_type: 'im.message.receive_v1',
            token: verificationToken,
          },
          event: {
            sender: { sender_id: { open_id: 'ou_12345678abcd' }, sender_type: 'user' },
            message: {
              chat_id: 'oc_group_12345678',
              chat_type: 'group',
              message_type: 'text',
              content: JSON.stringify({ text: 'APPROVE dec_1' }),
            },
          },
        },
      })
      const okMsg = await runtime.handleHttpWebhook(msgHook)
      expect(okMsg).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:evt_http_msg_1') })
      expect(sentCommands).toHaveLength(1)
      expect(callbacks).toHaveLength(0)

      // 3. Replaying the same nonce is rejected with FORBIDDEN before dedupe
      const replayRes = await runtime.handleHttpWebhook(msgHook)
      expect(replayRes.kind).toBe('rejected')
      if (replayRes.kind === 'rejected') expect(replayRes.code).toBe('FORBIDDEN')

      // 4. Stale timestamp (>300s skew) rejected
      const staleHook = buildSignedEncryptedWebhook({
        encryptKey,
        timestampSec: nowSec - 301,
        nonce: 'n_stale',
        payload: {
          schema: '2.0',
          header: { event_id: 'evt_stale', event_type: 'im.message.receive_v1', token: verificationToken },
          event: {
            sender: { sender_id: { open_id: 'ou_12345678abcd' }, sender_type: 'user' },
            message: { message_type: 'text', content: JSON.stringify({ text: 'stale' }) },
          },
        },
      })
      const staleRes = await runtime.handleHttpWebhook(staleHook)
      expect(staleRes.kind).toBe('rejected')
      if (staleRes.kind === 'rejected') expect(staleRes.code).toBe('FORBIDDEN')

      // 5. Wrong Verification Token inside valid encrypted envelope rejected
      const badTokenHook = buildSignedEncryptedWebhook({
        encryptKey,
        timestampSec: nowSec,
        nonce: 'n_bad_vt',
        payload: {
          schema: '2.0',
          header: { event_id: 'evt_bad_vt', event_type: 'im.message.receive_v1', token: 'wrong_token' },
          event: {
            sender: { sender_id: { open_id: 'ou_12345678abcd' }, sender_type: 'user' },
            message: { message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
          },
        },
      })
      const badTokenRes = await runtime.handleHttpWebhook(badTokenHook)
      expect(badTokenRes.kind).toBe('rejected')
      if (badTokenRes.kind === 'rejected') expect(badTokenRes.code).toBe('FORBIDDEN')

      // 6. Nonce cache (maxEntries=2) is now full (n_msg_1 + n_bad_vt); third fresh nonce MUST fail closed!
      const fullHook = buildSignedEncryptedWebhook({
        encryptKey,
        timestampSec: nowSec,
        nonce: 'n_third_full',
        payload: {
          schema: '2.0',
          header: { event_id: 'evt_full', event_type: 'im.message.receive_v1', token: verificationToken },
          event: {
            sender: { sender_id: { open_id: 'ou_12345678abcd' }, sender_type: 'user' },
            message: { message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
          },
        },
      })
      const fullRes = await runtime.handleHttpWebhook(fullHook)
      expect(fullRes.kind).toBe('rejected')
      if (fullRes.kind === 'rejected') {
        expect(fullRes.code).toBe('FORBIDDEN')
        expect(fullRes.message).toContain('nonce cache full')
      }

      // 7. Advance clock past 300s window -> expired nonces prune, card.action.trigger succeeds on same signed path
      nowMs += 305_000
      const laterSec = Math.floor(nowMs / 1000)
      const cardHook = buildSignedEncryptedWebhook({
        encryptKey,
        timestampSec: laterSec,
        nonce: 'n_card_1',
        payload: {
          schema: '2.0',
          header: {
            event_id: 'evt_card_1',
            event_type: 'card.action.trigger',
            token: verificationToken,
          },
          event: {
            operator: { open_id: 'ou_12345678abcd' },
            token: 'raw_callback_token_must_not_persist',
            context: { open_chat_id: 'oc_group_12345678' },
            action: {
              value: {
                decisionId: 'dec_42',
                revision: 2,
                actionDigest: 'sha256:abc123',
                action: 'approve',
                reason: 'looks good',
              },
            },
          },
        },
      })
      const cardRes = await runtime.handleHttpWebhook(cardHook)
      expect(cardRes).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:card:evt_card_1') })
      expect(callbacks).toEqual([
        {
          requestId: asRequestId('ch:fs:card:evt_card_1'),
          decisionId: 'dec_42',
          revision: 2,
          actionDigest: 'sha256:abc123',
          action: 'approve',
          reason: 'looks good',
        },
      ])
      // Raw callback token never persisted in SQLite
      const dbBytes = readFileSync(dbPath, 'utf8')
      expect(dbBytes).not.toContain('raw_callback_token_must_not_persist')
    } finally {
      unregister()
      runtime.dispose()
    }
  })

  it('drops bot-authored messages and non-open_id senders before authentication', async () => {
    const dbPath = makeTempDb()
    const apiClient = new FakeFeishuApiClient()
    const { access, sentCommands } = makeMockAccess({
      allowedEndpointRefs: new Set(['feishu:cli_appA:ou_12345678abcd']),
    })
    const runtime = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath,
      apiClient,
      access,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
    })
    const unregister = access.register('ingress', runtime.ingressVerifier)

    try {
      const botRes = await runtime.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_bot_1',
        sender: { openId: 'ou_12345678abcd', senderType: 'app' },
        content: JSON.stringify({ text: 'bot echo' }),
      })
      expect(botRes.kind).toBe('rejected')
      if (botRes.kind === 'rejected') expect(botRes.code).toBe('FORBIDDEN')

      const chatIdSenderRes = await runtime.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_chat_sender',
        sender: { openId: 'oc_12345678abcd', senderType: 'user' },
        content: JSON.stringify({ text: 'chat id as sender' }),
      })
      expect(chatIdSenderRes.kind).toBe('rejected')
      if (chatIdSenderRes.kind === 'rejected') expect(chatIdSenderRes.code).toBe('FORBIDDEN')
      expect(sentCommands).toHaveLength(0)
    } finally {
      unregister()
      runtime.dispose()
    }
  })

  it('manages tenant_access_token in memory with proactive refresh and clears it on dispose()', async () => {
    let nowMs = 1_700_000_000_000
    let tokenCalls = 0
    const authHeaders: string[] = []
    const appSecret = `sec_${randomBytes(12).toString('hex')}`
    const tok1 = `t_live_${randomBytes(8).toString('hex')}`
    const tok2 = `t_live_${randomBytes(8).toString('hex')}`

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenCalls++
        const token = tokenCalls === 1 ? tok1 : tok2
        return new Response(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: token, expire: 120 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const hdrs = init?.headers as Record<string, string>
      authHeaders.push(hdrs['authorization'] ?? '')
      return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_real_${tokenCalls}0000001` } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const client = createFeishuHttpClient({
      appId: 'cli_appA',
      appSecret,
      domain: 'lark',
      fetchImpl,
      clock: () => nowMs,
      tokenRefreshMarginMs: 60_000,
    })

    const r1 = await client.sendMessage({
      receiveIdType: 'open_id',
      receiveId: 'ou_12345678abcd',
      msgType: 'text',
      content: JSON.stringify({ text: 'one' }),
    })
    expect(r1).toEqual({ kind: 'ok', messageId: 'om_real_10000001' })
    expect(tokenCalls).toBe(1)
    expect(client.getActiveTokenForRedaction?.()).toBe(tok1)

    // Within freshness window (30s elapsed, 90s remaining > 60s margin) -> reuses tok1
    nowMs += 30_000
    await client.sendMessage({
      receiveIdType: 'open_id',
      receiveId: 'ou_12345678abcd',
      msgType: 'text',
      content: JSON.stringify({ text: 'two' }),
    })
    expect(tokenCalls).toBe(1)

    // Past proactive refresh margin (70s elapsed, 50s remaining < 60s margin) -> refreshes to tok2
    nowMs += 40_000
    await client.sendMessage({
      receiveIdType: 'open_id',
      receiveId: 'ou_12345678abcd',
      msgType: 'text',
      content: JSON.stringify({ text: 'three' }),
    })
    expect(tokenCalls).toBe(2)
    expect(client.getActiveTokenForRedaction?.()).toBe(tok2)
    expect(authHeaders).toEqual([`Bearer ${tok1}`, `Bearer ${tok1}`, `Bearer ${tok2}`])

    // dispose() clears in-memory token
    client.dispose?.()
    expect(client.getActiveTokenForRedaction?.()).toBeUndefined()
  })

  it('settles per-member receipts (delivered, invalid om_*, in_doubt, rate-limit, 4xx) and enforces appId on deliver/reconcile across restarts', async () => {
    const dbPath = makeTempDb()
    const apiClient = new FakeFeishuApiClient()
    const rtA = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient })

    // 1. Cross-app and bare-openId deliveries perform ZERO network I/O and settle FS_APP_MISMATCH
    const foreignRes = await rtA.transport.deliver(
      { providerId: 'feishu', accountId: 'cli_appB:ou_12345678abcd' },
      makeOutbound('del_foreign', ['hi']),
    )
    expect(foreignRes[0]?.receipt).toEqual({ kind: 'failed', retryable: false, errorCode: 'FS_APP_MISMATCH' })
    const bareRes = await rtA.transport.deliver(
      { providerId: 'feishu', accountId: 'ou_12345678abcd' },
      makeOutbound('del_bare', ['hi']),
    )
    expect(bareRes[0]?.receipt).toEqual({ kind: 'failed', retryable: false, errorCode: 'FS_APP_MISMATCH' })
    expect(apiClient.sent).toHaveLength(0)

    // 2. Mixed batch: delivered + malformed message_id (in_doubt) + rate-limit (retryable) + 4xx (non-retryable)
    apiClient.enqueueResult({ kind: 'ok', messageId: 'om_valid_12345678' })
    apiClient.enqueueResult({ kind: 'ok', messageId: 'not_an_om_id' })
    apiClient.enqueueResult({ kind: 'rate_limited', retryAfterMs: 2000, message: 'code 99991400' })
    apiClient.enqueueResult({ kind: 'client_error', status: 400, feishuCode: 230002, message: 'bot not in chat' })
    const mixed = await rtA.transport.deliver(
      { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd', conversationId: 'oc_chat_12345678' },
      makeOutbound('del_mixed', ['m1', 'm2', 'm3', 'm4']),
    )
    expect(mixed.map((m) => m.receipt)).toEqual([
      { kind: 'delivered', externalReceiptId: 'om_valid_12345678' },
      { kind: 'in_doubt', reason: 'Feishu API returned invalid or unsafe message_id' },
      { kind: 'failed', retryable: true, errorCode: 'FS_RATE_LIMIT' },
      { kind: 'failed', retryable: false, errorCode: 'FS_230002' },
    ])
    expect(apiClient.sent[0]?.request.receiveIdType).toBe('chat_id')
    expect(apiClient.sent[0]?.request.receiveId).toBe('oc_chat_12345678')

    // 3. Clean delivered record for restart + cross-app / cross-account reconcile control
    apiClient.enqueueResult({ kind: 'ok', messageId: 'om_restart_00000001' })
    const cleanDel = await rtA.transport.deliver(
      { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' },
      makeOutbound('del_restart_1', ['hello']),
    )
    expect(cleanDel[0]?.receipt).toEqual({ kind: 'delivered', externalReceiptId: 'om_restart_00000001' })
    rtA.dispose()

    // Restart with SAME appId cli_appA -> exact match recovers delivered; other user returns in_doubt
    const rtA2 = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient: new FakeFeishuApiClient() })
    expect(
      await rtA2.transport.reconcile!('del_restart_1' as DeliveryId, {
        providerId: 'feishu',
        accountId: 'cli_appA:ou_12345678abcd',
      }),
    ).toEqual({ kind: 'delivered', externalReceiptId: 'om_restart_00000001' })
    expect(
      (
        await rtA2.transport.reconcile!('del_restart_1' as DeliveryId, {
          providerId: 'feishu',
          accountId: 'cli_appA:ou_otheruser9999',
        })
      ).kind,
    ).toBe('in_doubt')
    rtA2.dispose()

    // Restart with DIFFERENT appId cli_appB for the SAME openId -> MUST return in_doubt (never cli_appA's receipt!)
    const rtB = createFeishuChannelRuntime({ appId: 'cli_appB', dbPath, apiClient: new FakeFeishuApiClient() })
    expect(
      await rtB.transport.reconcile!('del_restart_1' as DeliveryId, {
        providerId: 'feishu',
        accountId: 'cli_appB:ou_12345678abcd',
      }),
    ).toEqual({ kind: 'in_doubt', reason: 'no persisted feishu correlation record' })
    expect(
      await rtB.transport.reconcile!('del_restart_1' as DeliveryId, {
        providerId: 'feishu',
        accountId: 'cli_appA:ou_12345678abcd',
      }),
    ).toEqual({ kind: 'in_doubt', reason: 'feishu appId mismatch' })
    rtB.dispose()
  })

  it('prevents cursor advancement past transiently failed earlier events and deduplicates concurrent/restarted events', async () => {
    const dbPath = makeTempDb()
    const apiClient = new FakeFeishuApiClient()
    let releaseEvent3!: () => void
    let event3Entered!: () => void
    const event3Gate = new Promise<void>((r) => {
      releaseEvent3 = r
    })
    const event3Started = new Promise<void>((r) => {
      event3Entered = r
    })

    const { access } = makeMockAccess({
      allowedEndpointRefs: new Set(['feishu:cli_appA:ou_12345678abcd']),
      onSend: async (req) => {
        const rec = req as { requestId: string }
        if (rec.requestId === 'ch:fs:evt_seq_3') {
          event3Entered()
          await event3Gate
          return fail(conductableError('UNAVAILABLE', 'transient downstream outage'))
        }
        return ok({ accepted: true })
      },
    })

    const rt1 = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath,
      apiClient,
      access,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
      defaultScopeId: 'scope_root' as ScopeId,
    })
    const unreg1 = access.register('ingress', rt1.ingressVerifier)

    try {
      // Seq 2 succeeds -> cursor = 2
      expect(
        await rt1.handleInboundEvent({
          kind: 'im.message.receive_v1',
          eventId: 'evt_seq_2',
          sequence: 2,
          sender: { openId: 'ou_12345678abcd', senderType: 'user' },
          content: JSON.stringify({ text: 'two' }),
        }),
      ).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:evt_seq_2') })
      expect(rt1.getLastSequence()).toBe(2)

      // Start seq 3 (holds in-flight)
      const p3 = rt1.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_seq_3',
        sequence: 3,
        sender: { openId: 'ou_12345678abcd', senderType: 'user' },
        content: JSON.stringify({ text: 'three' }),
      })
      await event3Started

      // Concurrent duplicate of seq 3 while in-flight -> duplicate
      expect(
        await rt1.handleInboundEvent({
          kind: 'im.message.receive_v1',
          eventId: 'evt_seq_3',
          sequence: 3,
          sender: { openId: 'ou_12345678abcd', senderType: 'user' },
          content: JSON.stringify({ text: 'three' }),
        }),
      ).toEqual({ kind: 'duplicate', eventId: 'evt_seq_3' })

      // Seq 4 succeeds while seq 3 is unresolved -> cursor MUST remain at 2 (not 4!)
      expect(
        await rt1.handleInboundEvent({
          kind: 'im.message.receive_v1',
          eventId: 'evt_seq_4',
          sequence: 4,
          sender: { openId: 'ou_12345678abcd', senderType: 'user' },
          content: JSON.stringify({ text: 'four' }),
        }),
      ).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:evt_seq_4') })
      expect(rt1.getLastSequence()).toBe(2)

      // Release seq 3 to fail with UNAVAILABLE -> cursor MUST STILL remain at 2!
      releaseEvent3()
      const r3 = await p3
      expect(r3.kind).toBe('rejected')
      expect(rt1.getLastSequence()).toBe(2)
    } finally {
      unreg1()
      rt1.dispose()
    }

    // Reopen after restart -> cursor is still 2 and evt_seq_4 is still deduplicated
    const rt2 = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath,
      apiClient: new FakeFeishuApiClient(),
      access,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
    })
    expect(rt2.getLastSequence()).toBe(2)
    expect(
      await rt2.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_seq_4',
        sequence: 4,
        sender: { openId: 'ou_12345678abcd', senderType: 'user' },
        content: JSON.stringify({ text: 'four' }),
      }),
    ).toEqual({ kind: 'duplicate', eventId: 'evt_seq_4' })
    rt2.dispose()
  })

  it('scrubs all four secrets (appSecret, verificationToken, encryptKey, tenantAccessToken) from errors, receipts, inbound text, callbacks, and SQLite', async () => {
    const dbPath = makeTempDb()
    const appSecret = `AS_${randomBytes(10).toString('hex')}`
    const verificationToken = `VT_${randomBytes(10).toString('hex')}`
    const encryptKey = `EK_${randomBytes(10).toString('hex')}`
    const tenantToken = `TT_${randomBytes(10).toString('hex')}`
    const allSecrets = [appSecret, verificationToken, encryptKey, tenantToken]

    const apiClient = new FakeFeishuApiClient(tenantToken)
    const { access, sentCommands } = makeMockAccess({
      allowedEndpointRefs: new Set(['feishu:cli_appA:ou_12345678abcd']),
    })
    const callbacks: FeishuDecisionCallbackInput[] = []
    const rt = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath,
      apiClient,
      access,
      appSecretForRedaction: appSecret,
      verificationToken,
      encryptKey,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
      defaultScopeId: 'scope_root' as ScopeId,
      onDecisionCallback: async (_c, input) => {
        callbacks.push(input)
        return ok({ ok: true })
      },
    })
    const unreg = access.register('ingress', rt.ingressVerifier)

    try {
      // 1. Outbound error containing all 4 secrets -> scrubbed in receipt & SQLite
      apiClient.enqueueResult(new Error(`boom ${appSecret} ${verificationToken} ${encryptKey} Bearer ${tenantToken}`))
      const outRes = await rt.transport.deliver(
        { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' },
        makeOutbound('del_canary', ['hi']),
      )
      const receiptStr = JSON.stringify(outRes)
      for (const secret of allSecrets) {
        expect(receiptStr).not.toContain(secret)
      }

      // 2. Inbound text containing all 4 secrets -> scrubbed before messaging.send
      await rt.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_secret_text',
        sender: { openId: 'ou_12345678abcd', senderType: 'user' },
        content: JSON.stringify({ text: `leak ${appSecret} ${verificationToken} ${encryptKey} ${tenantToken}` }),
      })
      const sentStr = JSON.stringify(sentCommands)
      for (const secret of allSecrets) {
        expect(sentStr).not.toContain(secret)
      }

      // 3. Card callback with secret in decisionId -> refused with INVALID before onDecisionCallback
      const badCb = await rt.handleInboundEvent({
        kind: 'card.action.trigger',
        eventId: 'evt_secret_cb',
        operatorOpenId: 'ou_12345678abcd',
        actionValue: {
          decisionId: `dec_${encryptKey}`,
          revision: 1,
          actionDigest: 'sha256:ok',
          action: 'approve',
        },
      })
      expect(badCb.kind).toBe('rejected')
      if (badCb.kind === 'rejected') expect(badCb.code).toBe('INVALID')
      expect(callbacks).toHaveLength(0)

      // 4. SQLite file on disk contains zero secrets
      const dbRaw = readFileSync(dbPath, 'utf8')
      for (const secret of allSecrets) {
        expect(dbRaw).not.toContain(secret)
      }
    } finally {
      unreg()
      rt.dispose()
    }
  })

  it('formats post and interactive card messages and wires Cordis plugin apply() registration and disposal', async () => {
    const dbPath = makeTempDb()
    const apiClient = new FakeFeishuApiClient()
    const rt = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient })

    try {
      const postOutbound: OutboundDeliveryV1 = {
        members: [
          {
            deliveryId: 'del_post_1' as DeliveryId,
            message: {
              id: 'msg_post_1' as MessageId,
              from: 'p_conductor' as ParticipantId,
              fromBindingEpoch: 1,
              to: 'p_human_1' as ParticipantId,
              scopeId: 'scope_root' as ScopeId,
              kind: 'direct',
              content: [{ kind: 'json', value: { feishuMsgType: 'post', title: 'Alert', text: 'Build ready' } }],
              delivery: 'wake',
              state: 'accepted',
              createdAt: 1_700_000_000_001,
            },
          },
          {
            deliveryId: 'del_card_1' as DeliveryId,
            message: {
              id: 'msg_card_1' as MessageId,
              from: 'p_conductor' as ParticipantId,
              fromBindingEpoch: 1,
              to: 'p_human_1' as ParticipantId,
              scopeId: 'scope_root' as ScopeId,
              kind: 'direct',
              content: [
                {
                  kind: 'json',
                  value: {
                    feishuMsgType: 'interactive',
                    card: { header: { title: { tag: 'plain_text', content: 'Approve deploy?' } } },
                  },
                },
              ],
              delivery: 'wake',
              state: 'accepted',
              createdAt: 1_700_000_000_002,
            },
          },
        ],
      } as unknown as OutboundDeliveryV1

      const res = await rt.transport.deliver(
        { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' },
        postOutbound,
      )
      expect(res.every((m) => m.receipt.kind === 'delivered')).toBe(true)
      expect(apiClient.sent[0]?.request.msgType).toBe('post')
      expect(apiClient.sent[1]?.request.msgType).toBe('interactive')
    } finally {
      rt.dispose()
    }

    // Cordis plugin apply() registration & disposal
    expect(pluginName).toBe('conductable-channel-feishu')
    const registeredIngresses: string[] = []
    const unregisteredIngresses: string[] = []
    const registeredTransports: string[] = []
    const unregisteredTransports: string[] = []
    let cleanupFn: (() => void) | undefined

    const fakeCtx = {
      get(key: string) {
        if (key === 'conductableAccessV1') {
          return {
            register(kind: string, target: { id: string }) {
              if (kind === 'ingress') registeredIngresses.push(target.id)
              return () => unregisteredIngresses.push(target.id)
            },
          }
        }
        if (key === 'conductableMessagingV1') {
          return {
            register(kind: string, target: { id: string }) {
              if (kind === 'endpoint') registeredTransports.push(target.id)
              return () => unregisteredTransports.push(target.id)
            },
          }
        }
        return undefined
      },
      effect(fn: () => () => void) {
        cleanupFn = fn()
      },
    }

    apply(fakeCtx as never, {
      appId: 'cli_appA',
      dbPath: makeTempDb(),
      apiClient: new FakeFeishuApiClient(),
    })
    expect(registeredIngresses).toEqual(['channel-feishu'])
    expect(registeredTransports).toEqual(['feishu'])
    cleanupFn?.()
    expect(unregisteredIngresses).toEqual(['channel-feishu'])
    expect(unregisteredTransports).toEqual(['feishu'])
  })
})
