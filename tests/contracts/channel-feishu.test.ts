/**
 * Contract tests for `@conductable/channel-feishu` ingress, crypto, and plugin boundary
 * (ADR-0013 Amendment A, R06, AUTH-02, D315).
 *
 * Covers:
 * - Canonical `feishu:<appId>:<openId>` and `EndpointAddressV1.accountId` (`<appId>:<openId>`) validation
 * - Feishu (`open.feishu.cn`) vs Lark (`open.larksuite.com`) allowlisted domain resolution
 * - Single-use, app-scoped `channelIdentity` assertions
 * - Mandatory-encrypted HTTP webhook verification (startup guard, `{ encrypt }` envelope, SHA-256
 *   signature, ±300s freshness, fail-closed nonce cache, AES-256-CBC decrypt, Verification Token,
 *   `header.app_id` check, and `revision: 0` initial approval callback over the same signed path)
 * - Bot-author drop and non-`ou_*` rejection before authentication
 * - Cordis plugin `apply(ctx, config)` boundary wiring `FakeFeishuInboundSource` for both a message
 *   and a card callback, with clean disposal
 */
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { asRequestId, ok } from '../../packages/api-v1/src/common/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  FakeFeishuApiClient,
  FakeFeishuInboundSource,
  FeishuAssertionStore,
  apply,
  buildFeishuEndpointRef,
  createFeishuChannelRuntime,
  name as pluginName,
  parseFeishuAccountId,
  parseFeishuEndpointRef,
  resolveFeishuBaseUrl,
  signFeishuWebhookForTest,
  type FeishuDecisionCallbackInput,
} from '../../packages/channel-feishu/src/index.js'
import {
  buildSignedEncryptedWebhook,
  createTempDbTracker,
  makeMockAccess,
  readAllSqliteBytes,
} from './channel-feishu.helpers.js'

const { makeTempDb, cleanup } = createTempDbTracker()
afterEach(cleanup)

describe('@conductable/channel-feishu ingress & plugin boundary (ADR-0013 Amendment A)', () => {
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
      createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient, mode: 'http', encryptKey: 'k_only' }),
    ).toThrow(/encryptKey and verificationToken/)
    expect(() =>
      createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient, mode: 'http', verificationToken: 'v_only' }),
    ).toThrow(/encryptKey and verificationToken/)
  })

  it('enforces encrypted HTTP webhook security and accepts initial revision 0 card approvals over the same signed path', async () => {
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

      // 1. Unencrypted body rejected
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
            app_id: 'cli_appA',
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
      expect(await runtime.handleHttpWebhook(msgHook)).toEqual({
        kind: 'dispatched',
        requestId: asRequestId('ch:fs:evt_http_msg_1'),
      })
      expect(sentCommands).toHaveLength(1)
      expect(callbacks).toHaveLength(0)

      // 3. Replaying nonce rejected before dedupe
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

      // 5. Wrong Verification Token or wrong header.app_id rejected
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

      // 6. Nonce cache (maxEntries=2) is full -> third fresh nonce fails closed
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

      // 7. Advance clock past 300s -> expired nonces prune; initial revision 0 card approval succeeds
      nowMs += 305_000
      const laterSec = Math.floor(nowMs / 1000)
      const cardHook = buildSignedEncryptedWebhook({
        encryptKey,
        timestampSec: laterSec,
        nonce: 'n_card_rev0',
        payload: {
          schema: '2.0',
          header: {
            event_id: 'evt_card_rev0',
            event_type: 'card.action.trigger',
            token: verificationToken,
            app_id: 'cli_appA',
          },
          event: {
            operator: { open_id: 'ou_12345678abcd' },
            token: 'raw_callback_token_must_not_persist',
            context: { open_chat_id: 'oc_group_12345678' },
            action: {
              value: {
                decisionId: 'dec_initial_1',
                revision: 0,
                actionDigest: 'sha256:rev0digest',
                action: 'approve',
                reason: 'direct-to-human initial approval',
              },
            },
          },
        },
      })
      expect(await runtime.handleHttpWebhook(cardHook)).toEqual({
        kind: 'dispatched',
        requestId: asRequestId('ch:fs:card:evt_card_rev0'),
      })
      expect(callbacks).toEqual([
        {
          requestId: asRequestId('ch:fs:card:evt_card_rev0'),
          decisionId: 'dec_initial_1',
          revision: 0,
          actionDigest: 'sha256:rev0digest',
          action: 'approve',
          reason: 'direct-to-human initial approval',
        },
      ])

      // 8. Mismatched header.app_id rejected
      const wrongAppHook = buildSignedEncryptedWebhook({
        encryptKey,
        timestampSec: laterSec,
        nonce: 'n_wrong_app',
        payload: {
          schema: '2.0',
          header: {
            event_id: 'evt_wrong_app',
            event_type: 'im.message.receive_v1',
            token: verificationToken,
            app_id: 'cli_otherApp',
          },
          event: {
            sender: { sender_id: { open_id: 'ou_12345678abcd' }, sender_type: 'user' },
            message: { message_type: 'text', content: JSON.stringify({ text: 'wrong app' }) },
          },
        },
      })
      const wrongAppRes = await runtime.handleHttpWebhook(wrongAppHook)
      expect(wrongAppRes.kind).toBe('rejected')
      if (wrongAppRes.kind === 'rejected') expect(wrongAppRes.code).toBe('FORBIDDEN')
    } finally {
      unregister()
      runtime.dispose()
    }

    // Closed/flushed SQLite files never contain raw callback token
    expect(readAllSqliteBytes(dbPath)).not.toContain('raw_callback_token_must_not_persist')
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
      defaultScopeId: 'scope_root' as ScopeId,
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

  it('wires inbound message and card callback through apply(ctx, config) via FakeFeishuInboundSource and disposes cleanly', async () => {
    expect(pluginName).toBe('conductable-channel-feishu')
    const dbPath = makeTempDb()
    const inboundSource = new FakeFeishuInboundSource()
    const { access, sentCommands } = makeMockAccess({
      allowedEndpointRefs: new Set(['feishu:cli_appA:ou_12345678abcd']),
    })
    const callbacks: FeishuDecisionCallbackInput[] = []
    const registeredTransports: string[] = []
    const unregisteredTransports: string[] = []
    let cleanupFn: (() => void) | undefined

    const fakeCtx = {
      get(key: string) {
        if (key === 'conductableAccessV1') return access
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
      dbPath,
      apiClient: new FakeFeishuApiClient(),
      inboundSource,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
      defaultScopeId: 'scope_root' as ScopeId,
      onDecisionCallback: async (_c, input) => {
        callbacks.push(input)
        return ok({ settled: true })
      },
    })

    expect(inboundSource.isActive()).toBe(true)
    expect(registeredTransports).toEqual(['feishu'])

    // Dispatch both a message and a revision-0 card callback through the plugin-wired inbound source
    expect(
      await inboundSource.emitEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_plugin_msg_1',
        sender: { openId: 'ou_12345678abcd', senderType: 'user' },
        content: JSON.stringify({ text: 'hello via plugin boundary' }),
      }),
    ).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:evt_plugin_msg_1') })
    expect(sentCommands).toHaveLength(1)

    expect(
      await inboundSource.emitEvent({
        kind: 'card.action.trigger',
        eventId: 'evt_plugin_card_1',
        operatorOpenId: 'ou_12345678abcd',
        actionValue: {
          decisionId: 'dec_plugin_1',
          revision: 0,
          actionDigest: 'sha256:plugin0',
          action: 'approve',
        },
      }),
    ).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:card:evt_plugin_card_1') })
    expect(callbacks).toHaveLength(1)
    expect(callbacks[0]?.revision).toBe(0)

    // Dispose tears down source, transport, and ingress
    cleanupFn?.()
    expect(inboundSource.isActive()).toBe(false)
    expect(unregisteredTransports).toEqual(['feishu'])
    const afterDispose = await inboundSource.emitEvent({
      kind: 'im.message.receive_v1',
      eventId: 'evt_after_dispose',
      sender: { openId: 'ou_12345678abcd', senderType: 'user' },
      content: JSON.stringify({ text: 'stopped' }),
    })
    expect(afterDispose.kind).toBe('rejected')
    if (afterDispose.kind === 'rejected') expect(afterDispose.code).toBe('UNAVAILABLE')
  })

  it('preserves cursor barrier on local UNAVAILABLE (missing onDecisionCallback) across reopen and advances on retry', async () => {
    const dbPath = makeTempDb()
    const { access } = makeMockAccess({ allowedEndpointRefs: new Set(['feishu:cli_appA:ou_12345678abcd']) })
    const baseOpts = {
      appId: 'cli_appA',
      dbPath,
      apiClient: new FakeFeishuApiClient(),
      access,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
      defaultScopeId: 'scope_root' as ScopeId,
    }
    const card3 = {
      kind: 'card.action.trigger' as const,
      eventId: 'evt_loc_3',
      sequence: 3,
      operatorOpenId: 'ou_12345678abcd',
      actionValue: { decisionId: 'dec_1', revision: 0, actionDigest: 'sha256:a', action: 'approve' as const },
    }
    const rt1 = createFeishuChannelRuntime(baseOpts)
    const unreg1 = access.register('ingress', rt1.ingressVerifier)
    try {
      await rt1.handleInboundEvent({ kind: 'im.message.receive_v1', eventId: 'evt_loc_2', sequence: 2, sender: { openId: 'ou_12345678abcd', senderType: 'user' }, content: '{"text":"two"}' })
      const r3 = await rt1.handleInboundEvent(card3)
      expect(r3.kind === 'rejected' && r3.code).toBe('UNAVAILABLE')
      await rt1.handleInboundEvent({ kind: 'im.message.receive_v1', eventId: 'evt_loc_4', sequence: 4, sender: { openId: 'ou_12345678abcd', senderType: 'user' }, content: '{"text":"four"}' })
      expect(rt1.getLastSequence()).toBe(2)
    } finally {
      unreg1()
      rt1.dispose()
    }

    const rt2 = createFeishuChannelRuntime({ ...baseOpts, onDecisionCallback: async () => ok({ recorded: true }) })
    const unreg2 = access.register('ingress', rt2.ingressVerifier)
    try {
      expect(rt2.getLastSequence()).toBe(2)
      expect(await rt2.handleInboundEvent(card3)).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:card:evt_loc_3') })
      expect(rt2.getLastSequence()).toBe(4)
    } finally {
      unreg2()
      rt2.dispose()
    }
  })
})
