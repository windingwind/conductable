/**
 * Core runtime for `@conductable/channel-discord` (ADR-0013).
 *
 * Wires `IngressVerifierV1` (single-use `channelIdentity` assertions), `EndpointTransportV1`
 * (per-member `MemberReceiptV1[]` settlement + SQLite-backed `reconcile`), inbound gateway/webhook
 * verification (Ed25519), deduplication, untrusted text containment, and structured component
 * interaction callbacks.
 */
import type {
  AccessServiceV1,
  BoundClientV1,
  IngressId,
  IngressVerifierV1,
} from '@conductable/api-v1/access'
import {
  asRequestId,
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
import { DiscordAssertionStore } from './assertions.js'
import type { DiscordApiClient } from './client.js'
import { buildDiscordEndpointRef } from './endpoint-ref.js'
import {
  GENERIC_PAIRING_DM_ONLY_NOTICE,
  GENERIC_PAIRING_FAILURE_NOTICE,
  GENERIC_PAIRING_SUCCESS_NOTICE,
  PairingRateLimiter,
  parseDiscordPairingCommand,
  scrubDiscordPairingText,
  type PairingRateLimitOptions,
} from './pairing.js'
import { redactDiscordSecrets } from './redact.js'
import { verifyDiscordSignature } from './signature.js'
import { DiscordChannelStore } from './store.js'

/** Minimal Discord user shape needed for identity verification. */
export interface DiscordUser {
  readonly id: string
  readonly bot?: boolean
}

/** Inbound Discord event (either a gateway/DM message or a component interaction). */
export type DiscordInboundEvent =
  | {
      readonly kind: 'message'
      readonly sequence?: number
      readonly messageId: string
      readonly channelId: string
      readonly guildId?: string
      /** Positive DM evidence stamped by ingress (true ONLY for verified DM channel type === 1). */
      readonly isDm?: boolean
      readonly author?: DiscordUser
      readonly content: string
    }
  | {
      readonly kind: 'interaction'
      readonly sequence?: number
      readonly interactionId: string
      readonly channelId?: string
      readonly guildId?: string
      readonly user?: DiscordUser
      readonly customId: string
    }

/** Optional metadata passed alongside an inbound Discord event (e.g. webhook Ed25519 signature). */
export interface DiscordInboundMeta {
  readonly webhookSignature?: {
    readonly timestamp: string
    readonly rawBody: string
    readonly signatureHex: string
  }
}

/** Structured decision response extracted from a Discord component interaction (no caller field). */
export interface DiscordDecisionCallbackInput {
  readonly requestId: string
  readonly decisionId: string
  readonly revision: number
  readonly actionDigest: string
  readonly action: 'approve' | 'deny' | 'answer'
  readonly answer?: string
  readonly reason?: string
}

/** Result returned by `DiscordChannelRuntime.handleInboundEvent`. */
export type DiscordInboundOutcome =
  | { readonly kind: 'dispatched'; readonly requestId: string }
  | { readonly kind: 'paired'; readonly requestId: string; readonly externalNotice: string }
  | { readonly kind: 'duplicate'; readonly eventId: string }
  | {
      readonly kind: 'rejected'
      readonly code: ConductableErrorCode
      readonly externalNotice: string
      readonly message: string
    }

/** Options for creating a `DiscordChannelRuntime`. */
export interface DiscordChannelRuntimeOptions {
  readonly appId: string
  readonly dbPath: string
  readonly apiClient: DiscordApiClient
  readonly access?: AccessServiceV1
  readonly organization?: OrganizationRegistryV1
  readonly pairingRateLimit?: PairingRateLimitOptions
  readonly ingressId?: IngressId
  /** Hex-encoded 32-byte Discord Ed25519 public key for webhook interaction verification. */
  readonly publicKeyHex?: string
  /** Maximum allowed webhook signature timestamp skew in seconds (defaults to 300 = ±5 minutes). */
  readonly maxTimestampSkewSeconds?: number
  /** Optional bot token value registered solely for redaction scrubbing in errors/receipts/SQLite. */
  readonly botTokenForRedaction?: string
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: DiscordDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
  readonly clock?: () => number
  readonly assertionTtlMs?: number
}

/** Running `@conductable/channel-discord` runtime handle. */
export interface DiscordChannelRuntime {
  readonly ingressId: IngressId
  readonly ingressVerifier: IngressVerifierV1
  readonly transport: EndpointTransportV1
  setOrganization(organization: OrganizationRegistryV1 | undefined): void
  handleInboundEvent(event: DiscordInboundEvent, meta?: DiscordInboundMeta): Promise<DiscordInboundOutcome>
  getLastSequence(): number | undefined
  dispose(): void
}

const GENERIC_AUTH_REFUSAL = 'Access denied.'
const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300

interface VerifiedDiscordWebhookInteraction {
  readonly interactionId: string
  readonly user: DiscordUser
  readonly customId: string
  readonly channelId?: string
  readonly guildId?: string
}

function parseVerifiedWebhookInteraction(rawBody: string): VerifiedDiscordWebhookInteraction | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    // Fail closed on malformed JSON webhook body.
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  const interactionId = rec['id']
  if (typeof interactionId !== 'string' || interactionId.length === 0) return undefined

  const member = rec['member']
  const memberUser =
    member && typeof member === 'object' && !Array.isArray(member)
      ? (member as Record<string, unknown>)['user']
      : undefined
  const rawUser = memberUser ?? rec['user']
  if (!rawUser || typeof rawUser !== 'object' || Array.isArray(rawUser)) return undefined
  const userRec = rawUser as Record<string, unknown>
  if (typeof userRec['id'] !== 'string' || userRec['id'].length === 0) return undefined
  if (userRec['bot'] !== undefined && typeof userRec['bot'] !== 'boolean') return undefined

  const data = rec['data']
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined
  const customId = (data as Record<string, unknown>)['custom_id']
  if (typeof customId !== 'string' || customId.length === 0) return undefined

  const channelId = rec['channel_id']
  const guildId = rec['guild_id']
  if (channelId !== undefined && typeof channelId !== 'string') return undefined
  if (guildId !== undefined && typeof guildId !== 'string') return undefined

  return {
    interactionId,
    user: {
      id: userRec['id'],
      ...(userRec['bot'] !== undefined ? { bot: userRec['bot'] } : {}),
    },
    customId,
    ...(channelId !== undefined ? { channelId } : {}),
    ...(guildId !== undefined ? { guildId } : {}),
  }
}

function renderMessageText(message: MessageRecordV1): string {
  const parts: string[] = []
  for (const part of message.content) {
    if (part.kind === 'text') parts.push(part.text)
    else parts.push(JSON.stringify(part.value))
  }
  return parts.join('\n')
}

function parseDecisionCustomId(
  requestId: string,
  rawCustomId: string,
): DiscordDecisionCallbackInput | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawCustomId)
  } catch {
    // Fail closed on malformed JSON customId payload.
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

/** Create the `@conductable/channel-discord` runtime. */
export function createDiscordChannelRuntime(
  options: DiscordChannelRuntimeOptions,
): DiscordChannelRuntime {
  const ingressId = options.ingressId ?? ('channel-discord' as IngressId)
  const clock = options.clock ?? (() => Date.now())
  const store = new DiscordChannelStore(options.dbPath)
  const assertions = new DiscordAssertionStore({
    appId: options.appId,
    clock,
    ...(options.assertionTtlMs !== undefined ? { ttlMs: options.assertionTtlMs } : {}),
  })
  const maxSkewSeconds = options.maxTimestampSkewSeconds ?? DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS
  const ingressVerifier = assertions.createVerifier(ingressId)
  const secretsToRedact = options.botTokenForRedaction ? [options.botTokenForRedaction] : []
  const scrub = (text: string) => redactDiscordSecrets(text, secretsToRedact)
  const pairingLimiter = new PairingRateLimiter(clock, options.pairingRateLimit)
  let activeOrganization: OrganizationRegistryV1 | undefined = options.organization
  const inFlight = new Map<string, Promise<void>>()

  const transport: EndpointTransportV1 = {
    id: 'discord',
    async deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]> {
      const channelId = address.threadId ?? address.conversationId ?? address.accountId
      const endpointRef = `discord:${options.appId}:${address.accountId}`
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
          channelId,
          content: renderMessageText(member.message),
        })

        const now = clock()
        if (sendRes.kind === 'ok') {
          const validId =
            sendRes.messageId.length > 0 && scrub(sendRes.messageId) === sendRes.messageId
          if (!validId) {
            const safeReason = 'discord sendMessage returned malformed or unsafe message id'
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
          const errorCode = `DC_HTTP_${sendRes.status}`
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
      const endpointRef = `discord:${options.appId}:${address.accountId}`
      const existing = store.getCorrelation(deliveryId, endpointRef)
      if (!existing) {
        return { kind: 'in_doubt', reason: 'no persisted discord correlation for deliveryId and endpoint' }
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
          errorCode: existing.errorCode ?? 'DC_FAILED',
        }
      }
      return {
        kind: 'in_doubt',
        reason: existing.reason ?? 'discord delivery remains unconfirmed',
      }
    },
  }

  async function handleInboundEvent(
    event: DiscordInboundEvent,
    meta?: DiscordInboundMeta,
  ): Promise<DiscordInboundOutcome> {
    let effectiveInteractionId = event.kind === 'interaction' ? event.interactionId : undefined
    let effectiveSender = event.kind === 'interaction' ? event.user : event.author
    let effectiveCustomId = event.kind === 'interaction' ? event.customId : undefined

    if (event.kind === 'interaction' && options.publicKeyHex !== undefined) {
      const sig = meta?.webhookSignature
      if (!sig) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'missing Discord Ed25519 interaction signature',
        }
      }
      const tsSec = Number(sig.timestamp)
      const nowSec = Math.floor(clock() / 1000)
      if (!Number.isInteger(tsSec) || Math.abs(nowSec - tsSec) > maxSkewSeconds) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'Discord interaction signature timestamp outside freshness window',
        }
      }
      if (
        !verifyDiscordSignature({
          publicKeyHex: options.publicKeyHex,
          timestamp: sig.timestamp,
          rawBody: sig.rawBody,
          signatureHex: sig.signatureHex,
        })
      ) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'invalid Discord Ed25519 interaction signature',
        }
      }
      const verified = parseVerifiedWebhookInteraction(sig.rawBody)
      if (!verified) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'signed Discord interaction rawBody is missing required identity or custom_id fields',
        }
      }
      const callerBot = Boolean(event.user?.bot)
      const verifiedBot = Boolean(verified.user.bot)
      if (
        event.interactionId !== verified.interactionId ||
        event.user?.id !== verified.user.id ||
        callerBot !== verifiedBot ||
        event.customId !== verified.customId ||
        (event.channelId !== undefined && event.channelId !== verified.channelId) ||
        (event.guildId !== undefined && event.guildId !== verified.guildId)
      ) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'caller-supplied Discord interaction fields do not match signed rawBody',
        }
      }
      effectiveInteractionId = verified.interactionId
      effectiveSender = verified.user
      effectiveCustomId = verified.customId
    }

    const eventId =
      event.kind === 'interaction' ? `int:${effectiveInteractionId!}` : `msg:${event.messageId}`
    const requestId =
      event.kind === 'interaction'
        ? `ch:dc:int:${effectiveInteractionId!}`
        : `ch:dc:${event.messageId}`
    // Webhook interactions never advance the gateway sequence cursor; only gateway messages do.
    const cursor =
      event.kind === 'message' && event.sequence !== undefined
        ? { key: 'last_sequence', value: event.sequence }
        : undefined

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
      if (!effectiveSender || effectiveSender.bot) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'missing or bot-authored Discord sender rejected',
        }
      }

      let endpointRef: EndpointRef
      try {
        endpointRef = buildDiscordEndpointRef(options.appId, effectiveSender.id)
      } catch (err) {
        return {
          kind: 'rejected',
          code: 'INVALID',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: scrub(err instanceof Error ? err.message : 'invalid Discord user identity'),
        }
      }

      const now = clock()
      // Record pending cursor BEFORE any async auth/dispatch so concurrent later successes
      // or transient UNAVAILABLE auth failures never advance the resume cursor past this event.
      store.recordInboundPending(eventId, now, cursor)

      // Handle DM-only owner-issued `/pair <code>` before bound-participant authentication (D325).
      // Require POSITIVE DM evidence (`isDm === true && guildId === undefined`) so REST-polled
      // guild messages lacking `guild_id` fail closed and never redeem a pairing code.
      const pairCmd = event.kind === 'message' ? parseDiscordPairingCommand(event.content) : undefined
      if (pairCmd && event.kind === 'message') {
        if (event.isDm !== true || event.guildId !== undefined) {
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
            message: scrubDiscordPairingText(redeemRes.error.message, secretsToRedact, pairCmd.code),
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

      if (event.kind === 'interaction') {
        const parsed = parseDecisionCustomId(requestId, effectiveCustomId!)
        if (!parsed) {
          return {
            kind: 'rejected',
            code: 'INVALID',
            externalNotice: 'Invalid action payload.',
            message: 'malformed Discord component interaction payload',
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
          return {
            kind: 'rejected',
            code: 'INVALID',
            externalNotice: 'Invalid action payload.',
            message: 'callback identifier or digest contains a configured secret value',
          }
        }
        const safeCallback: DiscordDecisionCallbackInput = {
          ...parsed,
          ...(parsed.answer !== undefined ? { answer: scrub(parsed.answer) } : {}),
          ...(parsed.reason !== undefined ? { reason: scrub(parsed.reason) } : {}),
        }
        const cbRes = await options.onDecisionCallback(client, safeCallback)
        if (!cbRes.ok) {
          return {
            kind: 'rejected',
            code: cbRes.error.code,
            externalNotice: cbRes.error.code === 'FORBIDDEN' ? GENERIC_AUTH_REFUSAL : 'Action could not be completed.',
            message: scrub(cbRes.error.message),
          }
        }
        store.recordInboundSuccess(eventId, requestId, now)
        return { kind: 'dispatched', requestId }
      }

      if (event.content.length === 0) {
        store.clearInboundPending(now, cursor)
        return {
          kind: 'rejected',
          code: 'INVALID',
          externalNotice: 'Empty message ignored.',
          message: 'Discord message has no text content',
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
        content: [{ kind: 'text', text: scrub(event.content) }],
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
    handleInboundEvent,
    getLastSequence(): number | undefined {
      const val = store.getCursor('last_sequence')
      return val === undefined ? undefined : Number(val)
    },
    dispose(): void {
      pairingLimiter.clear()
      assertions.dispose()
      store.close()
    },
  }
}
