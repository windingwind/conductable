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
import type { EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { DiscordAssertionStore } from './assertions.js'
import type { DiscordApiClient } from './client.js'
import { buildDiscordEndpointRef } from './endpoint-ref.js'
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
  readonly ingressId?: IngressId
  /** Hex-encoded 32-byte Discord Ed25519 public key for webhook interaction verification. */
  readonly publicKeyHex?: string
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
  handleInboundEvent(event: DiscordInboundEvent, meta?: DiscordInboundMeta): Promise<DiscordInboundOutcome>
  getLastSequence(): number | undefined
  /** Mint a single-use assertion directly (for contract/e2e testing of assertion lifecycle). */
  mintAssertionForTest(endpointRef: EndpointRef): string
  dispose(): void
}

const GENERIC_AUTH_REFUSAL = 'Access denied.'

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
    clock,
    ...(options.assertionTtlMs !== undefined ? { ttlMs: options.assertionTtlMs } : {}),
  })
  const ingressVerifier = assertions.createVerifier(ingressId)
  const secretsToRedact = options.botTokenForRedaction ? [options.botTokenForRedaction] : []
  const scrub = (text: string) => redactDiscordSecrets(text, secretsToRedact)

  const transport: EndpointTransportV1 = {
    id: 'discord',
    async deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]> {
      const channelId = address.threadId ?? address.conversationId ?? address.accountId
      const endpointRef = `discord:${options.appId}:${address.accountId}`
      const receipts: MemberReceiptV1[] = []

      for (const member of outbound.members) {
        const existing = store.getCorrelation(member.deliveryId)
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

    async reconcile(deliveryId: DeliveryId, _address: EndpointAddressV1): Promise<DeliveryReceiptV1> {
      const existing = store.getCorrelation(deliveryId)
      if (!existing) {
        return { kind: 'in_doubt', reason: 'no persisted discord correlation for deliveryId' }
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
    if (event.kind === 'interaction' && options.publicKeyHex !== undefined) {
      const sig = meta?.webhookSignature
      if (
        !sig ||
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
          message: 'invalid or missing Discord Ed25519 interaction signature',
        }
      }
    }

    const eventId = event.kind === 'interaction' ? `int:${event.interactionId}` : `msg:${event.messageId}`
    const requestId =
      event.kind === 'interaction' ? `ch:dc:int:${event.interactionId}` : `ch:dc:${event.messageId}`

    if (store.hasInboundEvent(eventId)) {
      return { kind: 'duplicate', eventId }
    }

    const sender = event.kind === 'interaction' ? event.user : event.author
    if (!sender || sender.bot) {
      return {
        kind: 'rejected',
        code: 'FORBIDDEN',
        externalNotice: GENERIC_AUTH_REFUSAL,
        message: 'missing or bot-authored Discord sender rejected',
      }
    }

    let endpointRef: EndpointRef
    try {
      endpointRef = buildDiscordEndpointRef(options.appId, sender.id)
    } catch (err) {
      return {
        kind: 'rejected',
        code: 'INVALID',
        externalNotice: GENERIC_AUTH_REFUSAL,
        message: scrub(err instanceof Error ? err.message : 'invalid Discord user identity'),
      }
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
    const now = clock()
    if (event.sequence !== undefined) {
      const prevSeq = Number(store.getCursor('last_sequence') ?? '-1')
      if (event.sequence > prevSeq) {
        store.setCursor('last_sequence', String(event.sequence), now)
      }
    }

    if (event.kind === 'interaction') {
      const parsed = parseDecisionCustomId(requestId, event.customId)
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
      const cbRes = await options.onDecisionCallback(client, parsed)
      if (!cbRes.ok) {
        return {
          kind: 'rejected',
          code: cbRes.error.code,
          externalNotice: cbRes.error.code === 'FORBIDDEN' ? GENERIC_AUTH_REFUSAL : 'Action could not be completed.',
          message: scrub(cbRes.error.message),
        }
      }
      store.recordInboundEvent(eventId, requestId, now)
      return { kind: 'dispatched', requestId }
    }

    if (event.content.length === 0) {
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
      content: [{ kind: 'text', text: event.content }],
      delivery: 'wake',
    })
    if (!sendRes.ok) {
      return {
        kind: 'rejected',
        code: sendRes.error.code,
        externalNotice: sendRes.error.code === 'FORBIDDEN' ? GENERIC_AUTH_REFUSAL : 'Message could not be delivered.',
        message: scrub(sendRes.error.message),
      }
    }

    store.recordInboundEvent(eventId, requestId, now)
    return { kind: 'dispatched', requestId }
  }

  return {
    ingressId,
    ingressVerifier,
    transport,
    handleInboundEvent,
    getLastSequence(): number | undefined {
      const val = store.getCursor('last_sequence')
      return val === undefined ? undefined : Number(val)
    },
    mintAssertionForTest(endpointRef: EndpointRef): string {
      return assertions.mint(endpointRef)
    },
    dispose(): void {
      assertions.dispose()
      store.close()
    },
  }
}
