/**
 * Outbound `EndpointTransportV1` (`id: 'feishu'`) for `@conductable/channel-feishu` (ADR-0013 §A.5).
 *
 * Enforces:
 * - App-qualified `EndpointAddressV1.accountId` (`<appId>:<openId>`) verified before I/O and reconcile
 * - Idempotent reuse of persisted `delivered` rows
 * - No blind resend of persisted `in_doubt` rows (returns persisted `in_doubt` until resolved)
 * - `Retry-After` backoff enforcement on `FS_RATE_LIMIT` (persisted `nextRetryAt` checked before resend)
 * - Strict `om_*` message_id validation and 4-secret scrubbing on all persisted reasons
 */
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointTransportV1,
  MemberReceiptV1,
  MessageRecordV1,
  OutboundDeliveryV1,
} from '@conductable/api-v1/messaging'
import type { EndpointRef } from '@conductable/api-v1/organization'
import type { FeishuApiClient, FeishuSendMessageRequest } from './client.js'
import {
  FEISHU_CHAT_ID_RE,
  FEISHU_MESSAGE_ID_RE,
  buildFeishuEndpointRef,
  parseFeishuAccountId,
} from './endpoint-ref.js'
import { containsFeishuSecret } from './redact.js'
import type { FeishuChannelStore } from './store.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function renderMessageText(message: MessageRecordV1): string {
  const parts: string[] = []
  for (const part of message.content) {
    if (part.kind === 'text') parts.push(part.text)
    else if (part.kind === 'json') parts.push(JSON.stringify(part.value))
  }
  return parts.join('\n')
}

function formatOutboundMessage(
  message: MessageRecordV1,
): { readonly msgType: 'text' | 'post' | 'interactive'; readonly content: string } {
  for (const part of message.content) {
    if (part.kind === 'json' && isRecord(part.value)) {
      const requestedType = part.value['feishuMsgType']
      if (requestedType === 'interactive' && isRecord(part.value['card'])) {
        return { msgType: 'interactive', content: JSON.stringify(part.value['card']) }
      }
      if (requestedType === 'post') {
        const title = typeof part.value['title'] === 'string' ? part.value['title'] : ''
        const text = typeof part.value['text'] === 'string' ? part.value['text'] : renderMessageText(message)
        return {
          msgType: 'post',
          content: JSON.stringify({ zh_cn: { title, content: [[{ tag: 'text', text }]] } }),
        }
      }
    }
  }
  return { msgType: 'text', content: JSON.stringify({ text: renderMessageText(message) }) }
}

/** Dependencies for `createFeishuTransport`. */
export interface FeishuTransportDependencies {
  readonly appId: string
  readonly apiClient: FeishuApiClient
  readonly store: FeishuChannelStore
  readonly clock: () => number
  readonly activeSecrets: () => readonly string[]
  readonly scrub: (text: string) => string
}

/** Create the `EndpointTransportV1` (`id: 'feishu'`) implementation. */
export function createFeishuTransport(deps: FeishuTransportDependencies): EndpointTransportV1 {
  return {
    id: 'feishu',

    async deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]> {
      const parsed = parseFeishuAccountId(address.accountId)
      if (!parsed || parsed.appId !== deps.appId) {
        return outbound.members.map((member) => ({
          deliveryId: member.deliveryId,
          receipt: { kind: 'failed', retryable: false, errorCode: 'FS_APP_MISMATCH' },
        }))
      }

      const endpointRef: EndpointRef = buildFeishuEndpointRef(parsed.appId, parsed.openId)
      const useChat =
        typeof address.conversationId === 'string' && FEISHU_CHAT_ID_RE.test(address.conversationId)
      const receiveIdType: 'chat_id' | 'open_id' = useChat ? 'chat_id' : 'open_id'
      const receiveId = useChat ? (address.conversationId as string) : parsed.openId
      const results: MemberReceiptV1[] = []

      for (const member of outbound.members) {
        const existing = deps.store.getCorrelation(member.deliveryId, endpointRef)
        const now = deps.clock()

        if (existing?.status === 'delivered') {
          results.push({
            deliveryId: member.deliveryId,
            receipt: {
              kind: 'delivered',
              ...(existing.externalMessageId ? { externalReceiptId: existing.externalMessageId } : {}),
            },
          })
          continue
        }

        // Never blindly resend an uncertain (`in_doubt`) delivery (ADR-0013 §A.5).
        if (existing?.status === 'in_doubt') {
          results.push({
            deliveryId: member.deliveryId,
            receipt: {
              kind: 'in_doubt',
              reason: existing.reason ?? 'previous delivery outcome in doubt',
            },
          })
          continue
        }

        // Honor persisted Retry-After backoff deadline for rate-limited deliveries (ADR-0013 §A.5).
        if (
          existing?.status === 'failed' &&
          existing.retryable &&
          existing.errorCode === 'FS_RATE_LIMIT' &&
          existing.nextRetryAt !== null &&
          now < existing.nextRetryAt
        ) {
          results.push({
            deliveryId: member.deliveryId,
            receipt: { kind: 'failed', retryable: true, errorCode: 'FS_RATE_LIMIT' },
          })
          continue
        }

        const formatted = formatOutboundMessage(member.message)
        const req: FeishuSendMessageRequest = {
          receiveIdType,
          receiveId,
          msgType: formatted.msgType,
          content: formatted.content,
          uuid: String(member.deliveryId).slice(0, 50),
        }

        let receipt: DeliveryReceiptV1
        try {
          const res = await deps.apiClient.sendMessage(req)
          const settledAt = deps.clock()
          if (res.kind === 'ok') {
            if (!FEISHU_MESSAGE_ID_RE.test(res.messageId) || containsFeishuSecret(res.messageId, deps.activeSecrets())) {
              const safeReason = 'Feishu API returned invalid or unsafe message_id'
              deps.store.recordCorrelation({
                deliveryId: member.deliveryId,
                endpointRef,
                externalMessageId: null,
                status: 'in_doubt',
                retryable: false,
                errorCode: null,
                reason: safeReason,
                nextRetryAt: null,
                updatedAt: settledAt,
              })
              receipt = { kind: 'in_doubt', reason: safeReason }
            } else {
              deps.store.recordCorrelation({
                deliveryId: member.deliveryId,
                endpointRef,
                externalMessageId: res.messageId,
                status: 'delivered',
                retryable: false,
                errorCode: null,
                reason: null,
                nextRetryAt: null,
                updatedAt: settledAt,
              })
              receipt = { kind: 'delivered', externalReceiptId: res.messageId }
            }
          } else if (res.kind === 'rate_limited') {
            const safeReason = deps.scrub(res.message)
            const nextRetryAt =
              res.retryAfterMs !== undefined && res.retryAfterMs > 0 ? settledAt + res.retryAfterMs : null
            deps.store.recordCorrelation({
              deliveryId: member.deliveryId,
              endpointRef,
              externalMessageId: null,
              status: 'failed',
              retryable: true,
              errorCode: 'FS_RATE_LIMIT',
              reason: safeReason,
              nextRetryAt,
              updatedAt: settledAt,
            })
            receipt = { kind: 'failed', retryable: true, errorCode: 'FS_RATE_LIMIT' }
          } else if (res.kind === 'timeout' || res.kind === 'server_error') {
            const safeReason = deps.scrub(res.message)
            deps.store.recordCorrelation({
              deliveryId: member.deliveryId,
              endpointRef,
              externalMessageId: null,
              status: 'in_doubt',
              retryable: false,
              errorCode: null,
              reason: safeReason,
              nextRetryAt: null,
              updatedAt: settledAt,
            })
            receipt = { kind: 'in_doubt', reason: safeReason }
          } else {
            const errorCode =
              res.feishuCode !== undefined ? `FS_${res.feishuCode}` : `FS_HTTP_${res.status}`
            const safeReason = deps.scrub(res.message)
            deps.store.recordCorrelation({
              deliveryId: member.deliveryId,
              endpointRef,
              externalMessageId: null,
              status: 'failed',
              retryable: false,
              errorCode,
              reason: safeReason,
              nextRetryAt: null,
              updatedAt: settledAt,
            })
            receipt = { kind: 'failed', retryable: false, errorCode }
          }
        } catch (err) {
          const settledAt = deps.clock()
          const msg = err instanceof Error ? err.message : String(err)
          const safeReason = deps.scrub(msg)
          deps.store.recordCorrelation({
            deliveryId: member.deliveryId,
            endpointRef,
            externalMessageId: null,
            status: 'in_doubt',
            retryable: false,
            errorCode: null,
            reason: safeReason,
            nextRetryAt: null,
            updatedAt: settledAt,
          })
          receipt = { kind: 'in_doubt', reason: safeReason }
        }

        results.push({ deliveryId: member.deliveryId, receipt })
      }

      return results
    },

    async reconcile(deliveryId: DeliveryId, address: EndpointAddressV1): Promise<DeliveryReceiptV1> {
      const parsed = parseFeishuAccountId(address.accountId)
      if (!parsed || parsed.appId !== deps.appId) {
        return { kind: 'in_doubt', reason: 'feishu appId mismatch' }
      }
      const endpointRef = buildFeishuEndpointRef(parsed.appId, parsed.openId)
      const row = deps.store.getCorrelation(deliveryId, endpointRef)
      if (!row) {
        return { kind: 'in_doubt', reason: 'no persisted feishu correlation record' }
      }
      if (row.status === 'delivered') {
        return {
          kind: 'delivered',
          ...(row.externalMessageId ? { externalReceiptId: row.externalMessageId } : {}),
        }
      }
      if (row.status === 'failed') {
        return {
          kind: 'failed',
          retryable: row.retryable,
          errorCode: row.errorCode ?? 'FS_FAILED',
        }
      }
      return { kind: 'in_doubt', reason: row.reason ?? 'delivery outcome in doubt' }
    },
  }
}
