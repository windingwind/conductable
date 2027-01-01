/**
 * Real-DSH-host driver plugin for `@conductable/channel-telegram` and `@conductable/channel-discord`
 * lifecycle, restart SQLite continuity, and canary secret-isolation verification (ADR-0013 §5, R06, R08).
 *
 * Loaded inside the unmodified pinned DSH 0.4.1-alpha.1 host alongside `@conductable/session`,
 * `@conductable/organization`, `@conductable/messaging`, `@conductable/channel-telegram`, and
 * `@conductable/channel-discord`.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ACCESS_SERVICE_KEY } from '../../../packages/api-v1/lib/access/index.js'
import { asRequestId } from '../../../packages/api-v1/lib/common/index.js'
import { MESSAGING_SERVICE_KEY } from '../../../packages/api-v1/lib/messaging/index.js'
import {
  FakeDiscordApiClient,
  createDiscordChannelRuntime,
  resolveDiscordDbPath,
} from '../../../packages/channel-discord/lib/index.js'
import {
  FakeTelegramApiClient,
  createTelegramChannelRuntime,
  resolveTelegramDbPath,
} from '../../../packages/channel-telegram/lib/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../packages/organization/lib/index.js'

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
    const msg = res?.error?.message ?? 'no message'
    throw new Error(`${label} failed: ${code}: ${msg}`)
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
      // Seed org participants and bindings on boot 1.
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

      // Queue one confirmed delivery and one 502 error carrying canary secrets to prove scrubbing.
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
        appendTrace(tracePath, {
          event: 'probe/done',
          phase,
          tgReceipts,
          dcReceipts,
          tgIn,
          dcIn,
          tgCursor: tgRuntime.getLastUpdateId(),
          dcCursor: dcRuntime.getLastSequence(),
        })
      } else {
        // boot2: verify persisted SQLite correlations, cursors, and inbound dedupe across host restart!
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
        const tgDup = await tgRuntime.handleInboundUpdate(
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
        const dcDup = await dcRuntime.handleInboundEvent({
          kind: 'message',
          sequence: 601,
          messageId: 'host_dc_in_1',
          channelId: 'dm_ha',
          author: { id: '980000000000000002', bot: false },
          content: 'boot1 discord inbound',
        })
        appendTrace(tracePath, {
          event: 'probe/done',
          phase,
          tgRec1,
          tgRec2,
          dcRec1,
          dcRec2,
          tgDup,
          dcDup,
          tgCursor: tgRuntime.getLastUpdateId(),
          dcCursor: dcRuntime.getLastSequence(),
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
    appendTrace(tracePath, {
      event: 'probe/error',
      phase,
      message: err instanceof Error ? err.message : String(err),
    })
  })
}
