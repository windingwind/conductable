/**
 * Public v1 facade implementing `MessagingServiceV1`.
 *
 * Enforces host-bound authentication on both commands and queries (`inbox`,
 * `deliveryStatus`), resolves recipient bindings to registered endpoints, and
 * fails closed to owner-only when `@conductable/organization` is absent.
 */
import type { Disposer } from '@conductable/api-v1'
import type {
  AckMessageRequestV1,
  AuthenticatedSenderV1,
  DeliveryStatusQueryV1,
  EndpointAddressV1,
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
import { mapSqliteError } from '../infra/sqlite.js'

/** Options for constructing the v1 messaging facade. */
export interface MessagingServiceOptions {
  readonly repository: MessagingRepository
  readonly getOrganization?: () => OrganizationServiceV1 | undefined
  readonly standaloneOwnerId?: string
  readonly resolveAddress?: EndpointAddressResolver
  readonly isTargetRunning?: TargetRunningProbe
  readonly onWorkQueued?: () => void
  readonly clock?: () => number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly reconcileTimeoutMs?: number
  readonly onBeforeBatchPeerSettle?: () => void
}

/** Extended messaging facade exposing the delivery worker for runtime/test execution. */
export interface MessagingServiceHandle extends MessagingServiceV1 {
  readonly worker: DeliveryWorker
}

interface MessagingState {
  readonly repository: MessagingRepository
  readonly getOrg: () => OrganizationServiceV1 | undefined
  readonly standaloneOwnerId: string
  readonly providers: Map<string, EndpointProviderV1>
  readonly onWorkQueued?: () => void
  activeWakeupPolicy: WakeupPolicyV1
}

function assertValidCredentials(actor: AuthenticatedSenderV1 | undefined): asserts actor is AuthenticatedSenderV1 {
  if (!actor || !actor.participantId.trim() || !actor.endpointRef.trim() || !Number.isInteger(actor.epoch) || actor.epoch < 1) {
    throw new MessagingError('FORBIDDEN', 'invalid host-bound caller credentials')
  }
}

async function authorizeActor(
  state: MessagingState,
  actor: AuthenticatedSenderV1 | undefined,
  action: string,
  scopeId: string,
  targetParticipantId?: string,
): Promise<void> {
  assertValidCredentials(actor)
  const org = state.getOrg()
  if (!org) {
    if (actor.participantId !== state.standaloneOwnerId) {
      throw new MessagingError('FORBIDDEN', `authority adapter unavailable; non-owner ${actor.participantId} denied ${action}`)
    }
    return
  }
  const decision = await org.query('explainAuthority', {
    caller: actor,
    action,
    scopeId,
    ...(targetParticipantId !== undefined ? { targetParticipantId } : {}),
  })
  if (!decision.allowed) {
    throw new MessagingError('FORBIDDEN', `caller ${actor.participantId} denied ${action} in ${scopeId}: ${decision.reason}`, {
      reason: decision.reason,
      auditId: decision.auditId,
    })
  }
}

function parseBindingEndpointRef(endpointRef: string): EndpointAddressV1 | undefined {
  const parts = endpointRef.split(':')
  const providerId = parts[0]
  const accountId = parts[1]
  if (!providerId || !accountId) return undefined
  return {
    providerId,
    accountId,
    ...(parts[2] ? { conversationId: parts[2] } : {}),
    ...(parts[3] ? { threadId: parts[3] } : {}),
  }
}

async function resolveDefaultAddress(state: MessagingState, participantId: string): Promise<EndpointAddressV1 | undefined> {
  const org = state.getOrg()
  if (org) {
    const bindings = await org.query('bindings', { participantId, status: 'active' })
    const sorted = bindings.toSorted((a, b) => Number(b.primary) - Number(a.primary) || b.epoch - a.epoch)
    let fallbackUnregistered: EndpointAddressV1 | undefined
    for (const binding of sorted) {
      const parsed = parseBindingEndpointRef(binding.endpointRef)
      if (!parsed) continue
      if (state.providers.has(parsed.providerId)) return parsed
      if (!fallbackUnregistered) fallbackUnregistered = parsed
    }
    // M6: preserve configured transport address even before provider registration so worker defers instead of marking delivered.
    return fallbackUnregistered
  }
  if (state.providers.size === 1) {
    const onlyProviderId = state.providers.keys().next().value
    if (typeof onlyProviderId === 'string') return { providerId: onlyProviderId, accountId: participantId }
  }
  return undefined
}

async function handleInboxQuery(state: MessagingState, params: InboxQueryV1) {
  assertValidCredentials(params?.reader)
  const org = state.getOrg()
  if (!org) {
    if (params.reader.participantId !== state.standaloneOwnerId || params.participantId !== state.standaloneOwnerId) {
      throw new MessagingError('FORBIDDEN', 'authority adapter unavailable; only owner may read own inbox')
    }
    return state.repository.inbox(params)
  }
  if (!(await org.query('verifyCallerBinding', params.reader))) {
    throw new MessagingError('FORBIDDEN', 'invalid or stale reader binding')
  }
  if (params.scopeId) {
    await authorizeActor(state, params.reader, 'read', params.scopeId, params.participantId)
  }
  const raw = state.repository.inbox(params)
  const allowed: typeof raw = []
  for (const item of raw) {
    const isSelf = params.reader.participantId === item.delivery.recipientId
    const decision = await org.query('explainAuthority', {
      caller: params.reader,
      action: 'read',
      scopeId: item.message.scopeId,
      ...(isSelf ? {} : { targetParticipantId: item.delivery.recipientId }),
    })
    if (decision.allowed && (isSelf || decision.reason !== 'default-deny')) allowed.push(item)
  }
  return allowed
}

async function handleDeliveryStatusQuery(state: MessagingState, params: DeliveryStatusQueryV1) {
  assertValidCredentials(params?.reader)
  const delivery = state.repository.deliveryStatus(params.deliveryId)
  if (!delivery) return undefined
  const msg = state.repository.getMessage(delivery.messageId)
  if (!msg) return undefined

  const org = state.getOrg()
  if (!org) {
    if (params.reader.participantId !== state.standaloneOwnerId) {
      throw new MessagingError('FORBIDDEN', 'authority adapter unavailable; non-owner denied deliveryStatus')
    }
    return delivery
  }
  const isParticipant = params.reader.participantId === msg.from || params.reader.participantId === delivery.recipientId
  await authorizeActor(state, params.reader, 'read', msg.scopeId, isParticipant ? undefined : delivery.recipientId)
  return delivery
}

async function handleCommand(state: MessagingState, name: string, sender: AuthenticatedSenderV1, params: unknown) {
  switch (name) {
    case 'send': {
      const req = params as SendMessageRequestV1
      await authorizeActor(state, sender, 'message', req.scopeId)
      const receipt = state.repository.send(sender, req)
      state.onWorkQueued?.()
      return receipt
    }
    case 'reply': {
      const req = params as ReplyMessageRequestV1
      const target = state.repository.getMessage(req.replyTo)
      if (!target) throw new MessagingError('NOT_FOUND', `reply target message not found: ${req.replyTo}`)
      await authorizeActor(state, sender, 'message', target.scopeId)
      const receipt = state.repository.reply(sender, req)
      state.onWorkQueued?.()
      return receipt
    }
    case 'ack': {
      const req = params as AckMessageRequestV1
      const delivery = state.repository.deliveryStatus(req.deliveryId)
      if (!delivery) throw new MessagingError('NOT_FOUND', `delivery not found: ${req.deliveryId}`)
      const msg = state.repository.getMessage(delivery.messageId)
      if (!msg) throw new MessagingError('NOT_FOUND', `message not found: ${delivery.messageId}`)
      await authorizeActor(state, sender, 'read', msg.scopeId)
      return state.repository.ack(sender, req)
    }
    default:
      throw new MessagingError('INVALID', `unknown messaging command: ${name}`)
  }
}

/** Create a `MessagingServiceV1` backed by `MessagingRepository` and `DeliveryWorker`. */
export function createMessagingService(options: MessagingServiceOptions): MessagingServiceHandle {
  const state: MessagingState = {
    repository: options.repository,
    getOrg: options.getOrganization ?? (() => undefined),
    standaloneOwnerId: options.standaloneOwnerId ?? 'owner',
    providers: new Map(),
    ...(options.onWorkQueued !== undefined ? { onWorkQueued: options.onWorkQueued } : {}),
    activeWakeupPolicy: DEFAULT_WAKEUP_POLICY,
  }

  const worker = new DeliveryWorker({
    repository: state.repository,
    getProvider: id => state.providers.get(id),
    getWakeupPolicy: () => state.activeWakeupPolicy,
    resolveAddress: options.resolveAddress ?? (id => resolveDefaultAddress(state, id)),
    ...(options.isTargetRunning !== undefined ? { isTargetRunning: options.isTargetRunning } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options.reconcileTimeoutMs !== undefined ? { reconcileTimeoutMs: options.reconcileTimeoutMs } : {}),
    ...(options.onBeforeBatchPeerSettle !== undefined ? { onBeforeBatchPeerSettle: options.onBeforeBatchPeerSettle } : {}),
  })

  return {
    worker,
    async query(name: string, params: unknown): Promise<never> {
      try {
        if (name === 'inbox') return (await handleInboxQuery(state, params as InboxQueryV1)) as never
        if (name === 'deliveryStatus') return (await handleDeliveryStatusQuery(state, params as DeliveryStatusQueryV1)) as never
        throw new MessagingError('INVALID', `unknown messaging query: ${name}`)
      } catch (err) {
        const mapped = mapSqliteError(err)
        if (mapped) throw mapped
        throw err
      }
    },
    async command(name: string, sender: AuthenticatedSenderV1, params: unknown): Promise<never> {
      try {
        return (await handleCommand(state, name, sender, params)) as never
      } catch (err) {
        const mapped = mapSqliteError(err)
        if (mapped) throw mapped
        throw err
      }
    },
    register(kind: string, item: unknown): Disposer {
      if (kind === 'endpoint') {
        const provider = item as EndpointProviderV1
        if (state.providers.has(provider.id)) throw new MessagingError('CONFLICT', `endpoint provider already registered: ${provider.id}`)
        state.providers.set(provider.id, provider)
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            state.providers.delete(provider.id)
          }
        }
      }
      if (kind === 'wakeupPolicy') {
        const policy = item as WakeupPolicyV1
        const previous = state.activeWakeupPolicy
        state.activeWakeupPolicy = policy
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            if (state.activeWakeupPolicy === policy) state.activeWakeupPolicy = previous
          }
        }
      }
      throw new MessagingError('INVALID', `unsupported messaging registration kind: ${kind}`)
    },
  }
}
