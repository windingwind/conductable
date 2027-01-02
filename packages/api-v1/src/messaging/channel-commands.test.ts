import { describe, expect, it } from 'vitest'
import type { BoundClientV1 } from '../access/index.js'
import { asIsoTimestamp, canonicalJson, conductableError, fail, ok, type JsonValue } from '../common/index.js'
import { asReportId } from '../coordination/types.js'
import {
  deriveChannelCommandRequestId,
  validateChannelCommandV1,
  validateChannelReplyCorrelationRefV1,
  type ChannelCommandDispatchContextV1,
  type ChannelCommandDispatcherV1,
  type ChannelCommandV1,
  type ChannelReplyCorrelationRefV1,
  type DeliveryV1,
  type MessagingClientV1,
  type ReplyRequestV1,
} from './index.js'

const TG_EP = 'telegram:bot1:10001'
const OTHER_TG_EP = 'telegram:bot1:10002'
const FEISHU_EP = 'feishu:app1:ou_abcdef123456'

describe('@conductable/api-v1/messaging human channel command surface (ADR-0016)', () => {
  it('validates all 6 identity-free command variants and preserves exact selector, token, and payload snapshots', () => {
    const commands: readonly ChannelCommandV1[] = [
      {
        kind: 'send',
        recipient: { kind: 'role', role: 'security-lead' },
        scopeId: 'team-sec',
        content: [{ kind: 'text', text: 'Please inspect the alert.' }],
        delivery: 'wake',
        confirmationToken: 'cfm_send_1',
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
        confirmationToken: 'cfm_create_1',
      },
      {
        kind: 'assignTask',
        taskId: 'task_1',
        assignee: { kind: 'role', role: 'oncall' },
        grantExpiresAt: asIsoTimestamp('2027-01-03T00:00:00.000Z'),
        grantCapabilities: ['coordination.task.claim'],
        confirmationToken: 'cfm_assign_1',
      },
      {
        kind: 'grant',
        grantee: { kind: 'participant', participant: 'p_bob' },
        capability: 'coordination.decision.respond',
        scopeId: 'team-sec',
        effect: 'allow',
        expiresAt: asIsoTimestamp('2027-01-04T00:00:00.000Z'),
        confirmationToken: 'cfm_grant_1',
      },
      {
        kind: 'revoke',
        target: { kind: 'grant', grantId: 'grant_42' },
        confirmationToken: 'cfm_revoke_1',
      },
      {
        kind: 'revoke',
        target: { kind: 'binding', bindingId: 'bind_7' },
        confirmationToken: 'cfm_revoke_2',
      },
    ]

    for (const cmd of commands) {
      const res = validateChannelCommandV1(cmd)
      expect(res.ok, `expected valid command ${cmd.kind}`).toBe(true)
      if (res.ok) {
        expect(res.value).toEqual(cmd)
      }
    }
  })

  it('rejects malformed selectors (mixed participant/role, blank) and invalid confirmation tokens (blank, non-string, >256 chars)', () => {
    const badSelectors: unknown[] = [
      { kind: 'participant', participant: 'p_alice', role: 'ops' },
      { kind: 'role', role: 'ops', participant: 'p_alice' },
      { kind: 'participant', participant: '   ' },
      { kind: 'role', role: '' },
      { kind: 'group', role: 'ops' },
    ]
    for (const sel of badSelectors) {
      const res = validateChannelCommandV1({
        kind: 'send',
        recipient: sel,
        content: [{ kind: 'text', text: 'hi' }],
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }

    const badTokens: unknown[] = ['', '   ', 12345, 'a'.repeat(257)]
    const tokenBases: readonly Record<string, unknown>[] = [
      {
        kind: 'send',
        recipient: { kind: 'role', role: 'ops' },
        content: [{ kind: 'text', text: 'hi' }],
      },
      {
        kind: 'createTask',
        title: 't',
        goal: 'g',
      },
      {
        kind: 'assignTask',
        taskId: 'task_1',
        assignee: { kind: 'participant', participant: 'p_alice' },
      },
      {
        kind: 'grant',
        grantee: { kind: 'participant', participant: 'p_bob' },
        capability: 'coordination.decision.respond',
        scopeId: 'team-sec',
      },
      {
        kind: 'revoke',
        target: { kind: 'grant', grantId: 'grant_1' },
      },
    ]
    for (const base of tokenBases) {
      for (const token of badTokens) {
        const res = validateChannelCommandV1({ ...base, confirmationToken: token })
        expect(res.ok, `expected INVALID token for ${String(base['kind'])}`).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('INVALID')
      }
    }
  })

  it('rejects forbidden identity, container, and secret fields on every command variant (ADR-0007 §2)', () => {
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
    const baseCommands: readonly Record<string, unknown>[] = [
      {
        kind: 'send',
        recipient: { kind: 'participant', participant: 'p_alice' },
        content: [{ kind: 'text', text: 'hi' }],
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
        content: [{ kind: 'text', text: 'reply' }],
      },
      {
        kind: 'createTask',
        title: 't',
        goal: 'g',
      },
      {
        kind: 'assignTask',
        taskId: 'task_1',
        assignee: { kind: 'participant', participant: 'p_alice' },
      },
      {
        kind: 'grant',
        grantee: { kind: 'participant', participant: 'p_bob' },
        capability: 'coordination.decision.respond',
        scopeId: 'team-sec',
      },
      {
        kind: 'revoke',
        target: { kind: 'grant', grantId: 'grant_1' },
      },
    ]
    for (const base of baseCommands) {
      for (const field of forbiddenFields) {
        const res = validateChannelCommandV1({ ...base, [field]: 'spoofed' })
        expect(res.ok, `expected INVALID for ${String(base['kind'])}.${field}`).toBe(false)
        if (!res.ok) {
          expect(res.error.code).toBe('INVALID')
          expect(res.error.message).toContain(field)
        }
      }
    }
  })

  it('enforces per-endpoint reply correlation binding and illustrates server-side bound-client lookup-key contract example against forged hints, missing, and wrong-endpoint deliveries', async () => {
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

    // Contract example (real dispatcher implementation verified in W2.5):
    // typed BoundClientV1 messaging fixture recording every delivery lookup and outgoing reply call.
    const storedDeliveries = new Map<string, DeliveryV1>([
      [
        'del_1',
        {
          id: 'del_1',
          messageId: 'msg_real_1',
          recipientId: 'p_human_1',
          endpointRef: TG_EP,
          state: 'delivered',
          attempts: 1,
          createdAt: asIsoTimestamp('2027-01-02T11:59:00.000Z'),
          updatedAt: asIsoTimestamp('2027-01-02T11:59:01.000Z'),
        },
      ],
      [
        'del_other_ep',
        {
          id: 'del_other_ep',
          messageId: 'msg_other_1',
          recipientId: 'p_human_2',
          endpointRef: OTHER_TG_EP,
          state: 'delivered',
          attempts: 1,
          createdAt: asIsoTimestamp('2027-01-02T11:59:00.000Z'),
          updatedAt: asIsoTimestamp('2027-01-02T11:59:01.000Z'),
        },
      ],
    ])
    const queriedDeliveryIds: string[] = []
    const replyCalls: ReplyRequestV1[] = []
    const messagingFixture: MessagingClientV1 = {
      async query(name, input) {
        if (name === 'delivery') {
          const { deliveryId } = input as { deliveryId: string }
          queriedDeliveryIds.push(deliveryId)
          const found = storedDeliveries.get(deliveryId)
          if (!found) return fail(conductableError('NOT_FOUND', 'delivery not found')) as never
          return ok(found) as never
        }
        return fail(conductableError('UNAVAILABLE', 'unused query')) as never
      },
      async command(name, input) {
        if (name === 'reply') {
          const req = input as ReplyRequestV1
          replyCalls.push(req)
          return ok({
            requestId: req.requestId,
            messageId: 'msg_reply_1',
            deliveryId: 'del_reply_1',
            state: 'accepted',
            replayed: false,
          }) as never
        }
        return fail(conductableError('UNAVAILABLE', 'unused command')) as never
      },
      subscribe: () => () => undefined,
    }
    const boundClientFixture: BoundClientV1 = {
      messaging: messagingFixture,
      organization: {} as BoundClientV1['organization'],
      session: {} as BoundClientV1['session'],
      check: () => ok(undefined),
      onInvalidated: () => () => undefined,
    }

    const contractDispatcher: ChannelCommandDispatcherV1 = {
      async dispatch(context, command) {
        const validated = validateChannelCommandV1(command, { expectedEndpointRef: context.endpointRef })
        if (!validated.ok) return validated
        if (validated.value.kind !== 'reply' || validated.value.correlation.kind !== 'delivery') {
          return fail(conductableError('INVALID', 'expected delivery reply'))
        }
        const lookedUp = await context.client.messaging.query('delivery', {
          deliveryId: validated.value.correlation.deliveryId,
        })
        if (!lookedUp.ok || lookedUp.value.endpointRef !== context.endpointRef) {
          return fail(conductableError('FORBIDDEN', 'Command not permitted or target unavailable.'))
        }
        const reqId = deriveChannelCommandRequestId(context.platform, context.endpointRef, context.eventId)
        if (!reqId.ok) return reqId
        // Uses strictly the server-side stored `messageId`, never forged `scopeId`/`taskId`/`messageId` from the ref.
        const replied = await context.client.messaging.command('reply', {
          requestId: reqId.value,
          replyTo: lookedUp.value.messageId,
          content: validated.value.content,
          ...(validated.value.delivery !== undefined ? { delivery: validated.value.delivery } : {}),
        })
        if (!replied.ok) return replied
        return ok({
          kind: 'executed',
          requestId: replied.value.requestId,
          replayed: replied.value.replayed,
          summary: 'Reply sent.',
          messageId: replied.value.messageId,
          deliveryId: replied.value.deliveryId,
        })
      },
    }

    const ctx: ChannelCommandDispatchContextV1 = {
      client: boundClientFixture,
      endpointRef: TG_EP,
      platform: 'telegram',
      eventId: 'upd_77',
      receivedAt: asIsoTimestamp('2027-01-02T12:00:00.000Z'),
    }

    // 1. Forged scopeId/taskId/messageId/correlationId on the ref cannot redirect the lookup or outgoing reply.
    const forgedRes = await contractDispatcher.dispatch(ctx, {
      kind: 'reply',
      correlation: {
        kind: 'delivery',
        endpointRef: TG_EP,
        deliveryId: 'del_1',
        messageId: 'msg_forged',
        correlationId: 'corr_forged',
        scopeId: 'scope-FORGED-admin',
        taskId: 'task-FORGED',
      },
      content: [{ kind: 'text', text: 'Replying with forged hints' }],
    })
    expect(forgedRes.ok).toBe(true)
    expect(queriedDeliveryIds).toEqual(['del_1'])
    expect(replyCalls).toEqual([
      {
        requestId: 'chcmd_v1:telegram:bot1:10001:upd_77',
        replyTo: 'msg_real_1',
        content: [{ kind: 'text', text: 'Replying with forged hints' }],
      },
    ])

    // 2. Missing delivery and wrong-recipient/endpoint delivery both fail with the identical generic refusal and zero sends.
    const missingRes = await contractDispatcher.dispatch(ctx, {
      kind: 'reply',
      correlation: {
        kind: 'delivery',
        endpointRef: TG_EP,
        deliveryId: 'del_missing',
        messageId: 'msg_1',
        correlationId: 'corr_1',
        scopeId: 'team-sec',
      },
      content: [{ kind: 'text', text: 'Should not send' }],
    })
    const wrongRecipientRes = await contractDispatcher.dispatch(ctx, {
      kind: 'reply',
      correlation: {
        kind: 'delivery',
        endpointRef: TG_EP,
        deliveryId: 'del_other_ep',
        messageId: 'msg_other_1',
        correlationId: 'corr_1',
        scopeId: 'team-sec',
      },
      content: [{ kind: 'text', text: 'Should not send' }],
    })
    expect(missingRes.ok).toBe(false)
    expect(wrongRecipientRes.ok).toBe(false)
    if (!missingRes.ok && !wrongRecipientRes.ok) {
      expect(missingRes.error.code).toBe('FORBIDDEN')
      expect(wrongRecipientRes.error.code).toBe('FORBIDDEN')
      expect(missingRes.error.message).toBe(wrongRecipientRes.error.message)
    }
    expect(replyCalls.length).toBe(1)
  })

  it('returns an independent plain-data snapshot and rejects accessors/getters without invoking them', () => {
    const mutableCorr = {
      kind: 'delivery' as const,
      endpointRef: TG_EP,
      deliveryId: 'del_1',
      messageId: 'msg_1',
      correlationId: 'corr_1',
      scopeId: 'team-sec',
    }
    const mutablePayload = { nested: { flag: true }, list: [1, 'ok'] }
    const mutableCmd = {
      kind: 'reply' as const,
      correlation: mutableCorr,
      content: [
        { kind: 'text' as const, text: 'original' },
        { kind: 'json' as const, value: mutablePayload },
      ],
    }

    const corrRes = validateChannelReplyCorrelationRefV1(mutableCorr, TG_EP)
    expect(corrRes.ok).toBe(true)
    const cmdRes = validateChannelCommandV1(mutableCmd, { expectedEndpointRef: TG_EP })
    expect(cmdRes.ok).toBe(true)

    // Mutate caller's original objects after validation; validated snapshots MUST remain unchanged.
    mutableCorr.endpointRef = OTHER_TG_EP
    mutableCmd.content[0] = { kind: 'text', text: 'mutated' }
    mutablePayload.nested.flag = false
    mutablePayload.list.push('mutated')

    if (corrRes.ok) expect(corrRes.value.endpointRef).toBe(TG_EP)
    if (cmdRes.ok && cmdRes.value.kind === 'reply') {
      expect(cmdRes.value.correlation.endpointRef).toBe(TG_EP)
      expect(cmdRes.value.content[0]).toEqual({ kind: 'text', text: 'original' })
      expect(cmdRes.value.content[1]).toEqual({ kind: 'json', value: { nested: { flag: true }, list: [1, 'ok'] } })
    }

    // Throwing and flipping getters MUST return INVALID without ever being invoked.
    let kindGetterCalls = 0
    const throwingKind = {}
    Object.defineProperty(throwingKind, 'kind', {
      enumerable: true,
      get() {
        kindGetterCalls += 1
        throw new Error('getter boom')
      },
    })
    const throwingRes = validateChannelCommandV1(throwingKind)
    expect(throwingRes.ok).toBe(false)
    if (!throwingRes.ok) expect(throwingRes.error.code).toBe('INVALID')
    expect(kindGetterCalls).toBe(0)

    let flipCalls = 0
    const flippingCorr = {
      kind: 'delivery',
      deliveryId: 'del_1',
      messageId: 'msg_1',
      correlationId: 'corr_1',
      scopeId: 'team-sec',
    }
    Object.defineProperty(flippingCorr, 'endpointRef', {
      enumerable: true,
      get() {
        flipCalls += 1
        return flipCalls === 1 ? TG_EP : OTHER_TG_EP
      },
    })
    const flipRes = validateChannelReplyCorrelationRefV1(flippingCorr, TG_EP)
    expect(flipRes.ok).toBe(false)
    if (!flipRes.ok) expect(flipRes.error.code).toBe('INVALID')
    expect(flipCalls).toBe(0)
  })

  it('rejects non-JSON-canonicalizable content payloads and preserves exact canonicalJson including own __proto__ keys', () => {
    const cycle: Record<string, unknown> = { ok: true }
    cycle['self'] = cycle

    const badValues: unknown[] = [
      new Date('2027-01-02T00:00:00.000Z'),
      { a: 1n },
      { a: Number.NaN },
      { a: Number.POSITIVE_INFINITY },
      { a: undefined },
      cycle,
    ]
    for (const bad of badValues) {
      const res = validateChannelCommandV1({
        kind: 'send',
        recipient: { kind: 'role', role: 'x' },
        content: [{ kind: 'json', value: bad }],
      })
      expect(res.ok, `expected INVALID for non-canonical JSON payload`).toBe(false)
      if (!res.ok) expect(res.error.code).toBe('INVALID')
    }

    // Valid nested JSON + own __proto__ keys (top-level object value, top-level primitive value, and nested):
    // MUST remain plain objects with Object.prototype and preserve identical canonicalJson.
    const protoPayloads: unknown[] = [
      { b: 2, a: [true, null, { nested: 'ok', count: 3 }] },
      JSON.parse('{"__proto__":{"label":"A"},"count":1}'),
      JSON.parse('{"__proto__":1,"count":1}'),
      { outer: JSON.parse('{"__proto__":{"x":1},"k":2}') },
    ]
    for (const payload of protoPayloads) {
      const input = {
        kind: 'send' as const,
        recipient: { kind: 'participant' as const, participant: 'p_alice' },
        content: [{ kind: 'json' as const, value: payload as Readonly<Record<string, unknown>> }],
      }
      const res = validateChannelCommandV1(input)
      expect(res.ok).toBe(true)
      if (res.ok && res.value.kind === 'send') {
        const part = res.value.content[0]
        expect(part?.kind).toBe('json')
        if (part?.kind === 'json') {
          expect(Object.getPrototypeOf(part.value)).toBe(Object.prototype)
          expect(canonicalJson(part.value as unknown as JsonValue)).toBe(
            canonicalJson(payload as JsonValue),
          )
        }
        expect(canonicalJson(res.value as unknown as JsonValue)).toBe(
          canonicalJson(input as unknown as JsonValue),
        )
      }
    }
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

  it('derives collision-free RequestIds, rejects colon delimiters and non-string coercions', () => {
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

    // Collision regression: eventId='42:delegate' MUST be rejected so it can never collide with (eventId='42', suffix='delegate').
    const colonEvent = deriveChannelCommandRequestId('telegram', TG_EP, '42:delegate')
    expect(colonEvent.ok).toBe(false)
    if (!colonEvent.ok) expect(colonEvent.error.code).toBe('INVALID')

    // Non-string coercions from untyped JS callers MUST be rejected instead of coercing to 'undefined'/'123'.
    expect(deriveChannelCommandRequestId('telegram', TG_EP, undefined as unknown as string).ok).toBe(false)
    expect(deriveChannelCommandRequestId('telegram', TG_EP, 123 as unknown as string).ok).toBe(false)
    expect(deriveChannelCommandRequestId('telegram', TG_EP, 'upd_1', 456 as unknown as string).ok).toBe(false)
    expect(deriveChannelCommandRequestId('telegram', undefined as unknown as string, 'upd_1').ok).toBe(false)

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
