/**
 * Fake-channel E2E integration tests for `@conductable/messaging` + `@conductable/organization`
 * channel ingress, webhook idempotency, grant authorization, per-endpoint revocation, and outbound
 * reply delivery with `endpointPolicy` failover (ADR-0013, R03, R06, R08).
 */
import type { IngressId } from '../../packages/api-v1/src/access/index.js'
import { asRequestId } from '../../packages/api-v1/src/common/index.js'
import { describe, expect, it } from 'vitest'
import {
  MessagingRepository,
  createMessagingRuntime,
  openMessagingDb,
  parseBindingEndpointRef,
} from '../../packages/messaging/src/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../packages/organization/src/index.js'
import { createTestAccessService, unwrapOk } from './access-fixture.js'

const OWNER_CRED = { kind: 'localOwner' as const, secret: 'test-local-owner-secret' }
const TG_INGRESS = 'channel:telegram:bot42' as IngressId
const DC_INGRESS = 'channel:discord:app99' as IngressId
const AGENT_INGRESS = 'agent:dsh' as IngressId

describe('W2 (ADR-0013): messaging <-> fake-channel E2E (inbound auth, webhook idempotency, authz, outbound failover)', () => {
  it('routes authenticated channel webhooks with idempotency, enforces scope grants & per-endpoint revocation, and delivers outbound replies with endpointPolicy failover', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    try {
      const now = 200_000
      const orgRepo = new OrganizationRepository(orgDb, () => now)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo, clock: () => now })

      const msgRepo = new MessagingRepository(msgDb, () => now)
      const msgRuntime = createMessagingRuntime({
        repository: msgRepo,
        clock: () => now,
        lookupActiveBindings: participantId => orgRepo.listBindings({ participantId, status: 'active' }),
      })

      const access = createTestAccessService()
      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)

      // Single-use channelIdentity assertion stores (matching L7's channel adapter contract)
      const tgAssertions = new Map<string, string>()
      const dcAssertions = new Map<string, string>()
      const agentTokens = new Map<string, { endpointRef: string; epoch: number }>()

      access.register('ingress', {
        id: TG_INGRESS,
        accepts: ['channelIdentity'],
        async verify(cred) {
          if (cred.kind !== 'channelIdentity') return undefined
          const endpointRef = tgAssertions.get(cred.assertion)
          if (!endpointRef) return undefined
          tgAssertions.delete(cred.assertion)
          return { endpointRef }
        },
      })
      access.register('ingress', {
        id: DC_INGRESS,
        accepts: ['channelIdentity'],
        async verify(cred) {
          if (cred.kind !== 'channelIdentity') return undefined
          const endpointRef = dcAssertions.get(cred.assertion)
          if (!endpointRef) return undefined
          dcAssertions.delete(cred.assertion)
          return { endpointRef }
        },
      })
      access.register('ingress', {
        id: AGENT_INGRESS,
        accepts: ['endpointBinding'],
        async verify(cred) {
          return cred.kind === 'endpointBinding' ? agentTokens.get(cred.token) : undefined
        },
      })

      // Seed organization: human with Telegram (primary) + Discord (backup), agent, and two scopes
      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('e2e-ch-seed'),
          changes: [
            { kind: 'createScope', id: 's_restricted', name: 'Restricted', parentUnitId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'createParticipant', id: 'p_human', participantKind: 'human', name: 'Alice' },
            { kind: 'createParticipant', id: 'p_agent', participantKind: 'agent', name: 'Worker' },
            { kind: 'grantCapability', principalId: 'p_human', capability: 'messaging.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_human', capability: 'messaging.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_human', capability: 'messaging.send', scopeId: 's_restricted', effect: 'deny' },
            { kind: 'grantCapability', principalId: 'p_agent', capability: 'messaging.send', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'grantCapability', principalId: 'p_agent', capability: 'messaging.read', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )

      const tgBind = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('e2e-bind-tg'),
          participantId: 'p_human',
          endpointRef: 'telegram:bot42:100123456',
          primary: true,
        }),
      )
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('e2e-bind-dc'),
          participantId: 'p_human',
          endpointRef: 'discord:app99:8877665544',
          primary: false,
        }),
      )
      const agentBind = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('e2e-bind-agent'),
          participantId: 'p_agent',
          endpointRef: 'dsh:local:agent-1',
          primary: true,
        }),
      )
      agentTokens.set('tok-agent', { endpointRef: 'dsh:local:agent-1', epoch: agentBind.epoch })

      // Register wakeup policy (no cooldown) + endpointPolicy (primary Telegram -> backup Discord) + fake transports
      const outboundLog: Array<{ providerId: string; accountId: string; text: string; deliveryId: string }> = []
      let failTelegram = false

      const dW = msgRuntime.registry.register('wakeupPolicy', {
        id: 'e2e-ch-wakeup',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dPolicy = msgRuntime.registry.register('endpointPolicy', {
        id: 'e2e-ch-routing',
        select(ctx) {
          return ctx.activeBindings
            .toSorted((a, b) => Number(b.primary) - Number(a.primary) || b.epoch - a.epoch)
            .flatMap(b => {
              const address = parseBindingEndpointRef(b.endpointRef)
              return address ? [{ endpointRef: b.endpointRef, address }] : []
            })
        },
      })
      const dDsh = msgRuntime.registry.register('endpoint', {
        id: 'dsh',
        async deliver(_addr, out) {
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const, externalReceiptId: `dsh-${m.deliveryId}` } }))
        },
      })
      const dTg = msgRuntime.registry.register('endpoint', {
        id: 'telegram',
        async deliver(addr, out) {
          for (const m of out.members) {
            const text = m.message.content[0]?.kind === 'text' ? m.message.content[0].text : ''
            outboundLog.push({ providerId: addr.providerId, accountId: addr.accountId, text, deliveryId: m.deliveryId })
          }
          if (failTelegram) {
            return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'failed' as const, retryable: false, errorCode: 'USER_BLOCKED' } }))
          }
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const, externalReceiptId: `tg-${m.deliveryId}` } }))
        },
      })
      const dDc = msgRuntime.registry.register('endpoint', {
        id: 'discord',
        async deliver(addr, out) {
          for (const m of out.members) {
            const text = m.message.content[0]?.kind === 'text' ? m.message.content[0].text : ''
            outboundLog.push({ providerId: addr.providerId, accountId: addr.accountId, text, deliveryId: m.deliveryId })
          }
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const, externalReceiptId: `dc-${m.deliveryId}` } }))
        },
      })

      try {
        // 1. Unbound Telegram user is refused at authenticate with NOT_FOUND
        tgAssertions.set('assert-stranger', 'telegram:bot42:999999999')
        const strangerAuth = await access.authenticate({ kind: 'channelIdentity', ingressId: TG_INGRESS, assertion: 'assert-stranger' })
        expect(strangerAuth.ok).toBe(false)
        if (!strangerAuth.ok) expect(strangerAuth.error.code).toBe('NOT_FOUND')

        // 2. Bound human authenticates via Telegram channelIdentity and sends an inbound webhook message
        tgAssertions.set('assert-alice-1', 'telegram:bot42:100123456')
        const aliceTg = unwrapOk(await access.authenticate({ kind: 'channelIdentity', ingressId: TG_INGRESS, assertion: 'assert-alice-1' }))
        const inbound = unwrapOk(
          await aliceTg.messaging.command('send', {
            requestId: asRequestId('ch:tg:upd_100'),
            to: 'p_agent',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'hello from telegram' }],
            delivery: 'inbox',
          }),
        )
        expect(inbound.replayed).toBe(false)
        expect(inbound.state).toBe('accepted')
        expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: inbound.deliveryId })

        // 3. Redelivered webhook with same channel event ID is an idempotent no-op (including across a fresh single-use assertion / new bound client); payload mismatch is CONFLICT
        tgAssertions.set('assert-alice-replay', 'telegram:bot42:100123456')
        const aliceTgReplay = unwrapOk(await access.authenticate({ kind: 'channelIdentity', ingressId: TG_INGRESS, assertion: 'assert-alice-replay' }))
        const redelivered = unwrapOk(
          await aliceTgReplay.messaging.command('send', {
            requestId: asRequestId('ch:tg:upd_100'),
            to: 'p_agent',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'hello from telegram' }],
            delivery: 'inbox',
          }),
        )
        expect(redelivered.replayed).toBe(true)
        expect(redelivered.messageId).toBe(inbound.messageId)
        expect(redelivered.deliveryId).toBe(inbound.deliveryId)

        const tampered = await aliceTg.messaging.command('send', {
          requestId: asRequestId('ch:tg:upd_100'),
          to: 'p_agent',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'tampered body' }],
          delivery: 'inbox',
        })
        expect(tampered.ok).toBe(false)
        if (!tampered.ok) expect(tampered.error.code).toBe('CONFLICT')

        // 4. Existing grant authz applies to channel-authenticated principals (explicit deny in s_restricted -> FORBIDDEN + audit deny)
        const deniedSend = await aliceTg.messaging.command('send', {
          requestId: asRequestId('ch:tg:upd_101'),
          to: 'p_agent',
          scopeId: 's_restricted',
          kind: 'direct',
          content: [{ kind: 'text', text: 'blocked in restricted scope' }],
          delivery: 'inbox',
        })
        expect(deniedSend.ok).toBe(false)
        if (!deniedSend.ok) expect(deniedSend.error.code).toBe('FORBIDDEN')
        const audit = unwrapOk(await owner.query('audit', { scopeId: 's_restricted' }))
        expect(audit.items.some(a => a.actorId === 'p_human' && a.action === 'messaging.send' && a.decision === 'deny')).toBe(true)

        // 5. Agent reads inbox (from === 'p_human') and sends an outbound reply -> outbox delivers to Telegram (accepted -> delivered -> processed)
        const agent = unwrapOk(await access.authenticate({ kind: 'endpointBinding', ingressId: AGENT_INGRESS, token: 'tok-agent' }))
        const agentInbox = unwrapOk(await agent.messaging.query('inbox', { scopeId: DEFAULT_PERSONAL_SCOPE_ID }))
        expect(agentInbox.items).toHaveLength(1)
        expect(agentInbox.items[0]?.message.from).toBe('p_human')

        const reply1 = unwrapOk(
          await agent.messaging.command('reply', {
            requestId: asRequestId('agent-reply-1'),
            replyTo: inbound.messageId,
            content: [{ kind: 'text', text: 'reply via telegram' }],
            delivery: 'wake',
          }),
        )
        expect(unwrapOk(await agent.messaging.query('delivery', { deliveryId: reply1.deliveryId })).state).toBe('accepted')
        expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: reply1.deliveryId })
        expect(unwrapOk(await agent.messaging.query('delivery', { deliveryId: reply1.deliveryId })).state).toBe('delivered')
        expect(outboundLog).toEqual([
          { providerId: 'telegram', accountId: '100123456', text: 'reply via telegram', deliveryId: reply1.deliveryId },
        ])

        const ack1 = unwrapOk(await aliceTg.messaging.command('ack', { requestId: asRequestId('ch:tg:ack_1'), deliveryId: reply1.deliveryId }))
        expect(ack1.state).toBe('processed')
        expect(unwrapOk(await agent.messaging.query('delivery', { deliveryId: reply1.deliveryId })).state).toBe('processed')

        // 6. Primary Telegram fails non-retryably -> endpointPolicy fails over outbound reply to Discord backup
        failTelegram = true
        const reply2 = unwrapOk(
          await agent.messaging.command('reply', {
            requestId: asRequestId('agent-reply-2'),
            replyTo: inbound.messageId,
            content: [{ kind: 'text', text: 'reply failover to discord' }],
            delivery: 'wake',
          }),
        )
        expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: reply2.deliveryId })
        const reply2Attempts = outboundLog.filter(entry => entry.deliveryId === reply2.deliveryId)
        expect(reply2Attempts).toEqual([
          {
            providerId: 'telegram',
            accountId: '100123456',
            text: 'reply failover to discord',
            deliveryId: reply2.deliveryId,
          },
          {
            providerId: 'discord',
            accountId: '8877665544',
            text: 'reply failover to discord',
            deliveryId: reply2.deliveryId,
          },
        ])

        // 7. Per-endpoint revocation: revoking Telegram invalidates aliceTg immediately while Discord stays active
        unwrapOk(await owner.command('revoke', { requestId: asRequestId('e2e-rev-tg'), target: { kind: 'binding', bindingId: tgBind.bindingId } }))
        const afterRevoke = await aliceTg.messaging.query('inbox', {})
        expect(afterRevoke.ok).toBe(false)
        if (!afterRevoke.ok) expect(afterRevoke.error.code).toBe('FORBIDDEN')

        dcAssertions.set('assert-alice-dc', 'discord:app99:8877665544')
        const aliceDc = unwrapOk(await access.authenticate({ kind: 'channelIdentity', ingressId: DC_INGRESS, assertion: 'assert-alice-dc' }))
        const ack2 = unwrapOk(await aliceDc.messaging.command('ack', { requestId: asRequestId('ch:dc:ack_2'), deliveryId: reply2.deliveryId }))
        expect(ack2.state).toBe('processed')
      } finally {
        dDc()
        dTg()
        dDsh()
        dPolicy()
        dW()
      }
    } finally {
      msgDb.close()
      orgDb.close()
    }
  })

  it('refreshes active candidates before failover so a backup revoked during primary delivery is skipped under default routing', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    try {
      const orgRepo = new OrganizationRepository(orgDb)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
      const msgRepo = new MessagingRepository(msgDb)
      const msgRuntime = createMessagingRuntime({
        repository: msgRepo,
        lookupActiveBindings: participantId => orgRepo.listBindings({ participantId, status: 'active' }),
      })

      const access = createTestAccessService()
      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)

      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      const ownerMsg = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('rev-failover-init'),
          changes: [{ kind: 'createParticipant', id: 'p_human', participantKind: 'human', name: 'Alice' }],
        }),
      )
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('rev-failover-tg'),
          participantId: 'p_human',
          endpointRef: 'telegram:bot42:100123456',
          primary: true,
        }),
      )
      const dcBind = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('rev-failover-dc'),
          participantId: 'p_human',
          endpointRef: 'discord:app99:8877665544',
          primary: false,
        }),
      )

      const attempts: Array<{ providerId: string; accountId: string; deliveryId: string }> = []
      let revokeDiscordInPrimary = false
      const dW = msgRuntime.registry.register('wakeupPolicy', {
        id: 'rev-failover-wakeup',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dTg = msgRuntime.registry.register('endpoint', {
        id: 'telegram',
        async deliver(addr, out) {
          for (const m of out.members) {
            attempts.push({ providerId: addr.providerId, accountId: addr.accountId, deliveryId: m.deliveryId })
          }
          if (revokeDiscordInPrimary) {
            unwrapOk(
              await owner.command('revoke', {
                requestId: asRequestId('rev-failover-revoke-dc'),
                target: { kind: 'binding', bindingId: dcBind.bindingId },
              }),
            )
          }
          return out.members.map(m => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'failed' as const, retryable: false, errorCode: 'USER_BLOCKED' },
          }))
        },
      })
      const dDc = msgRuntime.registry.register('endpoint', {
        id: 'discord',
        async deliver(addr, out) {
          for (const m of out.members) {
            attempts.push({ providerId: addr.providerId, accountId: addr.accountId, deliveryId: m.deliveryId })
          }
          return out.members.map(m => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered' as const, externalReceiptId: `dc-${m.deliveryId}` },
          }))
        },
      })

      try {
        // Control: default routing (no endpointPolicy) fails over from Telegram to active Discord backup
        const control = unwrapOk(
          await ownerMsg.command('send', {
            requestId: asRequestId('rev-failover-control'),
            to: 'p_human',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'control failover' }],
            delivery: 'wake',
          }),
        )
        expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: control.deliveryId })
        expect(attempts.filter(a => a.deliveryId === control.deliveryId)).toEqual([
          { providerId: 'telegram', accountId: '100123456', deliveryId: control.deliveryId },
          { providerId: 'discord', accountId: '8877665544', deliveryId: control.deliveryId },
        ])

        // Regression: Discord backup revoked inside the failing Telegram deliver callback is skipped on failover
        revokeDiscordInPrimary = true
        const revoked = unwrapOk(
          await ownerMsg.command('send', {
            requestId: asRequestId('rev-failover-revoked'),
            to: 'p_human',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'backup revoked mid-flight' }],
            delivery: 'wake',
          }),
        )
        expect(await msgRuntime.worker.processOnce()).toMatchObject({
          kind: 'dead_letter',
          deliveryId: revoked.deliveryId,
          errorCode: 'USER_BLOCKED',
        })
        expect(attempts.filter(a => a.deliveryId === revoked.deliveryId)).toEqual([
          { providerId: 'telegram', accountId: '100123456', deliveryId: revoked.deliveryId },
        ])
      } finally {
        dDc()
        dTg()
        dW()
      }
    } finally {
      msgDb.close()
      orgDb.close()
    }
  })

  it('excludes channel transports from standalone single-provider fallback (defers without calling telegram or discord)', async () => {
    for (const platform of ['telegram', 'discord'] as const) {
      const msgDb = openMessagingDb(':memory:')
      try {
        const msgRepo = new MessagingRepository(msgDb)
        // Intentionally omit lookupActiveBindings (standalone mode)
        const msgRuntime = createMessagingRuntime({ repository: msgRepo })
        const access = createTestAccessService()
        access.register('view', msgRuntime.viewProvider)
        const ownerMsg = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

        let calls = 0
        const dW = msgRuntime.registry.register('wakeupPolicy', {
          id: `standalone-no-fallback-${platform}`,
          maxHops: 4,
          cooldownMs: 0,
          batchWindowMs: 0,
          perParticipantBudget: 10,
          budgetWindowMs: 60_000,
          queueWhenRunning: false,
        })
        const dCh = msgRuntime.registry.register('endpoint', {
          id: platform,
          async deliver(_addr, out) {
            calls += 1
            return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
          },
        })
        try {
          const sent = unwrapOk(
            await ownerMsg.command('send', {
              requestId: asRequestId(`standalone-no-ch-${platform}`),
              to: '123456789',
              scopeId: DEFAULT_PERSONAL_SCOPE_ID,
              kind: 'direct',
              content: [{ kind: 'text', text: 'must not route to unbound numeric participant id' }],
              delivery: 'wake',
            }),
          )
          expect(await msgRuntime.worker.processOnce()).toMatchObject({
            kind: 'deferred',
            deliveryId: sent.deliveryId,
            reason: 'endpoint-provider-missing',
          })
          expect(calls).toBe(0)
        } finally {
          dCh()
          dW()
        }
      } finally {
        msgDb.close()
      }
    }
  })

  it('validates fixed endpointPolicy channel candidates against active bindings on initial dispatch and failover while preserving conversation/thread routing', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    try {
      const orgRepo = new OrganizationRepository(orgDb)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
      const msgRepo = new MessagingRepository(msgDb)
      const msgRuntime = createMessagingRuntime({
        repository: msgRepo,
        lookupActiveBindings: participantId => orgRepo.listBindings({ participantId, status: 'active' }),
      })

      const access = createTestAccessService()
      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)

      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      const ownerMsg = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('fixed-pol-init'),
          changes: [{ kind: 'createParticipant', id: 'p_human', participantKind: 'human', name: 'Alice' }],
        }),
      )
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('fixed-pol-tg'),
          participantId: 'p_human',
          endpointRef: 'telegram:bot42:100123456',
          primary: true,
        }),
      )
      const dcBind = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('fixed-pol-dc'),
          participantId: 'p_human',
          endpointRef: 'discord:app99:8877665544',
          primary: false,
        }),
      )

      const attempts: Array<{ providerId: string; accountId: string; conversationId?: string; threadId?: string; deliveryId: string }> = []
      let failTelegram = false
      let revokeDiscordInPrimary = false
      const dW = msgRuntime.registry.register('wakeupPolicy', {
        id: 'fixed-pol-wakeup',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      // Fixed policy ignoring ctx.activeBindings (including a mismatched account candidate that must be filtered out)
      const dPolicy = msgRuntime.registry.register('endpointPolicy', {
        id: 'fixed-channel-policy',
        select() {
          return [
            {
              endpointRef: 'telegram:bot42:100123456',
              address: { providerId: 'telegram', accountId: '999999999' }, // mismatched accountId -> must be dropped
            },
            {
              endpointRef: 'telegram:bot42:100123456',
              address: { providerId: 'telegram', accountId: '100123456', conversationId: 'dm-100', threadId: 't-7' },
            },
            {
              endpointRef: 'discord:app99:8877665544',
              address: { providerId: 'discord', accountId: '8877665544', conversationId: 'dm-dc', threadId: 'th-9' },
            },
          ]
        },
      })
      const dTg = msgRuntime.registry.register('endpoint', {
        id: 'telegram',
        async deliver(addr, out) {
          for (const m of out.members) {
            attempts.push({
              providerId: addr.providerId,
              accountId: addr.accountId,
              ...(addr.conversationId !== undefined ? { conversationId: addr.conversationId } : {}),
              ...(addr.threadId !== undefined ? { threadId: addr.threadId } : {}),
              deliveryId: m.deliveryId,
            })
          }
          if (revokeDiscordInPrimary) {
            unwrapOk(
              await owner.command('revoke', {
                requestId: asRequestId('fixed-pol-revoke-dc'),
                target: { kind: 'binding', bindingId: dcBind.bindingId },
              }),
            )
          }
          if (failTelegram) {
            return out.members.map(m => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'failed' as const, retryable: false, errorCode: 'USER_BLOCKED' },
            }))
          }
          return out.members.map(m => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered' as const, externalReceiptId: `tg-${m.deliveryId}` },
          }))
        },
      })
      const dDc = msgRuntime.registry.register('endpoint', {
        id: 'discord',
        async deliver(addr, out) {
          for (const m of out.members) {
            attempts.push({
              providerId: addr.providerId,
              accountId: addr.accountId,
              ...(addr.conversationId !== undefined ? { conversationId: addr.conversationId } : {}),
              ...(addr.threadId !== undefined ? { threadId: addr.threadId } : {}),
              deliveryId: m.deliveryId,
            })
          }
          return out.members.map(m => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered' as const, externalReceiptId: `dc-${m.deliveryId}` },
          }))
        },
      })

      try {
        // 1. Mismatched account candidate is dropped; valid active Telegram candidate keeps conversationId + threadId
        const m1 = unwrapOk(
          await ownerMsg.command('send', {
            requestId: asRequestId('fixed-pol-m1'),
            to: 'p_human',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'preserve routing' }],
            delivery: 'wake',
          }),
        )
        expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: m1.deliveryId })
        expect(attempts.filter(a => a.deliveryId === m1.deliveryId)).toEqual([
          { providerId: 'telegram', accountId: '100123456', conversationId: 'dm-100', threadId: 't-7', deliveryId: m1.deliveryId },
        ])

        // 2. Fixed policy failover: Telegram revokes Discord mid-flight and returns USER_BLOCKED -> 0 Discord calls, dead_letter USER_BLOCKED
        failTelegram = true
        revokeDiscordInPrimary = true
        const m2 = unwrapOk(
          await ownerMsg.command('send', {
            requestId: asRequestId('fixed-pol-m2'),
            to: 'p_human',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'fixed policy revoked backup' }],
            delivery: 'wake',
          }),
        )
        expect(await msgRuntime.worker.processOnce()).toMatchObject({
          kind: 'dead_letter',
          deliveryId: m2.deliveryId,
          errorCode: 'USER_BLOCKED',
        })
        expect(attempts.filter(a => a.deliveryId === m2.deliveryId)).toEqual([
          { providerId: 'telegram', accountId: '100123456', conversationId: 'dm-100', threadId: 't-7', deliveryId: m2.deliveryId },
        ])
      } finally {
        dDc()
        dTg()
        dPolicy()
        dW()
      }
    } finally {
      msgDb.close()
      orgDb.close()
    }
  })

  it('refreshes the primary route after awaiting batch peers so a primary revoked during peer lookup never receives external I/O', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    try {
      const orgRepo = new OrganizationRepository(orgDb)
      orgRepo.ensureDefaultPersonalOrg()
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo })

      const access = createTestAccessService()
      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)

      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('batch-rev-init'),
          changes: [{ kind: 'createParticipant', id: 'p_human', participantKind: 'human', name: 'Alice' }],
        }),
      )
      const tgBind = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('batch-rev-tg'),
          participantId: 'p_human',
          endpointRef: 'telegram:bot42:100123456',
          primary: true,
        }),
      )
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('batch-rev-dc'),
          participantId: 'p_human',
          endpointRef: 'discord:app99:8877665544',
          primary: false,
        }),
      )

      let lookupCalls = 0
      const msgRepo = new MessagingRepository(msgDb)
      const msgRuntime = createMessagingRuntime({
        repository: msgRepo,
        lookupActiveBindings: async participantId => {
          lookupCalls += 1
          // On the second lookup (peer route resolution), revoke primary Telegram before returning active bindings
          if (lookupCalls === 2) {
            unwrapOk(
              await owner.command('revoke', {
                requestId: asRequestId('batch-rev-revoke-tg'),
                target: { kind: 'binding', bindingId: tgBind.bindingId },
              }),
            )
          }
          return orgRepo.listBindings({ participantId, status: 'active' })
        },
      })
      access.register('view', msgRuntime.viewProvider)
      const ownerMsg = unwrapOk(await access.authenticate(OWNER_CRED)).messaging

      const telegramCalls: string[] = []
      const discordDelivered: string[] = []
      const dW = msgRuntime.registry.register('wakeupPolicy', {
        id: 'batch-rev-wakeup',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dTg = msgRuntime.registry.register('endpoint', {
        id: 'telegram',
        async deliver(_addr, out) {
          telegramCalls.push(...out.members.map(m => m.deliveryId))
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })
      const dDc = msgRuntime.registry.register('endpoint', {
        id: 'discord',
        async deliver(_addr, out) {
          discordDelivered.push(...out.members.map(m => m.deliveryId))
          return out.members.map(m => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
        },
      })

      try {
        const b1 = unwrapOk(
          await ownerMsg.command('send', {
            requestId: asRequestId('batch-rev-m1'),
            to: 'p_human',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'batch 1' }],
            delivery: 'batch',
          }),
        )
        const b2 = unwrapOk(
          await ownerMsg.command('send', {
            requestId: asRequestId('batch-rev-m2'),
            to: 'p_human',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'batch 2' }],
            delivery: 'batch',
          }),
        )

        // First processOnce detects primary route changed during peer lookup and defers without calling Telegram
        expect(await msgRuntime.worker.processOnce()).toMatchObject({
          kind: 'deferred',
          reason: 'route-changed',
        })
        expect(telegramCalls).toEqual([])

        // Subsequent processOnce drains both messages cleanly to active Discord backup
        const second = await msgRuntime.worker.processOnce()
        expect(second.kind).toBe('delivered')
        if (discordDelivered.length < 2) {
          const third = await msgRuntime.worker.processOnce()
          expect(third.kind).toBe('delivered')
        }
        expect(telegramCalls).toEqual([])
        expect(new Set(discordDelivered)).toEqual(new Set([b1.deliveryId, b2.deliveryId]))
      } finally {
        dDc()
        dTg()
        dW()
      }
    } finally {
      msgDb.close()
      orgDb.close()
    }
  })

  it('ADR-0013 §A.5/§A.6: maps feishu:<appId>:<openId> to accountId=<appId>:<openId> across default failover and policy routing', async () => {
    const orgDb = openOrganizationDb(':memory:')
    const msgDb = openMessagingDb(':memory:')
    try {
      const orgRepo = new OrganizationRepository(orgDb)
      const orgRuntime = createOrganizationRuntime({ repository: orgRepo })
      const msgRepo = new MessagingRepository(msgDb)
      const msgRuntime = createMessagingRuntime({
        repository: msgRepo,
        lookupActiveBindings: participantId => orgRepo.listBindings({ participantId, status: 'active' }),
      })

      const access = createTestAccessService()
      access.register('authority', orgRuntime.authority)
      access.register('view', orgRuntime.viewProvider)
      access.register('view', msgRuntime.viewProvider)

      const owner = unwrapOk(await access.authenticate(OWNER_CRED)).organization
      const ownerMsg = unwrapOk(await access.authenticate(OWNER_CRED)).messaging
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('feishu-init'),
          changes: [{ kind: 'createParticipant', id: 'p_feishu', participantKind: 'human', name: 'Feishu User' }],
        }),
      )
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('feishu-bind-a'),
          participantId: 'p_feishu',
          endpointRef: 'feishu:cli_appA:ou_12345678',
          primary: true,
        }),
      )
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('feishu-bind-b'),
          participantId: 'p_feishu',
          endpointRef: 'feishu:cli_appB:ou_12345678',
          primary: false,
        }),
      )

      const delivered: Array<{ providerId: string; accountId: string; deliveryId: string }> = []
      const dW = msgRuntime.registry.register('wakeupPolicy', {
        id: 'feishu-wakeup',
        maxHops: 4,
        cooldownMs: 0,
        batchWindowMs: 0,
        perParticipantBudget: 10,
        budgetWindowMs: 60_000,
        queueWhenRunning: false,
      })
      const dFs = msgRuntime.registry.register('endpoint', {
        id: 'feishu',
        async deliver(addr, out) {
          for (const m of out.members) {
            delivered.push({ providerId: addr.providerId, accountId: addr.accountId, deliveryId: m.deliveryId })
          }
          if (addr.accountId === 'cli_appA:ou_12345678') {
            return out.members.map(m => ({
              deliveryId: m.deliveryId,
              receipt: { kind: 'failed' as const, retryable: false, errorCode: 'APP_ROTATED' },
            }))
          }
          return out.members.map(m => ({
            deliveryId: m.deliveryId,
            receipt: { kind: 'delivered' as const, externalReceiptId: `fs-${m.deliveryId}` },
          }))
        },
      })

      try {
        // 1. Default routing preserves appId in accountId so cli_appA and cli_appB do not collide, and fails over cleanly
        const def = unwrapOk(
          await ownerMsg.command('send', {
            requestId: asRequestId('feishu-default-failover'),
            to: 'p_feishu',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'app rotation failover' }],
            delivery: 'wake',
          }),
        )
        expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: def.deliveryId })
        expect(delivered.filter(d => d.deliveryId === def.deliveryId)).toEqual([
          { providerId: 'feishu', accountId: 'cli_appA:ou_12345678', deliveryId: def.deliveryId },
          { providerId: 'feishu', accountId: 'cli_appB:ou_12345678', deliveryId: def.deliveryId },
        ])

        // 2. Policy routing validates `<appId>:<openId>` via parseBindingEndpointRef in filterPolicyCandidatesByActiveBindings
        let mode: 'valid' | 'bare-open-id' = 'valid'
        const dPolicy = msgRuntime.registry.register('endpointPolicy', {
          id: 'feishu-policy',
          select() {
            return [
              {
                endpointRef: 'feishu:cli_appB:ou_12345678',
                address: {
                  providerId: 'feishu',
                  accountId: mode === 'valid' ? 'cli_appB:ou_12345678' : 'ou_12345678',
                },
              },
            ]
          },
        })
        try {
          const polValid = unwrapOk(
            await ownerMsg.command('send', {
              requestId: asRequestId('feishu-policy-valid'),
              to: 'p_feishu',
              scopeId: DEFAULT_PERSONAL_SCOPE_ID,
              kind: 'direct',
              content: [{ kind: 'text', text: 'policy valid' }],
              delivery: 'wake',
            }),
          )
          expect(await msgRuntime.worker.processOnce()).toMatchObject({ kind: 'delivered', deliveryId: polValid.deliveryId })
          expect(delivered.filter(d => d.deliveryId === polValid.deliveryId)).toEqual([
            { providerId: 'feishu', accountId: 'cli_appB:ou_12345678', deliveryId: polValid.deliveryId },
          ])

          // Bare openId without appId prefix is rejected by active-binding validation and defers without calling transport
          mode = 'bare-open-id'
          const polInvalid = unwrapOk(
            await ownerMsg.command('send', {
              requestId: asRequestId('feishu-policy-bare'),
              to: 'p_feishu',
              scopeId: DEFAULT_PERSONAL_SCOPE_ID,
              kind: 'direct',
              content: [{ kind: 'text', text: 'policy bare openId' }],
              delivery: 'wake',
            }),
          )
          expect(await msgRuntime.worker.processOnce()).toMatchObject({
            kind: 'deferred',
            deliveryId: polInvalid.deliveryId,
            reason: 'endpoint-provider-missing',
          })
          expect(delivered.filter(d => d.deliveryId === polInvalid.deliveryId)).toEqual([])
        } finally {
          dPolicy()
        }
      } finally {
        dFs()
        dW()
      }
    } finally {
      msgDb.close()
      orgDb.close()
    }
  })
})
