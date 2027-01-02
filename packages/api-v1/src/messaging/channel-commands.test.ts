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

  it('enforces per-endpoint reply correlation binding, canonical EndpointRef syntax, and server-side lookup-key re-resolution against forged scopeId/taskId', async () => {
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

    // Server-side lookup-key contract: forged scopeId/taskId on the ref MUST be overridden or rejected
    // by re-resolving the delivery/report through context.client.
    const storedByDeliveryId = new Map([
      [
        'del_1',
        {
          endpointRef: TG_EP,
          deliveryId: 'del_1',
          messageId: 'msg_real_1',
          scopeId: 'scope-authoritative',
          taskId: 'task-authoritative',
        },
      ],
    ])
    const observedDispatches: Array<{ scopeId: string; taskId?: string; replyTo: string }> = []
    const dispatcher: ChannelCommandDispatcherV1 = {
      async dispatch(context, command) {
        const validated = validateChannelCommandV1(command, { expectedEndpointRef: context.endpointRef })
        if (!validated.ok) return validated
        if (validated.value.kind !== 'reply' || validated.value.correlation.kind !== 'delivery') {
          return fail(conductableError('INVALID', 'expected delivery reply'))
        }
        const stored = storedByDeliveryId.get(validated.value.correlation.deliveryId)
        if (!stored || stored.endpointRef !== context.endpointRef) {
          return fail(conductableError('FORBIDDEN', 'Command not permitted or target unavailable.'))
        }
        const reqId = deriveChannelCommandRequestId(context.platform, context.endpointRef, context.eventId)
        if (!reqId.ok) return reqId
        // Authoritative scopeId, taskId, and messageId come strictly from `stored`, never from `command.correlation`.
        observedDispatches.push({
          scopeId: stored.scopeId,
          taskId: stored.taskId,
          replyTo: stored.messageId,
        })
        return ok({
          kind: 'executed',
          requestId: reqId.value,
          replayed: false,
          summary: 'Reply sent.',
          messageId: 'msg_reply_1',
          deliveryId: 'del_reply_1',
        })
      },
    }

    const ctx: ChannelCommandDispatchContextV1 = {
      client: {} as BoundClientV1,
      endpointRef: TG_EP,
      platform: 'telegram',
      eventId: 'upd_77',
      receivedAt: asIsoTimestamp('2027-01-02T12:00:00.000Z'),
    }
    const forgedRes = await dispatcher.dispatch(ctx, {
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
    expect(observedDispatches).toEqual([
      {
        scopeId: 'scope-authoritative',
        taskId: 'task-authoritative',
        replyTo: 'msg_real_1',
      },
    ])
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

  it('rejects non-JSON-canonicalizable content payloads (Date, BigInt, NaN, Infinity, cycles) and accepts valid nested JSON', () => {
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

    // Valid nested JSON positive control MUST pass and serialize cleanly with canonicalJson.
    const validRes = validateChannelCommandV1({
      kind: 'send',
      recipient: { kind: 'role', role: 'security-lead' },
      content: [
        {
          kind: 'json',
          value: { b: 2, a: [true, null, { nested: 'ok', count: 3 }] },
        },
      ],
    })
    expect(validRes.ok).toBe(true)
    if (validRes.ok) {
      expect(() => canonicalJson(validRes.value as unknown as JsonValue)).not.toThrow()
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
