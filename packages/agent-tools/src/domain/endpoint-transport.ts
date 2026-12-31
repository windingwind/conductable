/**
 * Agent endpoint transport (`EndpointTransportV1`) bridging `@conductable/messaging`
 * outbound wake deliveries to `@conductable/session` (`SessionClientV1`; ADR-0006, D300c).
 *
 * Delivers each member with per-member `MemberReceiptV1` correlation, preserving
 * `in_doubt` uncertainty whenever session dispatch status is uncertain or throws.
 */
import { asRequestId, type ResultV1 } from '@conductable/api-v1/common'
import type {
  EndpointAddressV1,
  EndpointProviderId,
  EndpointTransportV1,
  MemberReceiptV1,
  MessageRecordV1,
  OutboundDeliveryV1,
} from '@conductable/api-v1/messaging'
import {
  makeSessionRef,
  type NativeSessionId,
  type ProviderInstanceId,
  type SessionClientV1,
  type SessionCommandReceiptV1,
} from '@conductable/api-v1/session'

/** Provider of the host-bound `SessionClientV1` used to wake agent sessions. */
export type SessionClientProvider = () => SessionClientV1 | undefined | Promise<SessionClientV1 | undefined>

/** Options for constructing an agent `EndpointTransportV1`. */
export interface AgentEndpointTransportOptions {
  readonly id: EndpointProviderId
  readonly getSessionClient: SessionClientProvider
}

function formatWakePrompt(message: MessageRecordV1): string {
  const textParts = message.content
    .map(part => (part.kind === 'text' ? part.text : JSON.stringify(part.value)))
    .join('\n')
  return `[conductable message ${message.id} from ${message.from} in ${message.scopeId}]\n${textParts}`
}

function mapSessionResult(
  deliveryId: string,
  res: ResultV1<SessionCommandReceiptV1>,
): MemberReceiptV1 {
  if (!res.ok) {
    return {
      deliveryId,
      receipt: {
        kind: 'failed',
        retryable: res.error.code === 'UNAVAILABLE',
        errorCode: res.error.code,
      },
    }
  }
  if (res.value.state === 'dispatched' || res.value.state === 'completed') {
    return {
      deliveryId,
      receipt: { kind: 'delivered', externalReceiptId: res.value.requestId },
    }
  }
  if (res.value.state === 'in-doubt' || res.value.state === 'reserved') {
    return {
      deliveryId,
      receipt: { kind: 'in_doubt', reason: res.value.error?.message ?? 'session-command-in-doubt' },
    }
  }
  const code = res.value.error?.code ?? 'UNAVAILABLE'
  return {
    deliveryId,
    receipt: { kind: 'failed', retryable: code === 'UNAVAILABLE', errorCode: code },
  }
}

/** Create an `EndpointTransportV1` that wakes agent sessions via `SessionClientV1.command('send', ...)`. */
export function createAgentEndpointTransport(options: AgentEndpointTransportOptions): EndpointTransportV1 {
  return {
    id: options.id,
    async deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]> {
      if (!outbound.wake) {
        return outbound.members.map(member => ({
          deliveryId: member.deliveryId,
          receipt: { kind: 'delivered', externalReceiptId: `inbox-queued:${member.deliveryId}` },
        }))
      }

      const sessionClient = await options.getSessionClient()
      if (!sessionClient) {
        return outbound.members.map(member => ({
          deliveryId: member.deliveryId,
          receipt: { kind: 'failed', retryable: true, errorCode: 'SESSION_CLIENT_UNAVAILABLE' },
        }))
      }

      const sessionRef = makeSessionRef(
        address.providerId as ProviderInstanceId,
        address.accountId as NativeSessionId,
      )
      const receipts: MemberReceiptV1[] = []
      for (const member of outbound.members) {
        try {
          const res = await sessionClient.command('send', {
            sessionId: sessionRef.id,
            requestId: asRequestId(`wake_${member.deliveryId}`),
            content: formatWakePrompt(member.message),
          })
          receipts.push(mapSessionResult(member.deliveryId, res))
        } catch {
          receipts.push({
            deliveryId: member.deliveryId,
            receipt: { kind: 'in_doubt', reason: 'session-dispatch-exception' },
          })
        }
      }
      return receipts
    },
  }
}
