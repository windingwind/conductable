/**
 * Core runtime for `@conductable/channel-telegram` (ADR-0013).
 *
 * Wires `IngressVerifierV1` (single-use `channelIdentity` assertions), `EndpointTransportV1`
 * (per-member `MemberReceiptV1[]` settlement + SQLite-backed `reconcile`), inbound webhook/polling
 * verification, deduplication, untrusted text containment, and structured decision callbacks.
 */
import { timingSafeEqual } from 'node:crypto'
import type {
  AccessServiceV1,
  BoundClientV1,
  IngressId,
  IngressVerifierV1,
} from '@conductable/api-v1/access'
import {
  asRequestId,
  conductableError,
  type ConductableErrorCode,
  type ResultV1,
} from '@conductable/api-v1/common'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointTransportV1,
  MemberReceiptV1,
  MessageRecordV1,
  OutboundDeliveryV1,
} from '@conductable/api-v1/messaging'
import type { EndpointRef, OrganizationRegistryV1, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { TelegramAssertionStore } from './assertions.js'
import type { TelegramApiClient } from './client.js'
import { buildTelegramEndpointRef } from './endpoint-ref.js'
import {
  GENERIC_PAIRING_DM_ONLY_NOTICE,
  GENERIC_PAIRING_FAILURE_NOTICE,
  GENERIC_PAIRING_SUCCESS_NOTICE,
  PairingRateLimiter,
  parseTelegramPairingCommand,
  scrubTelegramPairingText,
  type PairingRateLimitOptions,
} from './pairing.js'
import { redactTelegramSecrets } from './redact.js'
import { TelegramChannelStore } from './store.js'

/** Minimal Telegram user shape needed for identity verification. */
export interface TelegramUser {
  readonly id: string | number
  readonly isBot?: boolean
}

/** Minimal Telegram chat shape (used only as conversation target, never as identity). */
export interface TelegramChat {
  readonly id: string | number
  readonly type: 'private' | 'group' | 'supergroup' | 'channel'
}

/** Inbound Telegram message payload. */
export interface TelegramInboundMessage {
  readonly messageId: string | number
  readonly from?: TelegramUser
  readonly chat: TelegramChat
  readonly text?: string
  readonly threadId?: string | number
}

/** Inbound Telegram interactive callback_query payload. */
export interface TelegramInboundCallbackQuery {
  readonly id: string
  readonly from?: TelegramUser
  readonly data?: string
}

/** Inbound Telegram update (either a message or an interactive callback_query). */
export interface TelegramInboundUpdate {
  readonly updateId: number
  readonly message?: TelegramInboundMessage
  readonly callbackQuery?: TelegramInboundCallbackQuery
}

/** Optional metadata passed alongside an inbound update (e.g. webhook secret-token header). */
export interface TelegramInboundMeta {
  readonly webhookSecretHeader?: string
}

/** Structured decision response extracted from a Telegram interactive callback (no caller field). */
export interface TelegramDecisionCallbackInput {
  readonly requestId: string
  readonly decisionId: string
  readonly revision: number
  readonly actionDigest: string
  readonly action: 'approve' | 'deny' | 'answer'
  readonly answer?: string
  readonly reason?: string
}

/** Result returned by `TelegramChannelRuntime.handleInboundUpdate`. */
export type TelegramInboundOutcome =
  | { readonly kind: 'dispatched'; readonly requestId: string }
  | { readonly kind: 'paired'; readonly requestId: string; readonly externalNotice: string }
  | { readonly kind: 'duplicate'; readonly eventId: string }
  | {
      readonly kind: 'rejected'
      readonly code: ConductableErrorCode
      readonly externalNotice: string
      readonly message: string
    }

/** Options for creating a `TelegramChannelRuntime`. */
export interface TelegramChannelRuntimeOptions {
  readonly botId: string
  readonly dbPath: string
  readonly apiClient: TelegramApiClient
  readonly access?: AccessServiceV1
  readonly organization?: OrganizationRegistryV1
  readonly pairingRateLimit?: PairingRateLimitOptions
  readonly ingressId?: IngressId
  readonly webhookSecret?: string
  /** Optional bot token value registered solely for redaction scrubbing in errors/receipts/SQLite. */
  readonly botTokenForRedaction?: string
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: TelegramDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
  readonly clock?: () => number
  readonly assertionTtlMs?: number
}

/** Running `@conductable/channel-telegram` runtime handle. */
export interface TelegramChannelRuntime {
  readonly ingressId: IngressId
  readonly ingressVerifier: IngressVerifierV1
  readonly transport: EndpointTransportV1
  setOrganization(organization: OrganizationRegistryV1 | undefined): void
  handleInboundUpdate(update: TelegramInboundUpdate, meta?: TelegramInboundMeta): Promise<TelegramInboundOutcome>
  getLastUpdateId(): number | undefined
  dispose(): void
}

const GENERIC_AUTH_REFUSAL = 'Access denied.'

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function renderMessageText(message: MessageRecordV1): string {
  const parts: string[] = []
  for (const part of message.content) {
    if (part.kind === 'text') parts.push(part.text)
    else parts.push(JSON.stringify(part.value))
  }
  return parts.join('\n')
}

function parseDecisionCallbackData(
  requestId: string,
  rawData: string,
): TelegramDecisionCallbackInput | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawData)
  } catch {
    // Fail closed on malformed JSON callback payload.
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  const decisionId = rec['decisionId']
  const revision = rec['revision']
  const actionDigest = rec['actionDigest']
  const action = rec['action']
  if (typeof decisionId !== 'string' || decisionId.length === 0) return undefined
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) return undefined
  if (typeof actionDigest !== 'string' || actionDigest.length === 0) return undefined
  if (action !== 'approve' && action !== 'deny' && action !== 'answer') return undefined
  const answer = rec['answer']
  const reason = rec['reason']
  if (answer !== undefined && typeof answer !== 'string') return undefined
  if (reason !== undefined && typeof reason !== 'string') return undefined
  return {
    requestId,
    decisionId,
    revision,
    actionDigest,
    action,
    ...(answer !== undefined ? { answer } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

/** Create the `@conductable/channel-telegram` runtime. */
export function createTelegramChannelRuntime(
  options: TelegramChannelRuntimeOptions,
): TelegramChannelRuntime {
  const ingressId = options.ingressId ?? ('channel-telegram' as IngressId)
  const clock = options.clock ?? (() => Date.now())
  const store = new TelegramChannelStore(options.dbPath)
  const assertions = new TelegramAssertionStore({
    botId: options.botId,
    clock,
    ...(options.assertionTtlMs !== undefined ? { ttlMs: options.assertionTtlMs } : {}),
  })
  const ingressVerifier = assertions.createVerifier(ingressId)
  const secretsToRedact = [
    ...(options.botTokenForRedaction ? [options.botTokenForRedaction] : []),
    ...(options.webhookSecret ? [options.webhookSecret] : []),
  ]
  const scrub = (text: string) => redactTelegramSecrets(text, secretsToRedact)
  const pairingLimiter = new PairingRateLimiter(clock, options.pairingRateLimit)
  let activeOrganization: OrganizationRegistryV1 | undefined = options.organization
  const inFlight = new Map<string, Promise<void>>()

  const transport: EndpointTransportV1 = {
    id: 'telegram',
    async deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]> {
      const chatId = address.conversationId ?? address.accountId
      const endpointRef = `telegram:${options.botId}:${address.accountId}`
      const receipts: MemberReceiptV1[] = []

      for (const member of outbound.members) {
        const existing = store.getCorrelation(member.deliveryId, endpointRef)
        if (existing?.status === 'delivered') {
          receipts.push({
            deliveryId: member.deliveryId,
            receipt: {
              kind: 'delivered',
              ...(existing.externalMessageId ? { externalReceiptId: existing.externalMessageId } : {}),
            },
          })
          continue
        }

        const sendRes = await options.apiClient.sendMessage({
          chatId,
          text: renderMessageText(member.message),
          ...(address.threadId !== undefined ? { threadId: address.threadId } : {}),
        })

        const now = clock()
        if (sendRes.kind === 'ok') {
          const validId =
            sendRes.messageId.length > 0 && scrub(sendRes.messageId) === sendRes.messageId
          if (!validId) {
            const safeReason = 'telegram sendMessage returned malformed or unsafe message id'
            store.recordCorrelation({
              deliveryId: member.deliveryId,
              endpointRef,
              externalMessageId: null,
              status: 'in_doubt',
              retryable: false,
              errorCode: null,
              reason: safeReason,
              updatedAt: now,
            })
            receipts.push({
              deliveryId: member.deliveryId,
              receipt: { kind: 'in_doubt', reason: safeReason },
            })
          } else {
            store.recordCorrelation({
              deliveryId: member.deliveryId,
              endpointRef,
              externalMessageId: sendRes.messageId,
              status: 'delivered',
              retryable: false,
              errorCode: null,
              reason: null,
              updatedAt: now,
            })
            receipts.push({
              deliveryId: member.deliveryId,
              receipt: { kind: 'delivered', externalReceiptId: sendRes.messageId },
            })
          }
        } else if (sendRes.kind === 'timeout' || sendRes.status >= 500) {
          const safeReason = scrub(sendRes.message)
          store.recordCorrelation({
            deliveryId: member.deliveryId,
            endpointRef,
            externalMessageId: null,
            status: 'in_doubt',
            retryable: false,
            errorCode: null,
            reason: safeReason,
            updatedAt: now,
          })
          receipts.push({
            deliveryId: member.deliveryId,
            receipt: { kind: 'in_doubt', reason: safeReason },
          })
        } else {
          const retryable = sendRes.status === 429
          const errorCode = `TG_HTTP_${sendRes.status}`
          const safeReason = scrub(sendRes.message)
          store.recordCorrelation({
            deliveryId: member.deliveryId,
            endpointRef,
            externalMessageId: null,
            status: 'failed',
            retryable,
            errorCode,
            reason: safeReason,
            updatedAt: now,
          })
          receipts.push({
            deliveryId: member.deliveryId,
            receipt: { kind: 'failed', retryable, errorCode },
          })
        }
      }

      return receipts
    },

    async reconcile(deliveryId: DeliveryId, address: EndpointAddressV1): Promise<DeliveryReceiptV1> {
      const endpointRef = `telegram:${options.botId}:${address.accountId}`
      const existing = store.getCorrelation(deliveryId, endpointRef)
      if (!existing) {
        return { kind: 'in_doubt', reason: 'no persisted telegram correlation for deliveryId and endpoint' }
      }
      if (existing.status === 'delivered') {
        return {
          kind: 'delivered',
          ...(existing.externalMessageId ? { externalReceiptId: existing.externalMessageId } : {}),
        }
      }
      if (existing.status === 'failed') {
        return {
          kind: 'failed',
          retryable: existing.retryable,
          errorCode: existing.errorCode ?? 'TG_FAILED',
        }
      }
      return {
        kind: 'in_doubt',
        reason: existing.reason ?? 'telegram delivery remains unconfirmed',
      }
    },
  }

  async function handleInboundUpdate(
    update: TelegramInboundUpdate,
    meta?: TelegramInboundMeta,
  ): Promise<TelegramInboundOutcome> {
    if (options.webhookSecret !== undefined) {
      const header = meta?.webhookSecretHeader
      if (typeof header !== 'string' || !constantTimeEquals(header, options.webhookSecret)) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'invalid or missing Telegram webhook secret token',
        }
      }
    }

    const isCallback = update.callbackQuery !== undefined
    const eventId = isCallback ? `cb:${update.callbackQuery!.id}` : `upd:${update.updateId}`
    const requestId = isCallback ? `ch:tg:cb:${update.callbackQuery!.id}` : `ch:tg:${update.updateId}`
    const cursor = { key: 'last_update_id', value: update.updateId }

    // Serialize concurrent calls for the same eventId so only one command can be emitted.
    while (inFlight.has(eventId)) {
      await inFlight.get(eventId)
    }
    if (store.hasInboundEvent(eventId)) {
      return { kind: 'duplicate', eventId }
    }

    let releaseInFlight!: () => void
    const flightPromise = new Promise<void>(resolve => {
      releaseInFlight = resolve
    })
    inFlight.set(eventId, flightPromise)

    try {
      const from = isCallback ? update.callbackQuery?.from : update.message?.from
      if (!from || from.isBot) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'missing or bot-authored Telegram sender rejected',
        }
      }

      let endpointRef: EndpointRef
      try {
        endpointRef = buildTelegramEndpointRef(options.botId, String(from.id))
      } catch (err) {
        return {
          kind: 'rejected',
          code: 'INVALID',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: scrub(err instanceof Error ? err.message : 'invalid Telegram user identity'),
        }
      }

      const now = clock()
      // Record pending cursor BEFORE any async auth/dispatch so concurrent later successes
      // or transient UNAVAILABLE auth failures never advance the resume cursor past this event.
      store.recordInboundPending(eventId, now, cursor)

      // Handle DM-only owner-issued `/pair <code>` before bound-participant authentication (D325).
      const pairCmd = !isCallback && typeof update.message?.text === 'string'
        ? parseTelegramPairingCommand(update.message.text)
        : undefined
      if (pairCmd) {
        if (update.message?.chat.type !== 'private') {
          store.clearInboundPending(now, cursor)
          return {
            kind: 'rejected',
            code: 'FORBIDDEN',
            externalNotice: GENERIC_PAIRING_DM_ONLY_NOTICE,
            message: 'pairing is only allowed in a direct message',
          }
        }
        if (!pairingLimiter.consume(endpointRef, eventId)) {
          store.clearInboundPending(now, cursor)
          return {
            kind: 'rejected',
            code: 'FORBIDDEN',
            externalNotice: GENERIC_PAIRING_FAILURE_NOTICE,
            message: 'pairing rate limit exceeded',
          }
        }
        if (pairCmd.code.length === 0 || /\s/.test(pairCmd.code)) {
          store.clearInboundPending(now, cursor)
          return {
            kind: 'rejected',
            code: 'INVALID',
            externalNotice: GENERIC_PAIRING_FAILURE_NOTICE,
            message: 'pairing failed',
          }
        }
        if (!activeOrganization?.redeemPairingCode) {
          return {
            kind: 'rejected',
            code: 'UNAVAILABLE',
            externalNotice: GENERIC_PAIRING_FAILURE_NOTICE,
            message: 'pairing service unavailable',
          }
        }
        const pairAssertion = assertions.mint(endpointRef)
        let redeemRes
        try {
          redeemRes = await activeOrganization.redeemPairingCode({
            code: pairCmd.code,
            credential: { kind: 'channelIdentity', ingressId, assertion: pairAssertion },
          })
        } catch {
          return {
            kind: 'rejected',
            code: 'UNAVAILABLE',
            externalNotice: GENERIC_PAIRING_FAILURE_NOTICE,
            message: 'pairing service temporarily unavailable',
          }
        }
        if (!redeemRes.ok) {
          if (redeemRes.error.code !== 'UNAVAILABLE' && redeemRes.error.code !== 'IN_DOUBT') {
            store.clearInboundPending(now, cursor)
          }
          return {
            kind: 'rejected',
            code: redeemRes.error.code,
            externalNotice: GENERIC_PAIRING_FAILURE_NOTICE,
            message: scrubTelegramPairingText(redeemRes.error.message, secretsToRedact, pairCmd.code),
          }
        }
        store.recordInboundSuccess(eventId, requestId, now, cursor)
        return { kind: 'paired', requestId, externalNotice: GENERIC_PAIRING_SUCCESS_NOTICE }
      }

      if (!options.access) {
        return {
          kind: 'rejected',
          code: 'UNAVAILABLE',
          externalNotice: 'Service temporarily unavailable.',
          message: 'AccessServiceV1 is not available',
        }
      }

      const assertion = assertions.mint(endpointRef)
      const authRes = await options.access.authenticate({
        kind: 'channelIdentity',
        ingressId,
        assertion,
      })
      if (!authRes.ok) {
        if (authRes.error.code !== 'UNAVAILABLE' && authRes.error.code !== 'IN_DOUBT') {
          store.clearInboundPending(now, cursor)
        }
        const externalNotice =
          authRes.error.code === 'NOT_FOUND' || authRes.error.code === 'FORBIDDEN'
            ? GENERIC_AUTH_REFUSAL
            : 'Service temporarily unavailable.'
        return {
          kind: 'rejected',
          code: authRes.error.code,
          externalNotice,
          message: scrub(authRes.error.message),
        }
      }

      const client = authRes.value

      if (isCallback) {
        const rawData = update.callbackQuery?.data ?? ''
        const parsed = parseDecisionCallbackData(requestId, rawData)
        if (!parsed) {
          store.clearInboundPending(now, cursor)
          return {
            kind: 'rejected',
            code: 'INVALID',
            externalNotice: 'Invalid action payload.',
            message: 'malformed Telegram callback_query payload',
          }
        }
        if (!options.onDecisionCallback) {
          return {
            kind: 'rejected',
            code: 'UNAVAILABLE',
            externalNotice: 'Decision service is currently unavailable.',
            message: 'coordination decision handler is not configured',
          }
        }
        if (
          scrub(parsed.decisionId) !== parsed.decisionId ||
          scrub(parsed.actionDigest) !== parsed.actionDigest
        ) {
          store.clearInboundPending(now, cursor)
          return {
            kind: 'rejected',
            code: 'INVALID',
            externalNotice: 'Invalid action payload.',
            message: 'callback identifier or digest contains a configured secret value',
          }
        }
        const safeCallback: TelegramDecisionCallbackInput = {
          ...parsed,
          ...(parsed.answer !== undefined ? { answer: scrub(parsed.answer) } : {}),
          ...(parsed.reason !== undefined ? { reason: scrub(parsed.reason) } : {}),
        }
        const cbRes = await options.onDecisionCallback(client, safeCallback)
        if (!cbRes.ok) {
          if (cbRes.error.code !== 'UNAVAILABLE' && cbRes.error.code !== 'IN_DOUBT') {
            store.clearInboundPending(now, cursor)
          }
          return {
            kind: 'rejected',
            code: cbRes.error.code,
            externalNotice: cbRes.error.code === 'FORBIDDEN' ? GENERIC_AUTH_REFUSAL : 'Action could not be completed.',
            message: scrub(cbRes.error.message),
          }
        }
        store.recordInboundSuccess(eventId, requestId, now, cursor)
        return { kind: 'dispatched', requestId }
      }

      const text = update.message?.text
      if (typeof text !== 'string' || text.length === 0) {
        store.clearInboundPending(now, cursor)
        return {
          kind: 'rejected',
          code: 'INVALID',
          externalNotice: 'Empty message ignored.',
          message: 'Telegram message has no text content',
        }
      }
      if (!options.defaultTargetParticipantId || !options.defaultScopeId) {
        return {
          kind: 'rejected',
          code: 'UNAVAILABLE',
          externalNotice: 'Channel target is not configured.',
          message: 'defaultTargetParticipantId and defaultScopeId are required to dispatch inbound messages',
        }
      }

      const sendRes = await client.messaging.command('send', {
        requestId: asRequestId(requestId),
        to: options.defaultTargetParticipantId,
        scopeId: options.defaultScopeId,
        kind: 'direct',
        content: [{ kind: 'text', text: scrub(text) }],
        delivery: 'wake',
      })
      if (!sendRes.ok) {
        if (sendRes.error.code !== 'UNAVAILABLE' && sendRes.error.code !== 'IN_DOUBT') {
          store.clearInboundPending(now, cursor)
        }
        return {
          kind: 'rejected',
          code: sendRes.error.code,
          externalNotice: sendRes.error.code === 'FORBIDDEN' ? GENERIC_AUTH_REFUSAL : 'Message could not be delivered.',
          message: scrub(sendRes.error.message),
        }
      }

      store.recordInboundSuccess(eventId, requestId, now, cursor)
      return { kind: 'dispatched', requestId }
    } finally {
      inFlight.delete(eventId)
      releaseInFlight()
    }
  }

  return {
    ingressId,
    ingressVerifier,
    transport,
    setOrganization(next: OrganizationRegistryV1 | undefined): void {
      activeOrganization = next
    },
    handleInboundUpdate,
    getLastUpdateId(): number | undefined {
      const val = store.getCursor('last_update_id')
      return val === undefined ? undefined : Number(val)
    },
    dispose(): void {
      pairingLimiter.clear()
      assertions.dispose()
      store.close()
    },
  }
}

export { conductableError }
