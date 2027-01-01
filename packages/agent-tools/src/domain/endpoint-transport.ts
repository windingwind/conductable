/**
 * Agent endpoint transport (`EndpointTransportV1`) bridging `@conductable/messaging`
 * outbound wake deliveries to `@conductable/session` (`SessionClientV1`; ADR-0006, D300c).
 *
 * Preserves full provider instance + native ID across colon-delimited endpoint refs
 * (e.g. `codex:local:sess-1`), combines a batch into a single wake so the bridge never
 * makes a session busy against its own batch peers, persists shared wake attempt
 * correlations before dispatch for reload-safe reconciliation, advances the attempt ID
 * after conclusive retryable rejections (`CONFLICT`/`UNAVAILABLE`), and clears resolved
 * entries so memory/storage stay bounded to unresolved work.
 */
import { asRequestId, type RequestId, type ResultV1 } from '@conductable/api-v1/common'
import type {
  DeliveryId,
  DeliveryReceiptV1,
  EndpointAddressV1,
  EndpointProviderId,
  EndpointTransportV1,
  MemberReceiptV1,
  OutboundDeliveryV1,
  OutboundMemberV1,
} from '@conductable/api-v1/messaging'
import type { EndpointRef } from '@conductable/api-v1/organization'
import {
  makeSessionRef,
  type NativeSessionId,
  type ProviderInstanceId,
  type SessionClientV1,
  type SessionCommandReceiptV1,
  type SessionRef,
} from '@conductable/api-v1/session'
import {
  createInMemoryWakeCorrelationStore,
  type WakeCorrelationStore,
} from '../infra/wake-correlation-store.js'

/** Provider of the host-bound `SessionClientV1` used to wake agent sessions. */
export type SessionClientProvider = () => SessionClientV1 | undefined | Promise<SessionClientV1 | undefined>

/** Options for constructing an agent `EndpointTransportV1`. */
export interface AgentEndpointTransportOptions {
  readonly id: EndpointProviderId
  readonly getSessionClient: SessionClientProvider
  /** Optional canonical `EndpointRef -> SessionRef` lookup populated by the attachment resolver. */
  readonly lookupSessionRef?: (endpointRef: EndpointRef) => SessionRef | undefined
  /** Optional durable wake correlation store shared across reloads. */
  readonly correlationStore?: WakeCorrelationStore
}

/** Reconstruct the full colon-delimited `EndpointRef` from a parsed `EndpointAddressV1`. */
export function reconstructEndpointRef(address: EndpointAddressV1): EndpointRef {
  return [address.providerId, address.accountId, address.conversationId, address.threadId]
    .filter((segment): segment is string => typeof segment === 'string' && segment.length > 0)
    .join(':')
}

/**
 * Resolve an `EndpointAddressV1` to its canonical `SessionRef`, preserving colon-containing
 * provider instance IDs such as `codex:local`, `claude:local`, and `dsh:local`.
 */
export function resolveSessionRefFromAddress(
  address: EndpointAddressV1,
  lookupSessionRef?: (endpointRef: EndpointRef) => SessionRef | undefined,
): SessionRef {
  const fullRef = reconstructEndpointRef(address)
  const known = lookupSessionRef?.(fullRef)
  if (known) return known
  if (address.conversationId !== undefined) {
    const providerInstanceId = `${address.providerId}:${address.accountId}` as ProviderInstanceId
    const nativeId = (
      address.threadId !== undefined
        ? `${address.conversationId}:${address.threadId}`
        : address.conversationId
    ) as NativeSessionId
    return makeSessionRef(providerInstanceId, nativeId)
  }
  return makeSessionRef(
    address.providerId as ProviderInstanceId,
    address.accountId as NativeSessionId,
  )
}

function formatBatchWakePrompt(members: readonly OutboundMemberV1[]): string {
  return members
    .map(({ deliveryId, message }) => {
      const textParts = message.content
        .map(part => (part.kind === 'text' ? part.text : JSON.stringify(part.value)))
        .join('\n')
      return `[conductable delivery ${deliveryId} message ${message.id} from ${message.from} in ${message.scopeId}]\n${textParts}`
    })
    .join('\n\n')
}

function mapSessionReceiptToDeliveryReceipt(res: ResultV1<SessionCommandReceiptV1>): DeliveryReceiptV1 {
  if (!res.ok) {
    const retryable = res.error.code === 'UNAVAILABLE' || res.error.code === 'CONFLICT'
    return { kind: 'failed', retryable, errorCode: res.error.code }
  }
  if (res.value.state === 'dispatched' || res.value.state === 'completed') {
    return { kind: 'delivered', externalReceiptId: res.value.requestId }
  }
  if (res.value.state === 'in-doubt' || res.value.state === 'reserved') {
    return { kind: 'in_doubt', reason: res.value.error?.message ?? 'session-command-in-doubt' }
  }
  const code = res.value.error?.code ?? 'UNAVAILABLE'
  const retryable = code === 'UNAVAILABLE' || code === 'CONFLICT'
  return { kind: 'failed', retryable, errorCode: code }
}

function allocateWakeAttempt(
  store: WakeCorrelationStore,
  primaryDeliveryId: DeliveryId,
  memberIds: readonly DeliveryId[],
): { readonly requestId: RequestId; readonly attempt: number } {
  let maxPriorAttempt = 0
  for (const deliveryId of memberIds) {
    const existing = store.get(deliveryId)
    if (!existing) continue
    if (existing.status === 'in_doubt') {
      return { requestId: existing.requestId, attempt: existing.attempt }
    }
    if (existing.attempt > maxPriorAttempt) maxPriorAttempt = existing.attempt
  }
  const attempt = maxPriorAttempt + 1
  const requestId =
    attempt === 1
      ? asRequestId(`wake_${primaryDeliveryId}`)
      : asRequestId(`wake_${primaryDeliveryId}_a${attempt}`)
  return { requestId, attempt }
}

function updateCorrelationAfterDeliver(
  store: WakeCorrelationStore,
  memberIds: readonly DeliveryId[],
  requestId: RequestId,
  attempt: number,
  receipt: DeliveryReceiptV1,
): void {
  // Never delete correlation rows here: messaging commits settlement AFTER deliver() returns.
  // Post-commit cleanup happens via confirmSettled() once messaging durably settles the delivery.
  if (receipt.kind === 'failed' && receipt.retryable) {
    store.markRetryableFailed(memberIds, requestId, attempt)
  }
}

/** Agent `EndpointTransportV1` with post-commit correlation cleanup hook. */
export interface AgentEndpointTransportV1 extends EndpointTransportV1 {
  /** Remove persisted correlation rows after messaging durably commits terminal settlement. */
  confirmSettled(deliveryIds: readonly DeliveryId[]): void
}

/** Create an `EndpointTransportV1` that wakes agent sessions via `SessionClientV1` and reconciles via `commandStatus`. */
export function createAgentEndpointTransport(options: AgentEndpointTransportOptions): AgentEndpointTransportV1 {
  const store = options.correlationStore ?? createInMemoryWakeCorrelationStore()

  return {
    id: options.id,
    async deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]> {
      if (outbound.members.length === 0) return []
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

      const primary = outbound.members[0]
      if (!primary) return []
      const memberIds = outbound.members.map(member => member.deliveryId)
      const sessionRef = resolveSessionRefFromAddress(address, options.lookupSessionRef)
      const { requestId: wakeRequestId, attempt } = allocateWakeAttempt(store, primary.deliveryId, memberIds)

      // Persist shared wake correlation BEFORE external dispatch so plugin reloads can reconcile every batch member.
      store.recordDispatch(memberIds, wakeRequestId, attempt)

      let receipt: DeliveryReceiptV1
      try {
        const res = await sessionClient.command('send', {
          sessionId: sessionRef.id,
          requestId: wakeRequestId,
          content: formatBatchWakePrompt(outbound.members),
        })
        receipt = mapSessionReceiptToDeliveryReceipt(res)
      } catch {
        receipt = { kind: 'in_doubt', reason: 'session-dispatch-exception' }
      }

      updateCorrelationAfterDeliver(store, memberIds, wakeRequestId, attempt, receipt)
      return outbound.members.map(member => ({ deliveryId: member.deliveryId, receipt }))
    },

    async reconcile(deliveryId: DeliveryId, _address: EndpointAddressV1): Promise<DeliveryReceiptV1> {
      const sessionClient = await options.getSessionClient()
      if (!sessionClient) {
        return { kind: 'in_doubt', reason: 'session-client-unavailable' }
      }
      const stored = store.get(deliveryId)
      const requestId = stored?.requestId ?? asRequestId(`wake_${deliveryId}`)
      try {
        const res = await sessionClient.query('commandStatus', { requestId })
        if (!res.ok) {
          return { kind: 'in_doubt', reason: res.error.code }
        }
        if (res.value.state === 'dispatched' || res.value.state === 'completed') {
          return { kind: 'delivered', externalReceiptId: res.value.requestId }
        }
        if (res.value.state === 'failed') {
          return { kind: 'failed', retryable: false, errorCode: res.value.error?.code ?? 'SESSION_COMMAND_FAILED' }
        }
        return { kind: 'in_doubt', reason: res.value.error?.message ?? 'session-command-in-doubt' }
      } catch {
        return { kind: 'in_doubt', reason: 'reconcile-query-exception' }
      }
    },

    confirmSettled(deliveryIds: readonly DeliveryId[]): void {
      store.clear(deliveryIds)
    },
  }
}
