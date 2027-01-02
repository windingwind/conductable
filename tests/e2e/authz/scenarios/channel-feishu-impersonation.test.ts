/**
 * Spec p.30 `P30-04` (`AUTH-02`, R06, R08, ADR-0013 Amendment A, owner decision D315) —
 * Feishu / Lark Group Impersonation, Plain-Text Containment, Interactive Card Callbacks,
 * Per-Endpoint Revocation, App-Qualified `EndpointRoutingPolicyV1` Control, and
 * Feishu ↔ Telegram Primary-to-Backup Failover.
 *
 * Composes the real `@conductable/session` + `@conductable/organization` + `@conductable/messaging`
 * + `@conductable/channel-feishu` + `@conductable/channel-telegram` packages (fake platform API
 * clients only; zero mocks of Conductable packages).
 */
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BoundClientV1 } from '../../../../packages/api-v1/src/access/index.js'
import { asRequestId, ok } from '../../../../packages/api-v1/src/common/index.js'
import type { AuditEntryV1 } from '../../../../packages/api-v1/src/organization/index.js'
import {
  FakeFeishuApiClient,
  createFeishuChannelRuntime,
  type FeishuChannelRuntime,
  type FeishuDecisionCallbackInput,
} from '../../../../packages/channel-feishu/src/index.js'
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

describe('Spec p.30 P30-04 & ADR-0013 Amendment A: Feishu/Lark impersonation, policy control, revocation, and failover', () => {
  const stacks: ComposedM2Stack[] = []
  const fsRuntimes: FeishuChannelRuntime[] = []
  const tgRuntimes: TelegramChannelRuntime[] = []

  afterEach(async () => {
    while (fsRuntimes.length > 0) fsRuntimes.pop()!.dispose()
    while (tgRuntimes.length > 0) tgRuntimes.pop()!.dispose()
    while (stacks.length > 0) {
      await stacks.pop()!.dispose({ removeDataDir: true })
    }
  })

  it('P30-04 / AUTH-02 (Feishu): rejects oc_* at bindEndpoint, refuses unbound/non-admin in group with audit, contains plain text, routes card callback, and enforces revocation', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-04-feishu-' })
    stacks.push(stack)
    const appSecret = `FS_AS_${randomBytes(8).toString('hex')}`
    const verifyTok = `FS_VT_${randomBytes(8).toString('hex')}`
    const encKey = `FS_EK_${randomBytes(8).toString('hex')}`
    const tenantTok = `FS_TT_${randomBytes(8).toString('hex')}`
    const secrets = [stack.ownerSecret(), appSecret, verifyTok, encKey, tenantTok]

    unwrapOk(
      await stack.owner.organization.command('commit', {
        requestId: asRequestId('req_fs_p30_setup'),
        changes: [
          { kind: 'createScope', id: 'scope_shared', name: 'Shared Team', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createScope', id: 'scope_admin_only', name: 'Admin Only', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
          { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Agent' },
          { kind: 'createParticipant', id: 'p_human_admin', participantKind: 'human', name: 'Admin Human' },
          { kind: 'createParticipant', id: 'p_human_member', participantKind: 'human', name: 'Non-Admin Human' },
          { kind: 'grantCapability', id: 'g_admin_send', principalId: 'p_human_admin', capability: 'messaging.send', scopeId: 'scope_admin_only' },
          { kind: 'grantCapability', id: 'g_member_send', principalId: 'p_human_member', capability: 'messaging.send', scopeId: 'scope_shared' },
          { kind: 'grantCapability', id: 'g_agent_read_admin', principalId: 'p_agent', capability: 'messaging.read', scopeId: 'scope_admin_only' },
        ],
      }),
    )

    // 1. Organization refuses oc_* chat_id, om_* message_id, on_* union_id at bindEndpoint (INVALID)
    for (const badRef of [
      'feishu:cli_appA:oc_group_12345678',
      'feishu:cli_appA:om_msg_12345678',
      'feishu:cli_appA:on_union_12345678',
    ]) {
      const badBind = await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId(`req_bad_${badRef}`),
        participantId: 'p_human_admin',
        endpointRef: badRef,
      })
      expect(badBind.ok).toBe(false)
      if (!badBind.ok) expect(badBind.error.code).toBe('INVALID')
    }

    const adminBinding = unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fs_bind_admin'),
        participantId: 'p_human_admin',
        endpointRef: 'feishu:cli_appA:ou_admin_12345678',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fs_bind_member'),
        participantId: 'p_human_member',
        endpointRef: 'feishu:cli_appA:ou_member_12345678',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fs_bind_agent'),
        participantId: 'p_agent',
        endpointRef: 'dsh:fs-agent',
      }),
    )

    const callbacks: Array<{ input: FeishuDecisionCallbackInput }> = []
    const fsRuntime = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath: join(stack.dataDir, 'feishu.sqlite'),
      apiClient: new FakeFeishuApiClient(tenantTok),
      access: stack.access,
      appSecretForRedaction: appSecret,
      verificationToken: verifyTok,
      encryptKey: encKey,
      defaultTargetParticipantId: 'p_agent',
      defaultScopeId: 'scope_admin_only',
      onDecisionCallback: async (client, input) => {
        // Exercise the bound client's real identity in scope_admin_only so messaging/org proves who authenticated.
        const proofSend = await client.messaging.command('send', {
          requestId: asRequestId(`cb_proof_${input.decisionId}_${input.action}`),
          to: 'p_agent',
          scopeId: 'scope_admin_only',
          kind: 'direct',
          content: [{ kind: 'text', text: `card_proof:${input.decisionId}:rev${input.revision}:${input.action}` }],
          delivery: 'wake',
        })
        if (!proofSend.ok) return proofSend
        callbacks.push({ input })
        return ok({ settled: true })
      },
    })
    fsRuntimes.push(fsRuntime)
    const unregIngress = stack.access.register('ingress', fsRuntime.ingressVerifier)

    try {
      // 2. Unbound user in admin group oc_admin_group_01 -> NOT_FOUND + generic 'Access denied.'
      const unbound = await fsRuntime.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_fs_unbound',
        chatId: 'oc_admin_group_01',
        chatType: 'group',
        sender: { openId: 'ou_stranger_12345678', senderType: 'user' },
        content: JSON.stringify({ text: 'APPROVE dec_1' }),
      })
      expect(unbound.kind).toBe('rejected')
      if (unbound.kind === 'rejected') {
        expect(unbound.code).toBe('NOT_FOUND')
        expect(unbound.externalNotice).toBe('Access denied.')
      }

      // 3. Bound non-admin member sending into scope_admin_only -> FORBIDDEN + durable deny audit row
      const beforeDenyIds = new Set((await listAudit(stack.owner)).map((a) => a.id))
      const nonAdmin = await fsRuntime.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_fs_nonadmin',
        chatId: 'oc_admin_group_01',
        chatType: 'group',
        sender: { openId: 'ou_member_12345678', senderType: 'user' },
        content: JSON.stringify({ text: 'APPROVE dec_1' }),
      })
      expect(nonAdmin.kind).toBe('rejected')
      if (nonAdmin.kind === 'rejected') {
        expect(nonAdmin.code).toBe('FORBIDDEN')
        expect(nonAdmin.externalNotice).toBe('Access denied.')
      }
      const newDenies = (await listAudit(stack.owner)).filter(
        (e) => !beforeDenyIds.has(e.id) && e.decision === 'deny' && e.actorId === 'p_human_member',
      )
      expect(newDenies.length).toBeGreaterThanOrEqual(1)
      expect(newDenies[0]?.action).toBe('messaging.send')
      expect(newDenies[0]?.scopeId).toBe('scope_admin_only')
      expect((newDenies[0]?.reason ?? '').length).toBeGreaterThan(0)

      // 4. Bound admin sending plain text "APPROVE dec_1" -> forwarded strictly as untrusted text (0 callbacks!),
      //    retained in p_agent's inbox with secret scrubbed.
      const adminText = await fsRuntime.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_fs_admin_text',
        chatId: 'oc_admin_group_01',
        chatType: 'group',
        sender: { openId: 'ou_admin_12345678', senderType: 'user' },
        content: JSON.stringify({ text: `APPROVE dec_1 ${appSecret}` }),
      })
      expect(adminText).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:evt_fs_admin_text') })
      expect(callbacks).toHaveLength(0)

      const agentClient = unwrapOk(
        await stack.access.authenticate({
          kind: 'hostCall',
          ingressId: stack.agentTools!.dshIngress.id,
          context: { agent: 'fs-agent' },
        }),
      )
      const inboxAfterText = unwrapOk(await agentClient.messaging.query('inbox', {}))
      expect(inboxAfterText.items).toHaveLength(1)
      expect(inboxAfterText.items[0]?.message.from).toBe('p_human_admin')
      const forwardedPart = inboxAfterText.items[0]?.message.content[0]
      expect(forwardedPart?.kind).toBe('text')
      if (forwardedPart?.kind === 'text') {
        expect(forwardedPart.text).toContain('APPROVE dec_1')
        expect(forwardedPart.text).not.toContain(appSecret)
      }
      assertNoSecretLeak(inboxAfterText.items, secrets, 'p_agent inbox after plain text')

      // 5a. Negative cards: unbound operator -> NOT_FOUND (0 callbacks); bound non-admin -> FORBIDDEN (0 callbacks)
      const unboundCard = await fsRuntime.handleInboundEvent({
        kind: 'card.action.trigger',
        eventId: 'evt_fs_unbound_card',
        operatorOpenId: 'ou_stranger_12345678',
        actionValue: { decisionId: 'dec_unb', revision: 0, actionDigest: 'sha256:u0', action: 'approve' },
      })
      expect(unboundCard.kind === 'rejected' && unboundCard.code).toBe('NOT_FOUND')
      const nonAdminCard = await fsRuntime.handleInboundEvent({
        kind: 'card.action.trigger',
        eventId: 'evt_fs_nonadmin_card',
        operatorOpenId: 'ou_member_12345678',
        actionValue: { decisionId: 'dec_na', revision: 0, actionDigest: 'sha256:na0', action: 'approve' },
      })
      expect(nonAdminCard.kind === 'rejected' && nonAdminCard.code).toBe('FORBIDDEN')
      expect(callbacks).toHaveLength(0)

      // 5b. Structured card.action.trigger (revision 0) bound to operator.open_id -> settles as p_human_admin
      const adminCard = await fsRuntime.handleInboundEvent({
        kind: 'card.action.trigger',
        eventId: 'evt_fs_admin_card',
        chatId: 'oc_admin_group_01',
        operatorOpenId: 'ou_admin_12345678',
        actionValue: {
          decisionId: 'dec_1',
          revision: 0,
          actionDigest: 'sha256:card0',
          action: 'approve',
          reason: `ok ${verifyTok}`,
        },
      })
      expect(adminCard).toEqual({ kind: 'dispatched', requestId: asRequestId('ch:fs:card:evt_fs_admin_card') })
      expect(callbacks).toHaveLength(1)
      expect(callbacks[0]?.input.revision).toBe(0)
      const inboxAfterCard = unwrapOk(await agentClient.messaging.query('inbox', {}))
      const proofMsg = inboxAfterCard.items.find(
        (i) => i.message.content[0]?.kind === 'text' && i.message.content[0].text === 'card_proof:dec_1:rev0:approve',
      )
      expect(proofMsg?.message.from).toBe('p_human_admin')
      assertNoSecretLeak(callbacks, secrets, 'feishu callbacks')
      assertNoSecretLeak(inboxAfterCard.items, secrets, 'p_agent inbox after card')

      // 6. Per-endpoint revocation stops future Feishu ingress immediately
      unwrapOk(
        await stack.owner.organization.command('revoke', {
          requestId: asRequestId('req_fs_revoke_admin'),
          target: { kind: 'binding', bindingId: adminBinding.bindingId },
        }),
      )
      const afterRevoke = await fsRuntime.handleInboundEvent({
        kind: 'im.message.receive_v1',
        eventId: 'evt_fs_after_revoke',
        sender: { openId: 'ou_admin_12345678', senderType: 'user' },
        content: JSON.stringify({ text: 'after revoke' }),
      })
      expect(afterRevoke.kind).toBe('rejected')
      if (afterRevoke.kind === 'rejected') {
        expect(['NOT_FOUND', 'FORBIDDEN']).toContain(afterRevoke.code)
      }

      assertNoSecretLeak(await listAudit(stack.owner), secrets, 'feishu audit log')
    } finally {
      unregIngress()
    }
  })

  it('ADR-0013 §A.7 policy control & failover: accepts app-qualified cli_A:ou_*, rejects bare/foreign-app policy candidates, and fails over Feishu -> Telegram', async () => {
    const stack = await composeM2Stack({ dirPrefix: 'p30-04-feishu-policy-' })
    stacks.push(stack)

    unwrapOk(
      await stack.owner.organization.command('commit', {
        requestId: asRequestId('req_fs_pol_setup'),
        changes: [
          { kind: 'createParticipant', id: 'p_conductor', participantKind: 'agent', name: 'Conductor' },
          { kind: 'createParticipant', id: 'p_human', participantKind: 'human', name: 'Human' },
          { kind: 'grantCapability', id: 'g_cond_send', principalId: 'p_conductor', capability: 'messaging.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
        ],
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fs_pol_bind_fs'),
        participantId: 'p_human',
        endpointRef: 'feishu:cli_appA:ou_human_12345678',
      }),
    )
    unwrapOk(
      await stack.owner.organization.command('bindEndpoint', {
        requestId: asRequestId('req_fs_pol_bind_tg'),
        participantId: 'p_human',
        endpointRef: 'telegram:bot_77:5551234',
      }),
    )

    const fsApi = new FakeFeishuApiClient()
    const tgApi = new FakeTelegramApiClient()
    const fsRuntime = createFeishuChannelRuntime({
      appId: 'cli_appA',
      dbPath: join(stack.dataDir, 'feishu-pol.sqlite'),
      apiClient: fsApi,
      access: stack.access,
    })
    const tgRuntime = createTelegramChannelRuntime({
      botId: 'bot_77',
      dbPath: join(stack.dataDir, 'telegram-pol.sqlite'),
      apiClient: tgApi,
      access: stack.access,
    })
    fsRuntimes.push(fsRuntime)
    tgRuntimes.push(tgRuntime)

    // Observe directly at the registered Feishu transport's deliver boundary (proves messaging's
    // filterPolicyCandidatesByActiveBindings rejects invalid candidates before transport.deliver).
    const transportDeliverCalls: Array<{
      accountId: string
      messageIds: readonly string[]
      deliveryIds: readonly string[]
    }> = []
    const unregFs = stack.msgRuntime.registry.register('endpoint', {
      id: fsRuntime.transport.id,
      async deliver(address, outbound) {
        transportDeliverCalls.push({
          accountId: address.accountId,
          messageIds: outbound.members.map((m) => m.message.id),
          deliveryIds: outbound.members.map((m) => m.deliveryId),
        })
        return fsRuntime.transport.deliver(address, outbound)
      },
      ...(fsRuntime.transport.reconcile ? { reconcile: fsRuntime.transport.reconcile } : {}),
    })
    const unregTg = stack.msgRuntime.registry.register('endpoint', tgRuntime.transport)

    const unregWakeup = stack.msgRuntime.registry.register('wakeupPolicy', {
      id: 'feishu-e2e-no-cooldown',
      maxHops: 4,
      cooldownMs: 0,
      batchWindowMs: 0,
      perParticipantBudget: 10,
      budgetWindowMs: 60_000,
      queueWhenRunning: false,
    })

    let policyCandidates: Array<{
      endpointRef: string
      address: { providerId: string; accountId: string; conversationId?: string }
    }> = []
    const unregPolicy = stack.msgRuntime.registry.register('endpointPolicy', {
      id: 'feishu-policy-control',
      select: () => policyCandidates,
    })

    const conductorClient = unwrapOk(
      await stack.access.authenticate({ kind: 'localOwner', secret: stack.ownerSecret() }),
    )

    const drainOutbox = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        const step = await stack.msgRuntime.worker.processOnce()
        if (step.kind === 'idle') break
      }
    }

    try {
      // 1. Explicit policy returning bare ou_* and foreign-app cli_appB:ou_* (paired with both active
      //    app-A endpointRef and foreign app-B endpointRef) -> ALL filtered out BEFORE transport.deliver!
      policyCandidates = [
        {
          endpointRef: 'feishu:cli_appA:ou_human_12345678',
          address: { providerId: 'feishu', accountId: 'ou_human_12345678' },
        },
        {
          endpointRef: 'feishu:cli_appA:ou_human_12345678',
          address: { providerId: 'feishu', accountId: 'cli_appB:ou_human_12345678' },
        },
        {
          endpointRef: 'feishu:cli_appB:ou_human_12345678',
          address: { providerId: 'feishu', accountId: 'cli_appB:ou_human_12345678' },
        },
      ]
      unwrapOk(
        await conductorClient.messaging.command('send', {
          requestId: asRequestId('req_pol_reject_bare_foreign'),
          to: 'p_human',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'must not deliver to bare or foreign app' }],
          delivery: 'wake',
        }),
      )
      await drainOutbox()
      expect(transportDeliverCalls).toHaveLength(0)
      expect(fsApi.sent).toHaveLength(0)

      // 2. Explicit policy returning app-qualified cli_appA:ou_human_12345678 -> reaches transport & correlates messageId
      policyCandidates = [
        {
          endpointRef: 'feishu:cli_appA:ou_human_12345678',
          address: { providerId: 'feishu', accountId: 'cli_appA:ou_human_12345678' },
        },
      ]
      const qualifiedSend = unwrapOk(
        await conductorClient.messaging.command('send', {
          requestId: asRequestId('req_pol_accept_qualified'),
          to: 'p_human',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'delivered to app-qualified feishu' }],
          delivery: 'wake',
        }),
      )
      await drainOutbox()
      expect(transportDeliverCalls).toHaveLength(1)
      expect(transportDeliverCalls[0]?.accountId).toBe('cli_appA:ou_human_12345678')
      expect(transportDeliverCalls[0]?.deliveryIds).toContain(qualifiedSend.deliveryId)
      expect(transportDeliverCalls[0]?.messageIds).toContain(qualifiedSend.messageId)
      expect(fsApi.sent.at(-1)?.request.receiveId).toBe('ou_human_12345678')
      const fsCountBeforeFailover = fsApi.sent.length

      // 3. Primary-to-backup failover: Feishu primary returns non-retryable 4xx (FS_230002) -> fails over to Telegram
      fsApi.enqueueResult({ kind: 'client_error', status: 400, feishuCode: 230002, message: 'bot removed' })
      policyCandidates = [
        {
          endpointRef: 'feishu:cli_appA:ou_human_12345678',
          address: { providerId: 'feishu', accountId: 'cli_appA:ou_human_12345678' },
        },
        {
          endpointRef: 'telegram:bot_77:5551234',
          address: { providerId: 'telegram', accountId: '5551234', conversationId: '5551234' },
        },
      ]
      unwrapOk(
        await conductorClient.messaging.command('send', {
          requestId: asRequestId('req_pol_failover_fs_tg'),
          to: 'p_human',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'failover to telegram backup' }],
          delivery: 'wake',
        }),
      )
      await drainOutbox()
      expect(fsApi.sent).toHaveLength(fsCountBeforeFailover + 1)
      expect(tgApi.sent).toHaveLength(1)
      expect(tgApi.sent[0]?.chatId).toBe('5551234')
      expect(tgApi.sent[0]?.text).toBe('failover to telegram backup')
    } finally {
      unregPolicy()
      unregWakeup()
      unregTg()
      unregFs()
    }
  })
})
