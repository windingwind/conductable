import { describe, expect, it } from 'vitest'
import { asIsoTimestamp } from '../common/index.js'
import { asReportId } from '../coordination/types.js'
import {
  deriveChannelCommandRequestId,
  validateChannelCommandV1,
  validateChannelReplyCorrelationRefV1,
  type ChannelCommandV1,
  type ChannelReplyCorrelationRefV1,
} from './index.js'

const TG_EP = 'telegram:bot1:10001'
const OTHER_TG_EP = 'telegram:bot1:10002'
const FEISHU_EP = 'feishu:app1:ou_abcdef123456'

describe('@conductable/api-v1/messaging human channel command surface (ADR-0016)', () => {
  it('validates all 6 identity-free command variants (send, reply, createTask, assignTask, grant, revoke)', () => {
    const commands: readonly ChannelCommandV1[] = [
      {
        kind: 'send',
        recipient: { kind: 'role', role: 'security-lead' },
        scopeId: 'team-sec',
        content: [{ kind: 'text', text: 'Please inspect the alert.' }],
        delivery: 'wake',
      },
      {
        kind: 'reply',
        correlation: {
          kind: 'delivery',
          endpointRef: TG_EP,
          deliveryId: 'del_1',
          messageId: 'msg_1',
          correlationId: 'corr_1',
          scopeId: 'team-sec',
        },
        content: [{ kind: 'text', text: 'Acknowledged, investigating.' }],
      },
      {
        kind: 'reply',
        correlation: {
          kind: 'report',
          endpointRef: FEISHU_EP,
          reportId: asReportId('rep_1'),
          taskId: 'task_1',
          scopeId: 'team-sec',
        },
        content: [{ kind: 'text', text: 'Thanks for the report.' }],
      },
      {
        kind: 'createTask',
        scopeId: 'team-sec',
        title: 'Rotate webhook secret',
        goal: 'Rotate and verify staging webhook secret',
        mode: 'exclusive',
        assignee: { kind: 'participant', participant: 'p_alice' },
      },
      {
        kind: 'assignTask',
        taskId: 'task_1',
        assignee: { kind: 'role', role: 'oncall' },
        grantExpiresAt: asIsoTimestamp('2027-01-03T00:00:00.000Z'),
        grantCapabilities: ['coordination.task.claim'],
      },
      {
        kind: 'grant',
        grantee: { kind: 'participant', participant: 'p_bob' },
        capability: 'coordination.decision.respond',
        scopeId: 'team-sec',
        effect: 'allow',
        expiresAt: asIsoTimestamp('2027-01-04T00:00:00.000Z'),
        confirmationToken: 'cfm_1',
      },
      {
        kind: 'revoke',
        target: { kind: 'grant', grantId: 'grant_42' },
        confirmationToken: 'cfm_2',
      },
      {
        kind: 'revoke',
        target: { kind: 'binding', bindingId: 'bind_7' },
        confirmationToken: 'cfm_3',
      },
    ]

    for (const cmd of commands) {
      const res = validateChannelCommandV1(cmd)
      expect(res.ok, `expected valid command ${cmd.kind}`).toBe(true)
    }
  })

  it('rejects forbidden identity, container, and secret fields on every command DTO (ADR-0007 §2)', () => {
    const forbiddenFields = [
      'caller',
      'sender',
      'from',
      'actor',
      'owner',
      'chatId',
      'groupId',
      'channelId',
      'guildId',
      'token',
      'secret',
      'principal',
    ]
    for (const field of forbiddenFields) {
      const res = validateChannelCommandV1({
        kind: 'send',
        recipient: { kind: 'participant', participant: 'p_alice' },
        content: [{ kind: 'text', text: 'hi' }],
        [field]: 'spoofed',
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.code).toBe('INVALID')
        expect(res.error.message).toContain(field)
      }
    }
  })

  it('enforces per-endpoint reply correlation binding and canonical channel EndpointRef syntax', () => {
    const deliveryCorr: ChannelReplyCorrelationRefV1 = {
      kind: 'delivery',
      endpointRef: TG_EP,
      deliveryId: 'del_1',
      messageId: 'msg_1',
      correlationId: 'corr_1',
      scopeId: 'team-sec',
    }
    expect(validateChannelReplyCorrelationRefV1(deliveryCorr, TG_EP).ok).toBe(true)

    // Cross-endpoint correlation hijacking MUST fail closed with FORBIDDEN.
    const crossEndpoint = validateChannelReplyCorrelationRefV1(deliveryCorr, OTHER_TG_EP)
    expect(crossEndpoint.ok).toBe(false)
    if (!crossEndpoint.ok) expect(crossEndpoint.error.code).toBe('FORBIDDEN')

    const crossReply = validateChannelCommandV1(
      {
        kind: 'reply',
        correlation: deliveryCorr,
        content: [{ kind: 'text', text: 'hijack' }],
      },
      { expectedEndpointRef: OTHER_TG_EP },
    )
    expect(crossReply.ok).toBe(false)
    if (!crossReply.ok) expect(crossReply.error.code).toBe('FORBIDDEN')

    // Group/chat IDs as endpointRef MUST be rejected with INVALID.
    const groupCorr = validateChannelReplyCorrelationRefV1({
      ...deliveryCorr,
      endpointRef: 'telegram:group:-100123456',
    })
    expect(groupCorr.ok).toBe(false)
    if (!groupCorr.ok) expect(groupCorr.error.code).toBe('INVALID')
  })

  it('requires explicit scopeId on grant and rejects invalid timestamps or empty content', () => {
    const missingScope = validateChannelCommandV1({
      kind: 'grant',
      grantee: { kind: 'participant', participant: 'p_bob' },
      capability: 'organization.commit',
    })
    expect(missingScope.ok).toBe(false)
    if (!missingScope.ok) expect(missingScope.error.code).toBe('INVALID')

    const badExpiry = validateChannelCommandV1({
      kind: 'grant',
      grantee: { kind: 'participant', participant: 'p_bob' },
      capability: 'coordination.decision.respond',
      scopeId: 'team-sec',
      expiresAt: 'not-a-timestamp',
    })
    expect(badExpiry.ok).toBe(false)
    if (!badExpiry.ok) expect(badExpiry.error.code).toBe('INVALID')

    const emptyContent = validateChannelCommandV1({
      kind: 'send',
      recipient: { kind: 'role', role: 'ops' },
      content: [],
    })
    expect(emptyContent.ok).toBe(false)
    if (!emptyContent.ok) expect(emptyContent.error.code).toBe('INVALID')
  })

  it('derives deterministic RequestIds from (platform, endpointRef, eventId) and rejects platform/endpoint mismatches', () => {
    const r1 = deriveChannelCommandRequestId('telegram', TG_EP, 'upd_991')
    const r2 = deriveChannelCommandRequestId('telegram', TG_EP, 'upd_991')
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    if (r1.ok && r2.ok) {
      expect(r1.value).toBe(r2.value)
      expect(r1.value).toBe('chcmd_v1:telegram:bot1:10001:upd_991')
    }

    const withSuffix = deriveChannelCommandRequestId('feishu', FEISHU_EP, 'ev_42', 'delegate')
    expect(withSuffix.ok).toBe(true)
    if (withSuffix.ok) {
      expect(withSuffix.value).toBe('chcmd_v1:feishu:app1:ou_abcdef123456:ev_42:delegate')
    }

    // Platform mismatch rejected.
    const mismatch = deriveChannelCommandRequestId('discord', TG_EP, 'inter_1')
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error.code).toBe('INVALID')

    // Whitespace/control chars in eventId rejected.
    const badEvent = deriveChannelCommandRequestId('telegram', TG_EP, 'upd 1\n')
    expect(badEvent.ok).toBe(false)
    if (!badEvent.ok) expect(badEvent.error.code).toBe('INVALID')
  })
})
