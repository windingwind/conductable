/**
 * Contract tests for `@conductable/channel-feishu` delivery, reconciliation, rate-limit backoff,
 * cursor watermark barriers (`UNAVAILABLE` & `IN_DOUBT`), and 4-secret redaction
 * (ADR-0013 §§A.4, A.5, A.7).
 */
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { asRequestId, conductableError, fail, ok } from '../../packages/api-v1/src/common/index.js'
import type { DeliveryId, MessageId, OutboundDeliveryV1 } from '../../packages/api-v1/src/messaging/index.js'
import type { ParticipantId, ScopeId } from '../../packages/api-v1/src/organization/index.js'
import {
  FakeFeishuApiClient,
  createFeishuChannelRuntime,
  createFeishuHttpClient,
  type FeishuDecisionCallbackInput,
} from '../../packages/channel-feishu/src/index.js'
import {
  createTempDbTracker,
  makeMockAccess,
  makeOutbound,
  readAllSqliteBytes,
} from './channel-feishu.helpers.js'

const { makeTempDb, cleanup } = createTempDbTracker()
afterEach(cleanup)

describe('@conductable/channel-feishu delivery, backoff, cursor & redaction (ADR-0013 §§A.4–A.5)', () => {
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

    nowMs += 30_000
    await client.sendMessage({
      receiveIdType: 'open_id',
      receiveId: 'ou_12345678abcd',
      msgType: 'text',
      content: JSON.stringify({ text: 'two' }),
    })
    expect(tokenCalls).toBe(1)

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

    client.dispose?.()
    expect(client.getActiveTokenForRedaction?.()).toBeUndefined()
  })

  it('settles per-member receipts (text/post/interactive), rejects appId mismatch with zero I/O, and isolates cross-app restart reconcile', async () => {
    const dbPath = makeTempDb()
    const apiClient = new FakeFeishuApiClient()
    const rtA = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient })

    // Zero network I/O on cross-app or bare openId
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

    // Mixed batch: delivered + malformed message_id (in_doubt) + rate-limit + non-retryable 4xx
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

    // Post + interactive card formatting
    const formattedOut: OutboundDeliveryV1 = {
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
            content: [{ kind: 'json', value: { feishuMsgType: 'post', title: 'Alert', text: 'Ready' } }],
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
                value: { feishuMsgType: 'interactive', card: { header: { title: { tag: 'plain_text', content: 'Approve?' } } } },
              },
            ],
            delivery: 'wake',
            state: 'accepted',
            createdAt: 1_700_000_000_002,
          },
        },
      ],
    } as unknown as OutboundDeliveryV1
    const fmtRes = await rtA.transport.deliver({ providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' }, formattedOut)
    expect(fmtRes.every((m) => m.receipt.kind === 'delivered')).toBe(true)
    expect(apiClient.sent.at(-2)?.request.msgType).toBe('post')
    expect(apiClient.sent.at(-1)?.request.msgType).toBe('interactive')

    // Restart + cross-app / cross-account reconcile control
    apiClient.enqueueResult({ kind: 'ok', messageId: 'om_restart_00000001' })
    await rtA.transport.deliver(
      { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' },
      makeOutbound('del_restart_1', ['hello']),
    )
    rtA.dispose()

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

    // Same openId under DIFFERENT appId -> in_doubt (never leaks cli_appA's receipt)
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

  it('never blindly resends after in_doubt uncertainty (including across reopen)', async () => {
    const dbPath = makeTempDb()
    const api1 = new FakeFeishuApiClient()
    api1.enqueueResult({ kind: 'timeout', message: 'upstream socket timeout' })
    const rt1 = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient: api1 })

    const addr = { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' }
    const out = makeOutbound('del_uncertain_1', ['deploy prod'])

    // First deliver -> timeout -> in_doubt (1 API call)
    const r1 = await rt1.transport.deliver(addr, out)
    expect(r1[0]?.receipt).toEqual({ kind: 'in_doubt', reason: 'upstream socket timeout' })
    expect(api1.sent).toHaveLength(1)

    // Second deliver for same (deliveryId, endpointRef) -> returns persisted in_doubt with ZERO new API calls
    const r2 = await rt1.transport.deliver(addr, out)
    expect(r2[0]?.receipt).toEqual({ kind: 'in_doubt', reason: 'upstream socket timeout' })
    expect(api1.sent).toHaveLength(1)
    rt1.dispose()

    // Reopen after restart -> third deliver ALSO returns persisted in_doubt with ZERO new API calls
    const api2 = new FakeFeishuApiClient()
    const rt2 = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient: api2 })
    const r3 = await rt2.transport.deliver(addr, out)
    expect(r3[0]?.receipt).toEqual({ kind: 'in_doubt', reason: 'upstream socket timeout' })
    expect(api2.sent).toHaveLength(0)
    rt2.dispose()
  })

  it('honors Retry-After backoff deadline from response time across reopen (64,999ms deferred, 65,000ms sent)', async () => {
    const dbPath = makeTempDb()
    let nowMs = 0
    let calls = 0
    const api = {
      async sendMessage() {
        calls++
        if (calls === 1) {
          nowMs += 5_000
          return { kind: 'rate_limited' as const, retryAfterMs: 60_000, message: 'HTTP 429' }
        }
        return { kind: 'ok' as const, messageId: 'om_after_backoff_1' }
      },
    }
    const addr = { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' }
    const out = makeOutbound('del_rl_1', ['rate limited msg'])

    const rt1 = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient: api, clock: () => nowMs })
    expect((await rt1.transport.deliver(addr, out))[0]?.receipt).toEqual({ kind: 'failed', retryable: true, errorCode: 'FS_RATE_LIMIT' })
    expect(calls).toBe(1)
    rt1.dispose()

    // Reopen SQLite: response settled at 5,000ms + 60,000ms => deadline is 65,000ms
    const rt2 = createFeishuChannelRuntime({ appId: 'cli_appA', dbPath, apiClient: api, clock: () => nowMs })
    try {
      nowMs = 64_999
      expect((await rt2.transport.deliver(addr, out))[0]?.receipt).toEqual({ kind: 'failed', retryable: true, errorCode: 'FS_RATE_LIMIT' })
      expect(calls).toBe(1)
      nowMs = 65_000
      expect((await rt2.transport.deliver(addr, out))[0]?.receipt).toEqual({ kind: 'delivered', externalReceiptId: 'om_after_backoff_1' })
      expect(calls).toBe(2)
    } finally {
      rt2.dispose()
    }
  })

  it('preserves unresolved cursor barrier for both UNAVAILABLE and IN_DOUBT across reopen and advances on successful retry', async () => {
    const dbPath = makeTempDb()
    let failMode: 'IN_DOUBT' | 'ok' = 'IN_DOUBT'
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
        if (rec.requestId === 'ch:fs:evt_seq_3' && failMode === 'IN_DOUBT') {
          event3Entered()
          await event3Gate
          return fail(conductableError('IN_DOUBT', 'downstream commit uncertain'))
        }
        return ok({ accepted: true })
      },
    })

    const rt1 = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath,
      apiClient: new FakeFeishuApiClient(),
      access,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
      defaultScopeId: 'scope_root' as ScopeId,
    })
    const unreg1 = access.register('ingress', rt1.ingressVerifier)

    try {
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

      // Concurrent duplicate of seq 3 while in-flight
      expect(
        await rt1.handleInboundEvent({
          kind: 'im.message.receive_v1',
          eventId: 'evt_seq_3',
          sequence: 3,
          sender: { openId: 'ou_12345678abcd', senderType: 'user' },
          content: JSON.stringify({ text: 'three' }),
        }),
      ).toEqual({ kind: 'duplicate', eventId: 'evt_seq_3' })

      // Seq 4 succeeds while seq 3 is held -> cursor stays 2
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

      // Release seq 3 to return IN_DOUBT -> cursor MUST remain at 2!
      releaseEvent3()
      const r3 = await p3
      expect(r3.kind).toBe('rejected')
      if (r3.kind === 'rejected') expect(r3.code).toBe('IN_DOUBT')
      expect(rt1.getLastSequence()).toBe(2)
    } finally {
      unreg1()
      rt1.dispose()
    }

    // Reopen after restart -> cursor is still 2, evt_seq_4 is deduplicated, and retrying seq 3 advances cursor to 4!
    failMode = 'ok'
    const rt2 = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath,
      apiClient: new FakeFeishuApiClient(),
      access,
      defaultTargetParticipantId: 'p_conductor' as ParticipantId,
      defaultScopeId: 'scope_root' as ScopeId,
    })
    const unreg2 = access.register('ingress', rt2.ingressVerifier)
    try {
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

      expect(
        await rt2.handleInboundEvent({
          kind: 'im.message.receive_v1',
          eventId: 'evt_seq_3',
          sequence: 3,
          sender: { openId: 'ou_12345678abcd', senderType: 'user' },
          content: JSON.stringify({ text: 'three retry' }),
        }),
      ).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:evt_seq_3') })
      expect(rt2.getLastSequence()).toBe(4)
    } finally {
      unreg2()
      rt2.dispose()
    }
  })

  it('scrubs all four secrets from errors, receipts, inbound text, callbacks, and flushed SQLite rows/files', async () => {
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
      apiClient.enqueueResult(new Error(`boom ${appSecret} ${verificationToken} ${encryptKey} Bearer ${tenantToken}`))
      const outRes = await rt.transport.deliver(
        { providerId: 'feishu', accountId: 'cli_appA:ou_12345678abcd' },
        makeOutbound('del_canary', ['hi']),
      )
      const receiptStr = JSON.stringify(outRes)
      for (const secret of allSecrets) expect(receiptStr).not.toContain(secret)

      await rt.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_secret_text',
        sender: { openId: 'ou_12345678abcd', senderType: 'user' },
        content: JSON.stringify({ text: `leak ${appSecret} ${verificationToken} ${encryptKey} ${tenantToken}` }),
      })
      const sentStr = JSON.stringify(sentCommands)
      for (const secret of allSecrets) expect(sentStr).not.toContain(secret)

      const badCb = await rt.handleInboundEvent({
        kind: 'card.action.trigger',
        eventId: 'evt_secret_cb',
        operatorOpenId: 'ou_12345678abcd',
        actionValue: {
          decisionId: `dec_${encryptKey}`,
          revision: 0,
          actionDigest: 'sha256:ok',
          action: 'approve',
        },
      })
      expect(badCb.kind).toBe('rejected')
      if (badCb.kind === 'rejected') expect(badCb.code).toBe('INVALID')
      expect(callbacks).toHaveLength(0)
    } finally {
      unreg()
      rt.dispose()
    }

    // Query persisted SQLite rows after close/checkpoint AND scan all SQLite files (.sqlite, -wal, -shm)
    const verifyDb = new DatabaseSync(dbPath)
    try {
      const rows = verifyDb.prepare('SELECT * FROM outbound_correlations').all()
      expect(rows).toHaveLength(1)
      const serializedRows = JSON.stringify(rows)
      for (const secret of allSecrets) expect(serializedRows).not.toContain(secret)
    } finally {
      verifyDb.close()
    }
    const diskBytes = readAllSqliteBytes(dbPath)
    for (const secret of allSecrets) expect(diskBytes).not.toContain(secret)
  })
})
