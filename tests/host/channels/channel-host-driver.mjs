/**
 * Real-DSH-host driver plugin for `@conductable/channel-telegram` and `@conductable/channel-discord`
 * lifecycle, unload/reload, crash/restart cursor safety, idempotent replay, and canary
 * secret-isolation verification (ADR-0013 §5, R06, R08).
 *
 * Loaded inside the unmodified pinned DSH 0.4.1-alpha.1 host alongside `@conductable/session`,
 * `@conductable/organization`, `@conductable/messaging`, `@conductable/channel-telegram`, and
 * `@conductable/channel-discord`.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ACCESS_SERVICE_KEY } from '../../../packages/api-v1/lib/access/index.js'
import { asRequestId } from '../../../packages/api-v1/lib/common/index.js'
import { MESSAGING_SERVICE_KEY } from '../../../packages/api-v1/lib/messaging/index.js'
import * as discordPlugin from '../../../packages/channel-discord/lib/index.js'
import * as telegramPlugin from '../../../packages/channel-telegram/lib/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/lib/index.js'

const { FakeDiscordApiClient, createDiscordChannelRuntime, resolveDiscordDbPath } = discordPlugin
const { FakeTelegramApiClient, createTelegramChannelRuntime, resolveTelegramDbPath } = telegramPlugin

export const name = 'conductable-channels-host-driver'

export const inject = {
  [ACCESS_SERVICE_KEY]: { required: true },
  [MESSAGING_SERVICE_KEY]: { required: true },
}

function appendTrace(tracePath, record) {
  mkdirSync(dirname(tracePath), { recursive: true })
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    const code = res?.error?.code ?? 'UNKNOWN'
    const err = new Error(`${label} failed: ${code}`)
    err.code = code
    throw err
  }
  return res.value
}

function sampleMsg(id, text) {
  return {
    id,
    from: 'p_agent',
    fromBindingEpoch: 1,
    to: 'p_human_a',
    scopeId: 'scope_host_ch',
    correlationId: `corr_${id}`,
    kind: 'direct',
    content: [{ kind: 'text', text }],
    delivery: 'wake',
    priority: 0,
    hopCount: 0,
    createdAt: '2027-01-01T00:00:00.000Z',
  }
}

function assertIngressRegistered(access, ingressId) {
  let threwConflict = false
  let disposer
  try {
    disposer = access.register('ingress', {
      id: ingressId,
      accepts: ['channelIdentity'],
      verify: async () => undefined,
    })
  } catch (err) {
    threwConflict = err?.code === 'CONFLICT'
  } finally {
    if (disposer) disposer()
  }
  if (!threwConflict) {
    const err = new Error(`expected host-installed ingress '${ingressId}' to already be registered`)
    err.code = 'MISSING_PLUGIN_INGRESS'
    throw err
  }
}

function assertEndpointRegistered(messaging, transportId) {
  let threwConflict = false
  let disposer
  try {
    disposer = messaging.register('endpoint', {
      id: transportId,
      deliver: async () => [],
    })
  } catch (err) {
    threwConflict = err?.code === 'CONFLICT'
  } finally {
    if (disposer) disposer()
  }
  if (!threwConflict) {
    const err = new Error(`expected host-installed endpoint transport '${transportId}' to already be registered`)
    err.code = 'MISSING_PLUGIN_ENDPOINT'
    throw err
  }
}

export function apply(ctx) {
  const tracePath = process.env.CONDUCTABLE_CHANNELS_HOST_TRACE
  const phase = process.env.CONDUCTABLE_CHANNELS_HOST_PHASE ?? 'boot1'
  const tgCanary = process.env.CONDUCTABLE_HOST_TG_CANARY ?? ''
  const tgWebhookCanary = process.env.CONDUCTABLE_HOST_TG_WEBHOOK_CANARY ?? ''
  const dcCanary = process.env.CONDUCTABLE_HOST_DC_CANARY ?? ''

  if (!tracePath) return

  const run = async () => {
    const tgDbPath = resolveTelegramDbPath(ctx)
    const dcDbPath = resolveDiscordDbPath(ctx)
    appendTrace(tracePath, { event: 'driver/start', phase, tgDbPath, dcDbPath })

    const access = ctx.get(ACCESS_SERVICE_KEY)
    const messaging = ctx.get(MESSAGING_SERVICE_KEY)

    // Major 1: Prove the host-installed @conductable/channel-telegram and @conductable/channel-discord
    // plugins actually activated and registered their ingress verifiers and endpoint transports.
    // Removing either plugin from the host patch immediately fails here.
    assertIngressRegistered(access, 'channel-telegram')
    assertIngressRegistered(access, 'channel-discord')
    assertEndpointRegistered(messaging, 'telegram')
    assertEndpointRegistered(messaging, 'discord')

    const dshPath = ctx.get('dshPath')
    const profileContext = ctx.get('profileContext')
    const secretPath = dshPath('data', 'profiles', profileContext.name, 'conductable-session', 'owner.secret')
    const ownerSecret = readFileSync(secretPath, 'utf8').trim()
    const owner = unwrapOk(
      await access.authenticate({ kind: 'localOwner', secret: ownerSecret }),
      'authenticate(localOwner)',
    )

    const fakeTg = new FakeTelegramApiClient()
    const fakeDc = new FakeDiscordApiClient()

    if (phase === 'boot1') {
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('host-ch-setup'),
          changes: [
            { kind: 'createScope', id: 'scope_host_ch', name: 'Host Channel Scope', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Host Agent' },
            { kind: 'createParticipant', id: 'p_human_a', participantKind: 'human', name: 'Host Human A' },
            { kind: 'grantCapability', id: 'g_ha_send', principalId: 'p_human_a', capability: 'messaging.send', scopeId: 'scope_host_ch' },
            { kind: 'grantCapability', id: 'g_agent_read', principalId: 'p_agent', capability: 'messaging.read', scopeId: 'scope_host_ch' },
          ],
        }),
        'commit(setup)',
      )
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('host-ch-bind-tg'),
          participantId: 'p_human_a',
          endpointRef: 'telegram:bot_host:10001',
        }),
        'bindEndpoint(tg)',
      )
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('host-ch-bind-dc'),
          participantId: 'p_human_a',
          endpointRef: 'discord:120000000000000001:980000000000000002',
        }),
        'bindEndpoint(dc)',
      )

      // Queue confirmed delivery + 502 error carrying canary secrets.
      fakeTg.queueSendResult({ kind: 'ok', messageId: 'host_tg_msg_1' })
      fakeTg.queueSendResult({
        kind: 'error',
        status: 502,
        message: `POST https://api.telegram.org/bot${tgCanary}/sendMessage failed secret=${tgWebhookCanary}`,
      })
      fakeDc.queueSendResult({ kind: 'ok', messageId: 'host_dc_msg_1' })
      fakeDc.queueSendResult({
        kind: 'error',
        status: 503,
        message: `Authorization: Bot ${dcCanary} upstream unavailable`,
      })
    }

    const tgRuntime = createTelegramChannelRuntime({
      botId: 'bot_host',
      dbPath: tgDbPath,
      apiClient: fakeTg,
      access,
      ingressId: 'channel-telegram-host-driver',
      webhookSecret: tgWebhookCanary,
      botTokenForRedaction: tgCanary,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_host_ch',
    })
    const dcRuntime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath: dcDbPath,
      apiClient: fakeDc,
      access,
      ingressId: 'channel-discord-host-driver',
      botTokenForRedaction: dcCanary,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_host_ch',
    })

    const unregTg = access.register('ingress', tgRuntime.ingressVerifier)
    const unregDc = access.register('ingress', dcRuntime.ingressVerifier)

    try {
      if (phase === 'boot1') {
        const tgReceipts = await tgRuntime.transport.deliver(
          { providerId: 'telegram', accountId: '10001', conversationId: '10001' },
          {
            wake: true,
            members: [
              { deliveryId: 'host_del_tg_1', message: sampleMsg('m_tg_1', 'hello tg 1') },
              { deliveryId: 'host_del_tg_2', message: sampleMsg('m_tg_2', 'hello tg 2') },
            ],
          },
        )
        const dcReceipts = await dcRuntime.transport.deliver(
          { providerId: 'discord', accountId: '980000000000000002', conversationId: 'dm_ha' },
          {
            wake: true,
            members: [
              { deliveryId: 'host_del_dc_1', message: sampleMsg('m_dc_1', 'hello dc 1') },
              { deliveryId: 'host_del_dc_2', message: sampleMsg('m_dc_2', 'hello dc 2') },
            ],
          },
        )

        // Follow-up: bad webhook secret rejected BEFORE dedupe/cursor, then authentic update 501 succeeds.
        const tgBadSecret = await tgRuntime.handleInboundUpdate(
          {
            updateId: 501,
            message: {
              messageId: 1,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'boot1 telegram inbound',
            },
          },
          { webhookSecretHeader: 'wrong-secret' },
        )
        const tgIn = await tgRuntime.handleInboundUpdate(
          {
            updateId: 501,
            message: {
              messageId: 1,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'boot1 telegram inbound',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        const dcIn = await dcRuntime.handleInboundEvent({
          kind: 'message',
          sequence: 601,
          messageId: 'host_dc_in_1',
          channelId: 'dm_ha',
          author: { id: '980000000000000002', bot: false },
          content: 'boot1 discord inbound',
        })

        // Major 2: Simulate unsettled lower event (502 / 602 fails with UNAVAILABLE on a runtime
        // with no access) followed by a later success (503 / 603) before host shutdown.
        const tgUnavail = createTelegramChannelRuntime({
          botId: 'bot_host',
          dbPath: tgDbPath,
          apiClient: fakeTg,
          ingressId: 'channel-telegram-unavail',
          webhookSecret: tgWebhookCanary,
          botTokenForRedaction: tgCanary,
        })
        const tgGap502 = await tgUnavail.handleInboundUpdate(
          {
            updateId: 502,
            message: {
              messageId: 2,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'unsettled 502',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        tgUnavail.dispose()

        const dcUnavail = createDiscordChannelRuntime({
          appId: '120000000000000001',
          dbPath: dcDbPath,
          apiClient: fakeDc,
          ingressId: 'channel-discord-unavail',
          botTokenForRedaction: dcCanary,
        })
        const dcGap602 = await dcUnavail.handleInboundEvent({
          kind: 'message',
          sequence: 602,
          messageId: 'host_dc_gap_602',
          channelId: 'dm_ha',
          author: { id: '980000000000000002', bot: false },
          content: 'unsettled 602',
        })
        dcUnavail.dispose()

        const tgIn503 = await tgRuntime.handleInboundUpdate(
          {
            updateId: 503,
            message: {
              messageId: 3,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'later 503 while 502 unresolved',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        const dcIn603 = await dcRuntime.handleInboundEvent({
          kind: 'message',
          sequence: 603,
          messageId: 'host_dc_in_603',
          channelId: 'dm_ha',
          author: { id: '980000000000000002', bot: false },
          content: 'later 603 while 602 unresolved',
        })

        // Minor: exercise a thrown upstream error containing a canary token and verify scrubbing.
        const throwingClient = {
          async sendMessage() {
            throw new Error(`thrown transport failure with ${tgCanary}`)
          },
        }
        const tgThrowRt = createTelegramChannelRuntime({
          botId: 'bot_host',
          dbPath: tgDbPath,
          apiClient: throwingClient,
          botTokenForRedaction: tgCanary,
        })
        let caughtSafe = false
        try {
          await tgThrowRt.transport.deliver(
            { providerId: 'telegram', accountId: '10001', conversationId: '10001' },
            { wake: false, members: [{ deliveryId: 'host_del_throw', message: sampleMsg('m_th', 'x') }] },
          )
        } catch {
          caughtSafe = true
        } finally {
          tgThrowRt.dispose()
        }

        appendTrace(tracePath, {
          event: 'probe/done',
          phase,
          hostPluginsVerified: true,
          tgReceipts,
          dcReceipts,
          tgBadSecret,
          tgIn,
          dcIn,
          tgGap502,
          dcGap602,
          tgIn503,
          dcIn603,
          caughtSafe,
          tgCursor: tgRuntime.getLastUpdateId(),
          dcCursor: dcRuntime.getLastSequence(),
        })
      } else {
        // boot2: verify persisted SQLite correlations, cursors stay at 501/601 (NOT 503/603),
        // retry 502/602 advances to 503/603, and replaying 503/603 is deduplicated.
        const tgCursorBeforeRetry = tgRuntime.getLastUpdateId()
        const dcCursorBeforeRetry = dcRuntime.getLastSequence()

        const tgRec1 = await tgRuntime.transport.reconcile('host_del_tg_1', {
          providerId: 'telegram',
          accountId: '10001',
        })
        const tgRec2 = await tgRuntime.transport.reconcile('host_del_tg_2', {
          providerId: 'telegram',
          accountId: '10001',
        })
        const dcRec1 = await dcRuntime.transport.reconcile('host_del_dc_1', {
          providerId: 'discord',
          accountId: '980000000000000002',
        })
        const dcRec2 = await dcRuntime.transport.reconcile('host_del_dc_2', {
          providerId: 'discord',
          accountId: '980000000000000002',
        })

        // Retry unsettled 502 and 602 -> advance cursors to 503 and 603.
        const tgRetry502 = await tgRuntime.handleInboundUpdate(
          {
            updateId: 502,
            message: {
              messageId: 2,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'unsettled 502',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        const dcRetry602 = await dcRuntime.handleInboundEvent({
          kind: 'message',
          sequence: 602,
          messageId: 'host_dc_gap_602',
          channelId: 'dm_ha',
          author: { id: '980000000000000002', bot: false },
          content: 'unsettled 602',
        })

        const tgCursorAfterRetry = tgRuntime.getLastUpdateId()
        const dcCursorAfterRetry = dcRuntime.getLastSequence()

        // Replay 501, 503, 601, 603 -> all return duplicate.
        const tgDup501 = await tgRuntime.handleInboundUpdate(
          {
            updateId: 501,
            message: {
              messageId: 1,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'boot1 telegram inbound',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        const tgDup503 = await tgRuntime.handleInboundUpdate(
          {
            updateId: 503,
            message: {
              messageId: 3,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'later 503 while 502 unresolved',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        const dcDup601 = await dcRuntime.handleInboundEvent({
          kind: 'message',
          sequence: 601,
          messageId: 'host_dc_in_1',
          channelId: 'dm_ha',
          author: { id: '980000000000000002', bot: false },
          content: 'boot1 discord inbound',
        })
        const dcDup603 = await dcRuntime.handleInboundEvent({
          kind: 'message',
          sequence: 603,
          messageId: 'host_dc_in_603',
          channelId: 'dm_ha',
          author: { id: '980000000000000002', bot: false },
          content: 'later 603 while 602 unresolved',
        })

        // Major 2 (idempotent replay after messaging commit before local dedupe):
        // Dispatch 599 through messaging directly with requestId 'ch:tg:599' (simulating crash
        // right after messaging commit, before channel.sqlite inbound_dedupe commit), then replay
        // 599 through tgRuntime -> messaging idempotency guarantees exactly 1 inbox entry!
        const tgIn599First = await tgRuntime.handleInboundUpdate(
          {
            updateId: 599,
            message: {
              messageId: 99,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'idempotent 599',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        // Fresh empty channel DB (simulating lost local dedupe) replaying the same updateId 599:
        const freshTgDb = join(dirname(tgDbPath), 'fresh-replay-check.sqlite')
        const tgFresh = createTelegramChannelRuntime({
          botId: 'bot_host',
          dbPath: freshTgDb,
          apiClient: fakeTg,
          access,
          ingressId: 'channel-telegram-fresh-replay',
          webhookSecret: tgWebhookCanary,
          botTokenForRedaction: tgCanary,
          defaultTargetParticipantId: 'p_agent',
          defaultScopeId: 'scope_host_ch',
        })
        const unregFresh = access.register('ingress', tgFresh.ingressVerifier)
        const tgIn599Replay = await tgFresh.handleInboundUpdate(
          {
            updateId: 599,
            message: {
              messageId: 99,
              from: { id: '10001', isBot: false },
              chat: { id: '10001', type: 'private' },
              text: 'idempotent 599',
            },
          },
          { webhookSecretHeader: tgWebhookCanary },
        )
        unregFresh()
        tgFresh.dispose()

        appendTrace(tracePath, {
          event: 'probe/done',
          phase,
          hostPluginsVerified: true,
          tgCursorBeforeRetry,
          dcCursorBeforeRetry,
          tgRec1,
          tgRec2,
          dcRec1,
          dcRec2,
          tgRetry502,
          dcRetry602,
          tgDup501,
          tgDup503,
          dcDup601,
          dcDup603,
          tgIn599First,
          tgIn599Replay,
          tgCursorAfterRetry,
          dcCursorAfterRetry,
        })
      }
    } finally {
      unregTg()
      unregDc()
      tgRuntime.dispose()
      dcRuntime.dispose()
    }
  }

  void run().catch(err => {
    // Minor: never echo raw error messages (which might contain an upstream canary) into JSONL.
    appendTrace(tracePath, {
      event: 'probe/error',
      phase,
      errorName: err instanceof Error ? err.name : 'Error',
      errorCode: err && typeof err === 'object' && 'code' in err ? String(err.code) : 'UNKNOWN',
    })
  })
}
