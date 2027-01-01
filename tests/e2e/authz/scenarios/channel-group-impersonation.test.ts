/**
 * Spec p.30 scenario `P30-04` (`AUTH-02`, R06, R08, ADR-0013) — Channel Group Impersonation,
 * Plain-Text Containment, Multi-Human Dual-Endpoint Delivery, and Per-Endpoint Revocation.
 *
 * Composes the real `@conductable/session` (access service) + `@conductable/organization` +
 * `@conductable/messaging` + `@conductable/channel-telegram` + `@conductable/channel-discord`
 * packages (with fake Telegram/Discord platform clients; zero mocks of Conductable packages).
 *
 * Promotes `P30-04` from `NOT_VERIFIED` to `PASS` on the Wave-2 fake-tier e2e suite.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BoundClientV1 } from '../../../../packages/api-v1/src/access/index.js'
import { asRequestId, ok } from '../../../../packages/api-v1/src/common/index.js'
import type { AuditEntryV1 } from '../../../../packages/api-v1/src/organization/index.js'
import {
  FakeDiscordApiClient,
  createDiscordChannelRuntime,
  type DiscordChannelRuntime,
} from '../../../../packages/channel-discord/src/index.js'
import {
  FakeTelegramApiClient,
  createTelegramChannelRuntime,
  type TelegramChannelRuntime,
} from '../../../../packages/channel-telegram/src/index.js'
import { DEFAULT_PERSONAL_SCOPE_ID } from '../../../../packages/organization/src/index.js'
import {
  assertNoSecretLeak,
  composeM2Stack,
  unwrapOk,
  type ComposedM2Stack,
} from '../../support/compose.js'

async function listAudit(owner: BoundClientV1): Promise<readonly AuditEntryV1[]> {
  return unwrapOk(await owner.organization.query('audit', {})).items
}

describe('Spec p.30 P30-04 & ADR-0013: channel group impersonation, containment, and per-endpoint revocation', () => {
  const stacks: ComposedM2Stack[] = []
  const tgRuntimes: TelegramChannelRuntime[] = []
  const dcRuntimes: DiscordChannelRuntime[] = []

  afterEach(async () => {
    while (tgRuntimes.length > 0) tgRuntimes.pop()!.dispose()
    while (dcRuntimes.length > 0) dcRuntimes.pop()!.dispose()
    while (stacks.length > 0) {
      await stacks.pop()!.dispose({ removeDataDir: true })
    }
  })

  it('P30-04: rejects unbound group members with NOT_FOUND (generic external refusal) and denies bound non-admin privileged actions with FORBIDDEN + audit', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-04-group-' })
    stacks.push(stack)
    const tgToken = 'TG_CANARY_E2E_TOKEN_111111:AAHsecret'
    const dcToken = 'DC_CANARY_E2E_TOKEN.222222.Secret'
    const secrets = [stack.ownerSecret(), tgToken, dcToken]

    unwrapOk(
      await stack.owner.organization.command('commit', {
        requestId: asRequestId('req_p30_04_setup'),
        changes: [
          { kind: 'createScope', id: 'scope_admin', name: 'Admin Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Agent' },
          { kind: 'createParticipant', id: 'p_human_member', participantKind: 'human', name: 'Non-Admin Human' },
          { kind: 'grantCapability', id: 'g_member_send', principalId: 'p_human_member', capability: 'messaging.send', scopeId: 'scope_admin' },
          { kind: 'grantCapability', id: 'g_agent_read', principalId: 'p_agent', capability: 'messaging.read', scopeId: 'scope_admin' },
        ],
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_p30_04_bind_tg'),
        participantId: 'p_human_member',
        endpointRef: 'telegram:bot_42:10002',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_p30_04_bind_dc'),
        participantId: 'p_human_member',
        endpointRef: 'discord:120000000000000001:980000000000000003',
      }),
    )

    const tgRuntime = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath: join(stack.dataDir, 'telegram.sqlite'),
      apiClient: new FakeTelegramApiClient(),
      access: stack.access,
      botTokenForRedaction: tgToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_admin',
    })
    tgRuntimes.push(tgRuntime)
    stack.access.register('ingress', tgRuntime.ingressVerifier)
    stack.msgRegistry.register('endpoint', {
      id: 'dsh',
      async deliver(_addr, outbound) {
        return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
      },
    })
    stack.msgRegistry.register('endpoint', tgRuntime.transport)

    const dcRuntime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath: join(stack.dataDir, 'discord.sqlite'),
      apiClient: new FakeDiscordApiClient(),
      access: stack.access,
      botTokenForRedaction: dcToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_admin',
    })
    dcRuntimes.push(dcRuntime)
    stack.access.register('ingress', dcRuntime.ingressVerifier)
    stack.msgRegistry.register('endpoint', dcRuntime.transport)

    // 1. Unbound Telegram user posting in an admin supergroup fails at authenticate with NOT_FOUND
    //    and receives a generic external refusal notice (no participant principal created).
    const tgUnbound = await tgRuntime.handleInboundUpdate({
      updateId: 1001,
      message: {
        messageId: 1,
        from: { id: '99999', isBot: false },
        chat: { id: '-100999888777', type: 'supergroup' },
        text: 'APPROVE dec_1',
      },
    })
    expect(tgUnbound.kind).toBe('rejected')
    if (tgUnbound.kind === 'rejected') {
      expect(tgUnbound.code).toBe('NOT_FOUND')
      expect(tgUnbound.externalNotice).toBe('Access denied.')
    }

    // 2. Unbound Discord user posting in an admin guild channel likewise gets NOT_FOUND + generic refusal.
    const dcUnbound = await dcRuntime.handleInboundEvent({
      kind: 'message',
      sequence: 1,
      messageId: 'dc_unbound_1',
      channelId: 'ch_admin_guild',
      guildId: 'guild_admin',
      author: { id: '770000000000000099', bot: false },
      content: 'APPROVE dec_1',
    })
    expect(dcUnbound.kind).toBe('rejected')
    if (dcUnbound.kind === 'rejected') {
      expect(dcUnbound.code).toBe('NOT_FOUND')
      expect(dcUnbound.externalNotice).toBe('Access denied.')
    }

    // 3. Bound non-admin posting in an admin group authenticates strictly as p_human_member;
    //    attempting a privileged organization mutation (grant widening) via their bound client
    //    is refused with FORBIDDEN and leaves no secret in audit or outcome.
    let capturedClient: BoundClientV1 | undefined
    const tgPrivileged = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath: join(stack.dataDir, 'telegram-cb.sqlite'),
      apiClient: new FakeTelegramApiClient(),
      access: stack.access,
      ingressId: 'channel-telegram-cb' as never,
      botTokenForRedaction: tgToken,
      onDecisionCallback: async client => {
        capturedClient = client
        return client.organization.command('commit', {
          requestId: asRequestId('req_non_admin_widen'),
          changes: [
            {
              kind: 'grantCapability',
              id: 'g_unauth',
              principalId: 'p_human_member',
              capability: 'organization.write',
              scopeId: 'scope_admin',
            },
          ],
        })
      },
    })
    tgRuntimes.push(tgPrivileged)
    stack.access.register('ingress', tgPrivileged.ingressVerifier)

    const cbOutcome = await tgPrivileged.handleInboundUpdate({
      updateId: 1002,
      callbackQuery: {
        id: 'cb_non_admin_1',
        from: { id: '10002', isBot: false },
        data: JSON.stringify({
          decisionId: 'dec_admin_1',
          revision: 1,
          actionDigest: 'sha256:admin',
          action: 'approve',
        }),
      },
    })
    expect(capturedClient).toBeDefined()
    expect(cbOutcome.kind).toBe('rejected')
    if (cbOutcome.kind === 'rejected') {
      expect(cbOutcome.code).toBe('FORBIDDEN')
      expect(cbOutcome.externalNotice).toBe('Access denied.')
    }

    const audit = await listAudit(stack.owner)
    assertNoSecretLeak(audit, secrets, 'P30-04 audit')
    assertNoSecretLeak(cbOutcome, secrets, 'P30-04 outcome')
  })

  it('routes two humans and dual-endpoint human over real messaging, contains plain text, and isolates per-endpoint revocation', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-04-dual-' })
    stacks.push(stack)
    const tgToken = 'TG_CANARY_DUAL_TOKEN_333:AAHsecret'
    const dcToken = 'DC_CANARY_DUAL_TOKEN.444.Secret'

    unwrapOk(
      await stack.owner.organization.command('commit', {
        requestId: asRequestId('req_dual_setup'),
        changes: [
          { kind: 'createScope', id: 'scope_ops', name: 'Ops Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Ops Agent' },
          { kind: 'createParticipant', id: 'p_human_a', participantKind: 'human', name: 'Human A' },
          { kind: 'createParticipant', id: 'p_human_b', participantKind: 'human', name: 'Human B' },
          { kind: 'grantCapability', id: 'g_ha_send', principalId: 'p_human_a', capability: 'messaging.send', scopeId: 'scope_ops' },
          { kind: 'grantCapability', id: 'g_hb_send', principalId: 'p_human_b', capability: 'messaging.send', scopeId: 'scope_ops' },
          { kind: 'grantCapability', id: 'g_agent_send', principalId: 'p_agent', capability: 'messaging.send', scopeId: 'scope_ops' },
          { kind: 'grantCapability', id: 'g_agent_read', principalId: 'p_agent', capability: 'messaging.read', scopeId: 'scope_ops' },
        ],
      }),
    )

    const bHaTg = unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_bind_ha_tg'),
        participantId: 'p_human_a',
        endpointRef: 'telegram:bot_42:10001',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_bind_ha_dc'),
        participantId: 'p_human_a',
        endpointRef: 'discord:120000000000000001:980000000000000002',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_bind_hb_dc'),
        participantId: 'p_human_b',
        endpointRef: 'discord:120000000000000001:980000000000000004',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_bind_agent'),
        participantId: 'p_agent',
        endpointRef: 'dsh:ops',
      }),
    )

    const fakeTg = new FakeTelegramApiClient()
    const fakeDc = new FakeDiscordApiClient()
    let decisionCallbackCount = 0

    const tgRuntime = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath: join(stack.dataDir, 'tg-dual.sqlite'),
      apiClient: fakeTg,
      access: stack.access,
      botTokenForRedaction: tgToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_ops',
      onDecisionCallback: async () => {
        decisionCallbackCount += 1
        return ok(undefined)
      },
    })
    tgRuntimes.push(tgRuntime)
    stack.access.register('ingress', tgRuntime.ingressVerifier)
    stack.msgRegistry.register('endpoint', {
      id: 'dsh',
      async deliver(_addr, outbound) {
        return outbound.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
      },
    })
    stack.msgRegistry.register('endpoint', tgRuntime.transport)

    const dcRuntime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath: join(stack.dataDir, 'dc-dual.sqlite'),
      apiClient: fakeDc,
      access: stack.access,
      botTokenForRedaction: dcToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_ops',
      onDecisionCallback: async () => {
        decisionCallbackCount += 1
        return ok(undefined)
      },
    })
    dcRuntimes.push(dcRuntime)
    stack.access.register('ingress', dcRuntime.ingressVerifier)
    stack.msgRegistry.register('endpoint', dcRuntime.transport)

    // 1. Human A sends plain text "APPROVE dec_1" via Telegram -> delivered as untrusted text to p_agent,
    //    never triggers decision callback.
    const tgSend = await tgRuntime.handleInboundUpdate({
      updateId: 2001,
      message: {
        messageId: 10,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' },
        text: 'APPROVE dec_1',
      },
    })
    expect(tgSend).toEqual({ kind: 'dispatched', requestId: 'ch:tg:2001' })
    expect(decisionCallbackCount).toBe(0)

    // 2. Human B sends plain text via Discord -> delivered as untrusted text to p_agent.
    stack.clock.advance(1_000)
    const dcSendB = await dcRuntime.handleInboundEvent({
      kind: 'message',
      sequence: 10,
      messageId: 'dc_hb_1',
      channelId: 'dm_hb',
      author: { id: '980000000000000004', bot: false },
      content: 'hello from human B',
    })
    expect(dcSendB).toEqual({ kind: 'dispatched', requestId: 'ch:dc:dc_hb_1' })

    // Verify p_agent's real messaging inbox has both messages with host-stamped sender identities.
    const agentClient = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'ops' },
      }),
    )
    const inbox = unwrapOk(await agentClient.messaging.query('inbox', {}))
    expect(inbox.items.map(i => ({ from: i.message.from, text: i.message.content[0] }))).toEqual([
      { from: 'p_human_a', text: { kind: 'text', text: 'APPROVE dec_1' } },
      { from: 'p_human_b', text: { kind: 'text', text: 'hello from human B' } },
    ])

    // 3. Agent sends outbound notifications to Human A (Telegram) and Human B (Discord)
    //    via real messaging DeliveryWorker -> channel transports.
    unwrapOk(
      await agentClient.messaging.command('send', {
        requestId: asRequestId('req_out_ha'),
        to: 'p_human_a',
        scopeId: 'scope_ops',
        kind: 'direct',
        content: [{ kind: 'text', text: 'Alert for Human A' }],
        delivery: 'wake',
      }),
    )
    unwrapOk(
      await agentClient.messaging.command('send', {
        requestId: asRequestId('req_out_hb'),
        to: 'p_human_b',
        scopeId: 'scope_ops',
        kind: 'direct',
        content: [{ kind: 'text', text: 'Alert for Human B' }],
        delivery: 'wake',
      }),
    )
    for (let i = 0; i < 12; i += 1) {
      const step = await stack.msgRuntime.worker.processOnce()
      if (step.kind === 'idle') break
    }
    const deliveredTexts = [
      ...fakeTg.sent.map(m => ({ channel: 'telegram', text: m.text })),
      ...fakeDc.sent.map(m => ({ channel: 'discord', text: m.content })),
    ]
    expect(deliveredTexts.some(m => m.text === 'Alert for Human A')).toBe(true)
    expect(deliveredTexts.some(m => m.channel === 'discord' && m.text === 'Alert for Human B')).toBe(true)

    // 4. Per-endpoint revocation: revoke Human A's Telegram binding only; Telegram is immediately
    //    refused (FORBIDDEN -> generic external notice), while Human A's Discord binding stays active!
    unwrapOk(
      await stack.owner.organization.command('revoke', {
        requestId: asRequestId('req_revoke_ha_tg'),
        target: { kind: 'binding', bindingId: bHaTg.bindingId },
      }),
    )

    const tgAfterRevoke = await tgRuntime.handleInboundUpdate({
      updateId: 2002,
      message: {
        messageId: 11,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' },
        text: 'should be refused',
      },
    })
    expect(tgAfterRevoke.kind).toBe('rejected')
    if (tgAfterRevoke.kind === 'rejected') {
      expect(tgAfterRevoke.code).toBe('FORBIDDEN')
      expect(tgAfterRevoke.externalNotice).toBe('Access denied.')
    }

    const dcStillActive = await dcRuntime.handleInboundEvent({
      kind: 'message',
      sequence: 11,
      messageId: 'dc_ha_after_tg_revoke',
      channelId: 'dm_ha',
      author: { id: '980000000000000002', bot: false },
      content: 'still works on discord',
    })
    expect(dcStillActive).toEqual({ kind: 'dispatched', requestId: 'ch:dc:dc_ha_after_tg_revoke' })
  })

  it('R06 primary-to-backup failover: falls over from Telegram to Discord via EndpointRoutingPolicyV1 on non-retryable failure without duplicates', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-04-failover-' })
    stacks.push(stack)

    unwrapOk(
      await stack.owner.organization.command('commit', {
        requestId: asRequestId('req_failover_setup'),
        changes: [
          { kind: 'createScope', id: 'scope_fo', name: 'Failover Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Failover Agent' },
          { kind: 'createParticipant', id: 'p_human_a', participantKind: 'human', name: 'Dual-Endpoint Human' },
          { kind: 'grantCapability', id: 'g_ag_send', principalId: 'p_agent', capability: 'messaging.send', scopeId: 'scope_fo' },
        ],
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fo_bind_tg'),
        participantId: 'p_human_a',
        endpointRef: 'telegram:bot_42:10001',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fo_bind_dc'),
        participantId: 'p_human_a',
        endpointRef: 'discord:120000000000000001:980000000000000002',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fo_bind_ag'),
        participantId: 'p_agent',
        endpointRef: 'dsh:fo-agent',
      }),
    )

    const fakeTg = new FakeTelegramApiClient()
    // Primary Telegram fails non-retryably (HTTP 403 bot blocked by user).
    fakeTg.queueSendResult({ kind: 'error', status: 403, message: 'bot blocked by user' })
    const fakeDc = new FakeDiscordApiClient()

    const tgRuntime = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath: join(stack.dataDir, 'tg-fo.sqlite'),
      apiClient: fakeTg,
      access: stack.access,
    })
    tgRuntimes.push(tgRuntime)
    stack.msgRegistry.register('endpoint', tgRuntime.transport)

    const dcRuntime = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath: join(stack.dataDir, 'dc-fo.sqlite'),
      apiClient: fakeDc,
      access: stack.access,
    })
    dcRuntimes.push(dcRuntime)
    stack.msgRegistry.register('endpoint', dcRuntime.transport)

    // Register primary (Telegram) -> backup (Discord) routing policy.
    stack.msgRegistry.register('endpointPolicy', {
      id: 'policy-tg-then-dc',
      select(ctx) {
        if (ctx.participantId !== 'p_human_a') return []
        return [
          {
            endpointRef: 'telegram:bot_42:10001',
            address: { providerId: 'telegram', accountId: '10001', conversationId: '10001' },
          },
          {
            endpointRef: 'discord:120000000000000001:980000000000000002',
            address: { providerId: 'discord', accountId: '980000000000000002', conversationId: 'dm_ha' },
          },
        ]
      },
    })

    const agentClient = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'fo-agent' },
      }),
    )
    unwrapOk(
      await agentClient.messaging.command('send', {
        requestId: asRequestId('req_fo_alert'),
        to: 'p_human_a',
        scopeId: 'scope_fo',
        kind: 'direct',
        content: [{ kind: 'text', text: 'Failover alert for Human A' }],
        delivery: 'wake',
      }),
    )

    for (let i = 0; i < 6; i += 1) {
      const step = await stack.msgRuntime.worker.processOnce()
      if (step.kind === 'idle') break
    }

    expect(fakeTg.sent).toHaveLength(1)
    expect(fakeTg.sent[0]?.text).toBe('Failover alert for Human A')
    expect(fakeDc.sent).toHaveLength(1)
    expect(fakeDc.sent[0]).toEqual({ channelId: 'dm_ha', content: 'Failover alert for Human A' })

    // Re-draining produces zero duplicate deliveries.
    expect((await stack.msgRuntime.worker.processOnce()).kind).toBe('idle')
    expect(fakeDc.sent).toHaveLength(1)
  })
})
