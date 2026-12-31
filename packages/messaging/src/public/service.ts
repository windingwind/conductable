/**
 * Public v1 facade implementing `MessagingServiceV1`.
 *
 * Works standalone (fail-closed owner-only policy when `@conductable/organization`
 * is absent) or composed with `OrganizationServiceV1` for scoped authority checks,
 * without ever requiring `@conductable/coordination` or `@conductable/conductor`.
 */
import type { Disposer } from '@conductable/api-v1'
import type {
  AckMessageRequestV1,
  AuthenticatedSenderV1,
  DeliveryId,
  EndpointProviderV1,
  InboxQueryV1,
  MessagingServiceV1,
  ReplyMessageRequestV1,
  SendMessageRequestV1,
  WakeupPolicyV1,
} from '@conductable/api-v1/messaging'
import type { OrganizationServiceV1 } from '@conductable/api-v1/organization'
import { MessagingError } from '../domain/errors.js'
import type { MessagingRepository } from '../domain/repository.js'
import { DEFAULT_WAKEUP_POLICY } from '../domain/wakeup.js'
import { DeliveryWorker, type EndpointAddressResolver, type TargetRunningProbe } from '../domain/worker.js'

/** Options for constructing the v1 messaging facade. */
export interface MessagingServiceOptions {
  readonly repository: MessagingRepository
  /** Optional organization service; when absent, enforces fail-closed owner-only authorization. */
  readonly getOrganization?: () => OrganizationServiceV1 | undefined
  /** Owner participant ID permitted in standalone mode when organization is absent. */
  readonly standaloneOwnerId?: string
  readonly resolveAddress?: EndpointAddressResolver
  readonly isTargetRunning?: TargetRunningProbe
  readonly clock?: () => number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
}

/** Extended messaging facade exposing the delivery worker for runtime/test execution. */
export interface MessagingServiceHandle extends MessagingServiceV1 {
  readonly worker: DeliveryWorker
}

/** Create a `MessagingServiceV1` backed by `MessagingRepository` and `DeliveryWorker`. */
export function createMessagingService(options: MessagingServiceOptions): MessagingServiceHandle {
  const { repository } = options
  const getOrg = options.getOrganization ?? (() => undefined)
  const standaloneOwnerId = options.standaloneOwnerId ?? 'owner'
  const providers = new Map<string, EndpointProviderV1>()
  let activeWakeupPolicy: WakeupPolicyV1 = DEFAULT_WAKEUP_POLICY

  async function authorizeSender(sender: AuthenticatedSenderV1, action: string, scopeId: string): Promise<void> {
    if (!sender.participantId.trim() || !sender.endpointRef.trim() || !Number.isInteger(sender.epoch) || sender.epoch < 1) {
      throw new MessagingError('FORBIDDEN', 'invalid host-bound sender credentials')
    }
    const org = getOrg()
    if (!org) {
      // Fail-closed owner-only policy when organization authority adapter is absent/uninstalled (spec p.30).
      if (sender.participantId !== standaloneOwnerId) {
        throw new MessagingError('FORBIDDEN', `authority adapter unavailable; non-owner ${sender.participantId} denied ${action}`)
      }
      return
    }
    const decision = await org.query('explainAuthority', { caller: sender, action, scopeId })
    if (!decision.allowed) {
      throw new MessagingError('FORBIDDEN', `sender ${sender.participantId} denied ${action} in ${scopeId}: ${decision.reason}`, {
        reason: decision.reason,
        auditId: decision.auditId,
      })
    }
  }

  const worker = new DeliveryWorker({
    repository,
    getProvider: id => providers.get(id),
    getWakeupPolicy: () => activeWakeupPolicy,
    ...(options.resolveAddress !== undefined ? { resolveAddress: options.resolveAddress } : {}),
    ...(options.isTargetRunning !== undefined ? { isTargetRunning: options.isTargetRunning } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
  })

  const service: MessagingServiceHandle = {
    worker,

    async query(name: string, params: unknown): Promise<never> {
      switch (name) {
        case 'inbox': return repository.inbox(params as InboxQueryV1) as never
        case 'deliveryStatus': return repository.deliveryStatus((params as { deliveryId: DeliveryId }).deliveryId) as never
        default: throw new MessagingError('INVALID', `unknown messaging query: ${name}`)
      }
    },

    async command(name: string, sender: AuthenticatedSenderV1, params: unknown): Promise<never> {
      switch (name) {
        case 'send': {
          const req = params as SendMessageRequestV1
          await authorizeSender(sender, 'message', req.scopeId)
          return repository.send(sender, req) as never
        }
        case 'reply': {
          const req = params as ReplyMessageRequestV1
          const target = repository.getMessage(req.replyTo)
          if (!target) throw new MessagingError('NOT_FOUND', `reply target message not found: ${req.replyTo}`)
          await authorizeSender(sender, 'message', target.scopeId)
          return repository.reply(sender, req) as never
        }
        case 'ack': {
          const req = params as AckMessageRequestV1
          const delivery = repository.deliveryStatus(req.deliveryId)
          if (!delivery) throw new MessagingError('NOT_FOUND', `delivery not found: ${req.deliveryId}`)
          const msg = repository.getMessage(delivery.messageId)
          if (!msg) throw new MessagingError('NOT_FOUND', `message not found: ${delivery.messageId}`)
          await authorizeSender(sender, 'read', msg.scopeId)
          return repository.ack(sender, req) as never
        }
        default: throw new MessagingError('INVALID', `unknown messaging command: ${name}`)
      }
    },

    register(kind: string, item: unknown): Disposer {
      if (kind === 'endpoint') {
        const provider = item as EndpointProviderV1
        if (providers.has(provider.id)) throw new MessagingError('CONFLICT', `endpoint provider already registered: ${provider.id}`)
        providers.set(provider.id, provider)
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            providers.delete(provider.id)
          }
        }
      }
      if (kind === 'wakeupPolicy') {
        const policy = item as WakeupPolicyV1
        const previous = activeWakeupPolicy
        activeWakeupPolicy = policy
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            if (activeWakeupPolicy === policy) activeWakeupPolicy = previous
          }
        }
      }
      throw new MessagingError('INVALID', `unsupported messaging registration kind: ${kind}`)
    },
  }

  return service
}
