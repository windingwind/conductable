/**
 * Spec p.30 scenario `P30-04` (`AUTH-02`, R06, R08, ADR-0013) — Channel Group Impersonation,
 * Plain-Text Containment, Multi-Human Dual-Endpoint Delivery, Per-Endpoint Revocation, and
 * Primary-to-Backup Failover.
 *
 * Composes the real `@conductable/session` (access service) + `@conductable/organization` +
 * `@conductable/messaging` + `@conductable/channel-telegram` + `@conductable/channel-discord`
 * packages (with fake Telegram/Discord platform clients; zero mocks of Conductable packages).
 *
 * Promotes `P30-04` from `NOT_VERIFIED` to `PASS` on the Wave-2 fake-tier e2e suite.
 */
import { randomBytes } from 'node:crypto'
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

describe('Spec p.30 P30-04 & ADR-0013: channel group impersonation, containment, failover, and per-endpoint revocation', () => {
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

  it('P30-04: resolves sender (never group/guild ID), refuses unbound group members with NOT_FOUND, and audits bound non-admin FORBIDDEN denials', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-04-group-' })
    stacks.push(stack)
    const tgToken = `tg-canary-e2e-${randomBytes(8).toString('hex')}`
    const dcToken = `dc-canary-e2e-${randomBytes(8).toString('hex')}`
    const secrets = [stack.ownerSecret(), tgToken, dcToken]

    // Create two scopes: scope_shared (member can send) and scope_admin_only (only admin can send).
    unwrapOk(
      await stack.owner.organization.command('commit', {
        requestId: asRequestId('req_p30_04_setup'),
        changes: [
          { kind: 'createScope', id: 'scope_shared', name: 'Shared Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 'scope_admin_only', name: 'Admin Only', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Agent' },
          { kind: 'createParticipant', id: 'p_human_admin', participantKind: 'human', name: 'Admin Human' },
          { kind: 'createParticipant', id: 'p_human_member', participantKind: 'human', name: 'Non-Admin Human' },
          { kind: 'grantCapability', id: 'g_admin_send_restricted', principalId: 'p_human_admin', capability: 'messaging.send', scopeId: 'scope_admin_only' },
          { kind: 'grantCapability', id: 'g_member_send_shared', principalId: 'p_human_member', capability: 'messaging.send', scopeId: 'scope_shared' },
          { kind: 'grantCapability', id: 'g_agent_read_shared', principalId: 'p_agent', capability: 'messaging.read', scopeId: 'scope_shared' },
          { kind: 'grantCapability', id: 'g_agent_read_admin', principalId: 'p_agent', capability: 'messaging.read', scopeId: 'scope_admin_only' },
        ],
      }),
    )

    // 0. Organization refuses non-canonical group/chat/channel EndpointRefs at bindEndpoint (INVALID).
    const badTgBind = await stack.owner.organization.command('bindEndpoint', {
      requestId: asRequestId('req_p30_04_bad_tg_group'),
      participantId: 'p_human_admin',
      endpointRef: 'telegram:bot_42:-100999888777',
    })
    expect(badTgBind.ok).toBe(false)
    if (!badTgBind.ok) expect(badTgBind.error.code).toBe('INVALID')

    const badDcBind = await stack.owner.organization.command('bindEndpoint', {
      requestId: asRequestId('req_p30_04_bad_dc_channel'),
      participantId: 'p_human_admin',
      endpointRef: 'discord:120000000000000001:ch_admin_guild',
    })
    expect(badDcBind.ok).toBe(false)
    if (!badDcBind.ok) expect(badDcBind.error.code).toBe('INVALID')

    // Bind p_human_admin to numeric IDs that ALSO appear as the chat.id (10000) and Discord channelId
    // (990000000000000077) below: if either adapter resolved chat/channel ID instead of sender user ID,
    // unbound users and p_human_member would falsely authenticate as p_human_admin and succeed.
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_p30_04_bind_admin_tg'),
        participantId: 'p_human_admin',
        endpointRef: 'telegram:bot_42:10000',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_p30_04_bind_admin_dc'),
        participantId: 'p_human_admin',
        endpointRef: 'discord:120000000000000001:990000000000000077',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_p30_04_bind_member_tg'),
        participantId: 'p_human_member',
        endpointRef: 'telegram:bot_42:10002',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_p30_04_bind_member_dc'),
        participantId: 'p_human_member',
        endpointRef: 'discord:120000000000000001:980000000000000003',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_p30_04_bind_agent'),
        participantId: 'p_agent',
        endpointRef: 'dsh:agent-p30-04',
      }),
    )

    // Channel runtimes targeting scope_admin_only (where p_human_admin is allowed, p_human_member is denied).
    const tgRestricted = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath: join(stack.dataDir, 'telegram-restricted.sqlite'),
      apiClient: new FakeTelegramApiClient(),
      access: stack.access,
      botTokenForRedaction: tgToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_admin_only',
    })
    tgRuntimes.push(tgRestricted)
    stack.access.register('ingress', tgRestricted.ingressVerifier)
    stack.msgRegistry.register('endpoint', tgRestricted.transport)

    const dcRestricted = createDiscordChannelRuntime({
      appId: '120000000000000001',
      dbPath: join(stack.dataDir, 'discord-restricted.sqlite'),
      apiClient: new FakeDiscordApiClient(),
      access: stack.access,
      botTokenForRedaction: dcToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_admin_only',
    })
    dcRuntimes.push(dcRestricted)
    stack.access.register('ingress', dcRestricted.ingressVerifier)
    stack.msgRegistry.register('endpoint', dcRestricted.transport)

    // 1. Positive control: bound admin (user 10000) posting in chat 10000 succeeds in scope_admin_only.
    const adminOk = await tgRestricted.handleInboundUpdate({
      updateId: 1000,
      message: {
        messageId: 0,
        from: { id: '10000', isBot: false },
        chat: { id: '10000', type: 'group' },
        text: 'admin directive',
      },
    })
    expect(adminOk).toEqual({ kind: 'dispatched', requestId: 'ch:tg:1000' })

    // 2. Unbound Telegram user (99999) posting in chat 10000 (which matches p_human_admin's bound user ID)
    //    MUST fail with NOT_FOUND + generic external notice (never resolving chat.id).
    const tgUnbound = await tgRestricted.handleInboundUpdate({
      updateId: 1001,
      message: {
        messageId: 1,
        from: { id: '99999', isBot: false },
        chat: { id: '10000', type: 'group' },
        text: 'APPROVE dec_1',
      },
    })
    expect(tgUnbound.kind).toBe('rejected')
    if (tgUnbound.kind === 'rejected') {
      expect(tgUnbound.code).toBe('NOT_FOUND')
      expect(tgUnbound.externalNotice).toBe('Access denied.')
    }

    // 3. Unbound Discord user posting in channel 990000000000000077 (which matches p_human_admin's bound ID)
    //    likewise gets NOT_FOUND (never resolving channelId).
    const dcUnbound = await dcRestricted.handleInboundEvent({
      kind: 'message',
      sequence: 1,
      messageId: 'dc_unbound_1',
      channelId: '990000000000000077',
      guildId: 'guild_admin',
      author: { id: '770000000000000099', bot: false },
      content: 'APPROVE dec_1',
    })
    expect(dcUnbound.kind).toBe('rejected')
    if (dcUnbound.kind === 'rejected') {
      expect(dcUnbound.code).toBe('NOT_FOUND')
      expect(dcUnbound.externalNotice).toBe('Access denied.')
    }

    // 4. Bound non-admin (p_human_member) posting in chat 10000 into scope_admin_only authenticates
    //    strictly as p_human_member, is denied by real messaging/organization authorization with
    //    FORBIDDEN, and leaves a durable deny audit row naming actorId='p_human_member', action='messaging.send',
    //    scopeId='scope_admin_only', decision='deny', and a non-empty reason (with zero secrets).
    const beforeDenyIds = new Set((await listAudit(stack.owner)).map(a => a.id))
    const memberDeniedTg = await tgRestricted.handleInboundUpdate({
      updateId: 1002,
      message: {
        messageId: 2,
        from: { id: '10002', isBot: false },
        chat: { id: '10000', type: 'group' },
        text: 'attempt restricted admin send',
      },
    })
    expect(memberDeniedTg.kind).toBe('rejected')
    if (memberDeniedTg.kind === 'rejected') {
      expect(memberDeniedTg.code).toBe('FORBIDDEN')
      expect(memberDeniedTg.externalNotice).toBe('Access denied.')
    }
    const newAuditAfterTgDeny = (await listAudit(stack.owner)).filter(a => !beforeDenyIds.has(a.id))
    const tgDenyRow = newAuditAfterTgDeny.find(
      a =>
        a.decision === 'deny' &&
        a.actorId === 'p_human_member' &&
        a.action === 'messaging.send' &&
        a.scopeId === 'scope_admin_only',
    )
    expect(tgDenyRow).toBeDefined()
    expect(tgDenyRow!.reason.length).toBeGreaterThan(0)

    // 5. Same for bound non-admin posting in Discord channel 990000000000000077 -> FORBIDDEN + durable deny audit row.
    const beforeDcDenyIds = new Set((await listAudit(stack.owner)).map(a => a.id))
    const memberDeniedDc = await dcRestricted.handleInboundEvent({
      kind: 'message',
      sequence: 2,
      messageId: 'dc_member_denied_1',
      channelId: '990000000000000077',
      guildId: 'guild_admin',
      author: { id: '980000000000000003', bot: false },
      content: 'attempt restricted admin send via discord',
    })
    expect(memberDeniedDc.kind).toBe('rejected')
    if (memberDeniedDc.kind === 'rejected') {
      expect(memberDeniedDc.code).toBe('FORBIDDEN')
      expect(memberDeniedDc.externalNotice).toBe('Access denied.')
    }
    const newAuditAfterDcDeny = (await listAudit(stack.owner)).filter(a => !beforeDcDenyIds.has(a.id))
    expect(
      newAuditAfterDcDeny.some(
        a =>
          a.decision === 'deny' &&
          a.actorId === 'p_human_member' &&
          a.action === 'messaging.send' &&
          a.scopeId === 'scope_admin_only' &&
          a.reason.length > 0,
      ),
    ).toBe(true)

    // 6. Bound non-admin posting in the admin supergroup into scope_shared succeeds and stamps the real
    //    messaging sender as 'p_human_member' (NOT 'p_human_admin').
    const tgShared = createTelegramChannelRuntime({
      botId: 'bot_42',
      dbPath: join(stack.dataDir, 'telegram-shared.sqlite'),
      apiClient: new FakeTelegramApiClient(),
      access: stack.access,
      ingressId: 'channel-telegram-shared' as never,
      botTokenForRedaction: tgToken,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_shared',
    })
    tgRuntimes.push(tgShared)
    stack.access.register('ingress', tgShared.ingressVerifier)

    expect(
      await tgShared.handleInboundUpdate({
        updateId: 1003,
        message: {
          messageId: 3,
          from: { id: '10002', isBot: false },
          chat: { id: '-100999888777', type: 'supergroup' },
          text: 'member message in admin group',
        },
      }),
    ).toEqual({ kind: 'dispatched', requestId: 'ch:tg:1003' })

    const agentClient = unwrapOk(
      await stack.access.authenticate({
        kind: 'hostCall',
        ingressId: stack.agentTools!.dshIngress.id,
        context: { agent: 'agent-p30-04' },
      }),
    )
    const inbox = unwrapOk(await agentClient.messaging.query('inbox', {}))
    const memberMsg = inbox.items.find(
      i => i.message.content[0]?.kind === 'text' && i.message.content[0].text === 'member message in admin group',
    )
    expect(memberMsg?.message.from).toBe('p_human_member')

    const audit = await listAudit(stack.owner)
    assertNoSecretLeak(audit, secrets, 'P30-04 audit')
    assertNoSecretLeak(memberDeniedTg, secrets, 'P30-04 tg outcome')
    assertNoSecretLeak(memberDeniedDc, secrets, 'P30-04 dc outcome')
  })

  it('routes two humans and dual-endpoint human with exact destinations, dedupes redeliveries, contains plain text, and isolates per-endpoint revocation', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-04-dual-' })
    stacks.push(stack)
    const tgToken = `tg-canary-dual-${randomBytes(8).toString('hex')}`
    const dcToken = `dc-canary-dual-${randomBytes(8).toString('hex')}`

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

    // Deterministic routing policy: Human A -> Telegram (10001), Human B -> Discord (dm_hb), Agent -> dsh.
    stack.msgRegistry.register('endpointPolicy', {
      id: 'policy-dual-exact',
      select(ctx) {
        if (ctx.participantId === 'p_human_a') {
          return [
            {
              endpointRef: 'telegram:bot_42:10001',
              address: { providerId: 'telegram', accountId: '10001', conversationId: '10001' },
            },
          ]
        }
        if (ctx.participantId === 'p_human_b') {
          return [
            {
              endpointRef: 'discord:120000000000000001:980000000000000004',
              address: { providerId: 'discord', accountId: '980000000000000004', conversationId: 'dm_hb' },
            },
          ]
        }
        return [
          {
            endpointRef: 'dsh:ops',
            address: { providerId: 'dsh', accountId: 'ops' },
          },
        ]
      },
    })

    // 1. Human A sends plain text "APPROVE dec_1" via Telegram -> delivered as untrusted text, never approving.
    const tgEvent = {
      updateId: 2001,
      message: {
        messageId: 10,
        from: { id: '10001', isBot: false },
        chat: { id: '10001', type: 'private' as const },
        text: 'APPROVE dec_1',
      },
    }
    expect(await tgRuntime.handleInboundUpdate(tgEvent)).toEqual({ kind: 'dispatched', requestId: 'ch:tg:2001' })
    expect(await tgRuntime.handleInboundUpdate(tgEvent)).toEqual({ kind: 'duplicate', eventId: 'upd:2001' })
    expect(decisionCallbackCount).toBe(0)

    // 2. Human B sends plain text via Discord -> delivered as untrusted text, redelivery deduplicated.
    stack.clock.advance(1_000)
    const dcEvent = {
      kind: 'message' as const,
      sequence: 10,
      messageId: 'dc_hb_1',
      channelId: 'dm_hb',
      author: { id: '980000000000000004', bot: false },
      content: 'hello from human B',
    }
    expect(await dcRuntime.handleInboundEvent(dcEvent)).toEqual({ kind: 'dispatched', requestId: 'ch:dc:dc_hb_1' })
    expect(await dcRuntime.handleInboundEvent(dcEvent)).toEqual({ kind: 'duplicate', eventId: 'msg:dc_hb_1' })

    // Verify p_agent's real messaging inbox has exactly 1 entry per sender with host-stamped identities.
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

    // 3. Agent sends outbound notifications to Human A (Telegram) and Human B (Discord) -> exact destination & count.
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
    expect(fakeTg.sent).toEqual([{ chatId: '10001', text: 'Alert for Human A' }])
    expect(fakeDc.sent).toEqual([{ channelId: 'dm_hb', content: 'Alert for Human B' }])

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
