/**
 * Bound messaging view provider and `MessagingRegistryV1` for `@conductable/messaging`
 * (ADR-0007 §2, §8, §10; R03, R08).
 *
 * No request carries sender, reader, causation, or hop fields: `from` comes from
 * the bound `AccessPrincipalV1`, hop/causation come from the host's turn-scoped
 * `HopTriggerV1`, all public client calls return `ResultV1`, and inbox subscriptions
 * replay durable events after a cursor then stream live until principal invalidation.
 */
import type {
  AccessPrincipalV1,
  AccessSubjectV1,
  BoundViewProviderV1,
} from '@conductable/api-v1/access'
import {
  asCursor,
  conductableError,
  fail,
  ok,
  toConductableError,
  type ConductableErrorV1,
  type Disposer,
  type PageQueryV1,
  type PageV1,
  type ResultV1,
} from '@conductable/api-v1/common'
import type {
  AckRequestV1,
  DeliveryId,
  DeliveryQueryV1,
  EndpointAddressV1,
  EndpointCandidateV1,
  EndpointRoutingPolicyV1,
  EndpointTransportV1,
  HopTriggerV1,
  InboxEventV1,
  InboxPageQueryV1,
  InboxSubscriptionV1,
  MessageId,
  MessageRecordV1,
  MessagingClientV1,
  MessagingCommandsV1,
  MessagingQueriesV1,
  MessagingRegistryV1,
  ReplyRequestV1,
  SendRequestV1,
  WakeupPolicyV1,
} from '@conductable/api-v1/messaging'
import {
  isChannelEndpointRef,
  parseChannelEndpointRef,
  type BindingRecordV1,
  type ParticipantId,
  type ScopeId,
} from '@conductable/api-v1/organization'
import { MessagingError } from '../domain/errors.js'
import type { MessagingRepository, RecordedInboxEvent } from '../domain/repository.js'
import { DEFAULT_WAKEUP_POLICY } from '../domain/wakeup.js'
import {
  DeliveryWorker,
  encodeEndpointKey,
  type EndpointAddressResolver,
  type SenderRevalidationDecision,
  type SenderRevalidator,
  type TargetRunningProbe,
} from '../domain/worker.js'
import { mapSqliteError } from '../infra/sqlite.js'

/** Optional active-binding lookup used by the default address resolver when organization is present. */
export type ActiveBindingsLookup = (
  participantId: ParticipantId,
) => readonly BindingRecordV1[] | Promise<readonly BindingRecordV1[]>

/** Optional trusted host lookup returning the active wake trigger for a participant's current turn (M7). */
export type TurnTriggerLookup = (participantId: ParticipantId) => HopTriggerV1 | undefined

/** Options for constructing the v1 messaging runtime. */
export interface MessagingRuntimeOptions {
  readonly repository: MessagingRepository
  readonly lookupActiveBindings?: ActiveBindingsLookup
  readonly getTurnTrigger?: TurnTriggerLookup
  readonly standaloneOwnerId?: ParticipantId
  readonly resolveAddress?: EndpointAddressResolver
  readonly revalidateSender?: SenderRevalidator
  readonly authorizeRestoredSender?: (message: MessageRecordV1) => Promise<SenderRevalidationDecision>
  readonly requireSenderRevalidation?: boolean
  readonly isTargetRunning?: TargetRunningProbe
  readonly onWorkQueued?: () => void
  readonly onWakeupError?: (deliveryId: DeliveryId, error: ConductableErrorV1) => void
  readonly clock?: () => number
  readonly maxAttempts?: number
  readonly retryDelayMs?: number
  readonly reconcileTimeoutMs?: number
  readonly onBeforeBatchPeerSettle?: () => void
}

/** Assembled messaging runtime ports registered on Cordis and `AccessServiceV1`. */
export interface MessagingRuntime {
  readonly registry: MessagingRegistryV1
  readonly viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'messaging' }>
  readonly worker: DeliveryWorker
  /** Set the host-tracked wake delivery trigger for `participantId`'s current turn (ADR-0007 §8). */
  setTurnTrigger(participantId: ParticipantId, trigger: HopTriggerV1): void
  /** Clear the turn trigger when `participantId`'s turn ends so a later independent turn starts at hop 0. */
  clearTurnTrigger(participantId: ParticipantId): void
  /** Deliver newly committed durable inbox events to matching live subscribers. */
  notifyInboxEvents(events: readonly RecordedInboxEvent[]): void
}

interface InboxSubscriber {
  readonly participantId: ParticipantId
  readonly principal: AccessPrincipalV1
  readonly scopeId?: ScopeId
  readonly listener: (event: InboxEventV1) => void
  lastDeliveredSeq: number
  disposed: boolean
  queue: Promise<void>
}

interface RuntimeState {
  readonly repository: MessagingRepository
  readonly lookupActiveBindings?: ActiveBindingsLookup
  readonly getTurnTrigger?: TurnTriggerLookup
  readonly standaloneOwnerId: ParticipantId
  readonly transports: Map<string, EndpointTransportV1>
  readonly wakeupPolicies: Map<string, WakeupPolicyV1>
  readonly endpointPolicies: Map<string, EndpointRoutingPolicyV1>
  readonly turnTriggers: Map<ParticipantId, HopTriggerV1>
  readonly senderPrincipals: Map<MessageId, { readonly principal: AccessPrincipalV1; readonly scopeId: ScopeId }>
  readonly subscribers: Set<InboxSubscriber>
  readonly onWorkQueued?: () => void
  activeWakeupPolicy: WakeupPolicyV1
  activeEndpointPolicy?: EndpointRoutingPolicyV1
}

function toBoundaryError(err: unknown): ConductableErrorV1 {
  const mapped = mapSqliteError(err)
  if (mapped) return conductableError(mapped.code, mapped.message, mapped.detail)
  if (err instanceof MessagingError) return conductableError(err.code, err.message, err.detail)
  return toConductableError(err)
}

function actorIdOf(subject: AccessSubjectV1, standaloneOwnerId: ParticipantId): ParticipantId {
  return subject.participantId ?? standaloneOwnerId
}

function actorEpochOf(subject: AccessSubjectV1): number {
  return subject.kind === 'participant' ? subject.epoch : 0
}

function paginate<T>(items: readonly T[], query?: PageQueryV1): PageV1<T> {
  let offset = 0
  if (query?.cursor !== undefined) {
    const match = /^offset:(\d+)$/.exec(query.cursor)
    if (!match) throw new MessagingError('INVALID', 'invalid pagination cursor')
    offset = Number(match[1])
  }
  const limit = query?.limit
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
    throw new MessagingError('INVALID', 'page limit must be a positive integer')
  }
  const slice = limit !== undefined ? items.slice(offset, offset + limit) : items.slice(offset)
  const nextOffset = offset + slice.length
  const nextCursor = nextOffset < items.length ? asCursor(`offset:${nextOffset}`) : undefined
  return {
    items: slice,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    total: items.length,
  }
}

/**
 * Parse a bound `endpointRef` into an outbound `EndpointAddressV1`.
 *
 * Canonical channel endpoints are validated strictly via `parseChannelEndpointRef` (ADR-0013 §1, §A.5/§A.6):
 * - `telegram:<botId>:<userId>` and `discord:<appId>:<userId>` map to `{ providerId: platform, accountId: platformUserId }`.
 * - `feishu:<appId>:<openId>` maps to `{ providerId: 'feishu', accountId: '<appId>:<openId>' }` so rotated apps cannot collide.
 * Malformed channel refs return `undefined` (fail closed). Non-channel endpoints preserve colon-delimited
 * `providerId:accountId[:conversationId[:threadId]]` parsing.
 */
export function parseBindingEndpointRef(endpointRef: string): EndpointAddressV1 | undefined {
  if (isChannelEndpointRef(endpointRef)) {
    const parsed = parseChannelEndpointRef(endpointRef)
    if (!parsed) return undefined
    return {
      providerId: parsed.platform,
      accountId:
        parsed.platform === 'feishu'
          ? `${parsed.botOrAppId}:${parsed.platformUserId}`
          : parsed.platformUserId,
    }
  }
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

async function resolveDefaultCandidates(
  state: RuntimeState,
  participantId: ParticipantId,
): Promise<readonly EndpointCandidateV1[]> {
  if (state.lookupActiveBindings) {
    const bindings = await state.lookupActiveBindings(participantId)
    const sorted = bindings.toSorted((a, b) => Number(b.primary) - Number(a.primary) || b.epoch - a.epoch)
    const candidates: EndpointCandidateV1[] = []
    const seenAddresses = new Set<string>()
    for (const binding of sorted) {
      const address = parseBindingEndpointRef(binding.endpointRef)
      if (!address) continue
      const key = encodeEndpointKey(address)
      if (seenAddresses.has(key)) continue
      seenAddresses.add(key)
      candidates.push({ endpointRef: binding.endpointRef, address })
    }
    return candidates
  }
  if (state.transports.size === 1) {
    const onlyId = state.transports.keys().next().value
    if (typeof onlyId === 'string' && !isChannelEndpointRef(`${onlyId}:`)) {
      const address: EndpointAddressV1 = { providerId: onlyId, accountId: participantId }
      return [{ endpointRef: `${onlyId}:${participantId}`, address }]
    }
  }
  return []
}

function filterPolicyCandidatesByActiveBindings(
  selected: readonly EndpointCandidateV1[],
  activeBindings: readonly BindingRecordV1[],
): readonly EndpointCandidateV1[] {
  const activeChannelRefs = new Map<string, EndpointAddressV1>()
  for (const binding of activeBindings) {
    if (!isChannelEndpointRef(binding.endpointRef)) continue
    const parsed = parseBindingEndpointRef(binding.endpointRef)
    if (!parsed) continue
    activeChannelRefs.set(binding.endpointRef, parsed)
  }
  const valid: EndpointCandidateV1[] = []
  for (const candidate of selected) {
    const isChannel =
      isChannelEndpointRef(candidate.endpointRef) ||
      isChannelEndpointRef(`${candidate.address.providerId}:`)
    if (!isChannel) {
      valid.push(candidate)
      continue
    }
    const expected = activeChannelRefs.get(candidate.endpointRef)
    if (!expected) continue
    if (
      candidate.address.providerId !== expected.providerId ||
      candidate.address.accountId !== expected.accountId
    ) {
      continue
    }
    valid.push(candidate)
  }
  return valid
}

async function runQuery<K extends keyof MessagingQueriesV1>(
  state: RuntimeState,
  principal: AccessPrincipalV1,
  name: K,
  input: MessagingQueriesV1[K]['input'],
): Promise<ResultV1<MessagingQueriesV1[K]['output']>> {
  const chk = principal.check()
  if (!chk.ok) return chk
  const actorId = actorIdOf(principal.subject, state.standaloneOwnerId)
  try {
    if (name === 'inbox') {
      const q = input as InboxPageQueryV1
      if (q.scopeId !== undefined) {
        const auth = await principal.authorize({ action: 'messaging.read', scopeId: q.scopeId })
        if (!auth.ok) return auth
      }
      const raw = state.repository.inbox(actorId, q)
      const allowed: typeof raw = []
      const scopeAuthCache = new Map<ScopeId, boolean>()
      for (const entry of raw) {
        let canRead = scopeAuthCache.get(entry.message.scopeId)
        if (canRead === undefined) {
          const auth = await principal.authorize({ action: 'messaging.read', scopeId: entry.message.scopeId })
          canRead = auth.ok
          scopeAuthCache.set(entry.message.scopeId, canRead)
        }
        if (canRead) allowed.push(entry)
      }
      return ok(paginate(allowed, q)) as ResultV1<MessagingQueriesV1[K]['output']>
    }
    if (name === 'delivery') {
      const q = input as DeliveryQueryV1
      const delivery = state.repository.deliveryStatus(q.deliveryId)
      if (!delivery) return fail(conductableError('NOT_FOUND', `delivery not found: ${q.deliveryId}`))
      const msg = state.repository.getMessage(delivery.messageId)
      if (!msg) return fail(conductableError('NOT_FOUND', `message not found: ${delivery.messageId}`))
      if (actorId !== msg.from && actorId !== delivery.recipientId) {
        return fail(conductableError('NOT_FOUND', `delivery not found: ${q.deliveryId}`))
      }
      const auth = await principal.authorize({ action: 'messaging.read', scopeId: msg.scopeId })
      if (!auth.ok) return auth
      return ok(delivery) as ResultV1<MessagingQueriesV1[K]['output']>
    }
    return fail(conductableError('INVALID', `unknown messaging query: ${String(name)}`))
  } catch (err) {
    return fail(toBoundaryError(err))
  }
}

async function runCommand<K extends keyof MessagingCommandsV1>(
  state: RuntimeState,
  principal: AccessPrincipalV1,
  name: K,
  input: MessagingCommandsV1[K]['input'],
): Promise<ResultV1<MessagingCommandsV1[K]['output']>> {
  const chk = principal.check()
  if (!chk.ok) return chk
  const actorId = actorIdOf(principal.subject, state.standaloneOwnerId)
  const actorEpoch = actorEpochOf(principal.subject)
  try {
    if (name === 'send') {
      const req = input as SendRequestV1
      const auth = await principal.authorize({ action: 'messaging.send', scopeId: req.scopeId })
      if (!auth.ok) return auth
      const trigger = state.getTurnTrigger?.(actorId) ?? state.turnTriggers.get(actorId)
      const receipt = state.repository.send(principal.namespace, actorId, actorEpoch, trigger, req)
      state.senderPrincipals.set(receipt.messageId, { principal, scopeId: req.scopeId })
      state.onWorkQueued?.()
      return ok(receipt) as ResultV1<MessagingCommandsV1[K]['output']>
    }
    if (name === 'reply') {
      const req = input as ReplyRequestV1
      const target = state.repository.getMessage(req.replyTo)
      if (!target) return fail(conductableError('NOT_FOUND', `reply target message not found: ${req.replyTo}`))
      if (target.to !== actorId && target.from !== actorId) {
        return fail(conductableError('FORBIDDEN', 'cannot reply to a message not delivered to the bound principal'))
      }
      const auth = await principal.authorize({ action: 'messaging.send', scopeId: target.scopeId })
      if (!auth.ok) return auth
      const trigger = state.getTurnTrigger?.(actorId) ?? state.turnTriggers.get(actorId)
      const receipt = state.repository.reply(principal.namespace, actorId, actorEpoch, trigger, req)
      state.senderPrincipals.set(receipt.messageId, { principal, scopeId: target.scopeId })
      state.onWorkQueued?.()
      return ok(receipt) as ResultV1<MessagingCommandsV1[K]['output']>
    }
    if (name === 'ack') {
      const req = input as AckRequestV1
      const delivery = state.repository.deliveryStatus(req.deliveryId)
      if (!delivery) return fail(conductableError('NOT_FOUND', `delivery not found: ${req.deliveryId}`))
      const msg = state.repository.getMessage(delivery.messageId)
      if (!msg) return fail(conductableError('NOT_FOUND', `message not found: ${delivery.messageId}`))
      const auth = await principal.authorize({ action: 'messaging.read', scopeId: msg.scopeId })
      if (!auth.ok) return auth
      const receipt = state.repository.ack(principal.namespace, actorId, req)
      return ok(receipt) as ResultV1<MessagingCommandsV1[K]['output']>
    }
    return fail(conductableError('INVALID', `unknown messaging command: ${String(name)}`))
  } catch (err) {
    return fail(toBoundaryError(err))
  }
}

function parseSeqCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0
  const match = /^seq:(\d+)$/.exec(cursor)
  return match ? Number(match[1]) : 0
}

function enqueueForSubscriber(sub: InboxSubscriber, recorded: RecordedInboxEvent): void {
  if (sub.disposed) return
  if (sub.participantId !== recorded.participantId) return
  if (sub.scopeId !== undefined && sub.scopeId !== recorded.scopeId) return
  if (recorded.seq <= sub.lastDeliveredSeq) return
  sub.lastDeliveredSeq = recorded.seq
  sub.queue = sub.queue.then(async () => {
    if (sub.disposed || !sub.principal.check().ok) return
    const auth = await sub.principal.authorize({ action: 'messaging.read', scopeId: recorded.scopeId })
    if (!auth.ok || sub.disposed) return
    try {
      sub.listener(recorded.event)
    } catch {
      // Isolate throwing subscriber so one failing listener never breaks others (T-L5-06).
    }
  })
}

/** Create the `@conductable/messaging` registry, bound view provider, and delivery worker. */
export function createMessagingRuntime(options: MessagingRuntimeOptions): MessagingRuntime {
  const state: RuntimeState = {
    repository: options.repository,
    ...(options.lookupActiveBindings !== undefined ? { lookupActiveBindings: options.lookupActiveBindings } : {}),
    ...(options.getTurnTrigger !== undefined ? { getTurnTrigger: options.getTurnTrigger } : {}),
    standaloneOwnerId: options.standaloneOwnerId ?? 'owner',
    transports: new Map(),
    wakeupPolicies: new Map(),
    endpointPolicies: new Map(),
    turnTriggers: new Map(),
    senderPrincipals: new Map(),
    subscribers: new Set(),
    ...(options.onWorkQueued !== undefined ? { onWorkQueued: options.onWorkQueued } : {}),
    activeWakeupPolicy: DEFAULT_WAKEUP_POLICY,
  }

  const notifyInboxEvents = (events: readonly RecordedInboxEvent[]): void => {
    for (const recorded of events) {
      for (const sub of Array.from(state.subscribers)) {
        enqueueForSubscriber(sub, recorded)
      }
    }
  }

  const getSenderAuthorityKey = (message: MessageRecordV1): string => {
    const kind = state.senderPrincipals.has(message.id) ? 'tracked' : 'restored'
    return `${kind}\0${message.from}\0${message.fromBindingEpoch}\0${message.scopeId}`
  }

  const worker = new DeliveryWorker({
    repository: state.repository,
    getTransport: id => state.transports.get(id),
    getWakeupPolicy: () => state.activeWakeupPolicy,
    ...(options.resolveAddress !== undefined
      ? { resolveAddress: options.resolveAddress }
      : { resolveDefaultCandidates: (id: ParticipantId) => resolveDefaultCandidates(state, id) }),
    resolveCandidates: async message => {
      const policy = state.activeEndpointPolicy
      if (!policy) return undefined
      const activeBindings = state.lookupActiveBindings ? await state.lookupActiveBindings(message.to) : undefined
      const selected = await policy.select({
        participantId: message.to,
        scopeId: message.scopeId,
        activeBindings: activeBindings ?? [],
        urgency: message.delivery,
      })
      // When organization active-binding lookup is absent (standalone mode), a registered
      // endpointPolicy is host-trusted and its selected candidates are used directly;
      // when lookupActiveBindings is present, policy-selected channel candidates are
      // validated against the recipient's authoritative active bindings.
      if (!activeBindings) return selected
      return filterPolicyCandidatesByActiveBindings(selected, activeBindings)
    },
    onMessageSettled: messageId => {
      state.senderPrincipals.delete(messageId)
    },
    ...(options.revalidateSender !== undefined
      ? { revalidateSender: options.revalidateSender }
      : {
          getSenderAuthorityKey,
          revalidateSenderAsync: async messages => {
            // Check EVERY tracked message's own principal synchronously before and after async
            // authorization so separate AccessPrincipalV1 instances sharing the same binding/scope
            // are never conflated, while homogeneous valid batches still share one authorize() call.
            const tupleAuth = new Map<string, Promise<SenderRevalidationDecision>>()
            const evaluate = async (message: MessageRecordV1): Promise<SenderRevalidationDecision> => {
              const tracked = state.senderPrincipals.get(message.id)
              if (tracked && !tracked.principal.check().ok) return 'revoke'
              const key = getSenderAuthorityKey(message)
              let authTask = tupleAuth.get(key)
              if (!authTask) {
                authTask = (async (): Promise<SenderRevalidationDecision> => {
                  if (tracked) {
                    const auth = await tracked.principal.authorize({
                      action: 'messaging.send',
                      scopeId: tracked.scopeId,
                    })
                    return auth.ok ? 'allow' : 'revoke'
                  }
                  if (message.from === state.standaloneOwnerId) return 'allow'
                  if (options.authorizeRestoredSender) {
                    return await options.authorizeRestoredSender(message)
                  }
                  if (options.requireSenderRevalidation) return 'defer'
                  return 'allow'
                })()
                tupleAuth.set(key, authTask)
              }
              const decision = await authTask
              if (decision === 'allow' && tracked && !tracked.principal.check().ok) return 'revoke'
              return decision
            }
            const entries = await Promise.all(
              messages.map(async (message): Promise<readonly [MessageId, SenderRevalidationDecision]> => [
                message.id,
                await evaluate(message),
              ]),
            )
            return new Map(entries)
          },
        }),
    ...(options.isTargetRunning !== undefined ? { isTargetRunning: options.isTargetRunning } : {}),
    ...(options.onWakeupError !== undefined ? { onWakeupError: options.onWakeupError } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options.reconcileTimeoutMs !== undefined ? { reconcileTimeoutMs: options.reconcileTimeoutMs } : {}),
    ...(options.onBeforeBatchPeerSettle !== undefined ? { onBeforeBatchPeerSettle: options.onBeforeBatchPeerSettle } : {}),
  })

  const viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'messaging' }> = {
    kind: 'messaging',
    open(principal: AccessPrincipalV1): MessagingClientV1 {
      const actorId = actorIdOf(principal.subject, state.standaloneOwnerId)
      return {
        query: (name, input) => runQuery(state, principal, name, input),
        command: (name, input) => runCommand(state, principal, name, input),
        subscribe(filter: InboxSubscriptionV1, listener: (event: InboxEventV1) => void): Disposer {
          if (!principal.check().ok) return () => {}
          const afterSeq = parseSeqCursor(filter.after)
          const sub: InboxSubscriber = {
            participantId: actorId,
            principal,
            ...(filter.scopeId !== undefined ? { scopeId: filter.scopeId } : {}),
            listener,
            lastDeliveredSeq: afterSeq,
            disposed: false,
            queue: Promise.resolve(),
          }
          if (filter.after !== undefined) {
            for (const recorded of state.repository.listInboxEventsAfter(actorId, afterSeq, filter.scopeId)) {
              enqueueForSubscriber(sub, recorded)
            }
          }
          state.subscribers.add(sub)
          const stop = () => {
            if (!sub.disposed) {
              sub.disposed = true
              state.subscribers.delete(sub)
              unsubInvalidation()
            }
          }
          const unsubInvalidation = principal.onInvalidated(stop)
          return stop
        },
      }
    },
  }

  const registry: MessagingRegistryV1 = {
    register(kind: string, item: unknown): Disposer {
      if (kind === 'endpoint') {
        const transport = item as EndpointTransportV1
        if (state.transports.has(transport.id)) {
          throw conductableError('CONFLICT', `endpoint transport already registered: ${transport.id}`)
        }
        state.transports.set(transport.id, transport)
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            state.transports.delete(transport.id)
          }
        }
      }
      if (kind === 'wakeupPolicy') {
        const policy = item as WakeupPolicyV1
        if (state.wakeupPolicies.has(policy.id)) {
          throw conductableError('CONFLICT', `wakeup policy already registered: ${policy.id}`)
        }
        const previous = state.activeWakeupPolicy
        state.wakeupPolicies.set(policy.id, policy)
        state.activeWakeupPolicy = policy
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            state.wakeupPolicies.delete(policy.id)
            if (state.activeWakeupPolicy === policy) state.activeWakeupPolicy = previous
          }
        }
      }
      if (kind === 'endpointPolicy') {
        const policy = item as EndpointRoutingPolicyV1
        if (state.endpointPolicies.has(policy.id)) {
          throw conductableError('CONFLICT', `endpoint policy already registered: ${policy.id}`)
        }
        state.endpointPolicies.set(policy.id, policy)
        state.activeEndpointPolicy = policy
        let disposed = false
        return () => {
          if (!disposed) {
            disposed = true
            state.endpointPolicies.delete(policy.id)
            if (state.activeEndpointPolicy === policy) {
              const remaining = Array.from(state.endpointPolicies.values()).at(-1)
              if (remaining !== undefined) state.activeEndpointPolicy = remaining
              else delete state.activeEndpointPolicy
            }
          }
        }
      }
      throw conductableError('INVALID', `unsupported messaging registration kind: ${kind}`)
    },
  }

  return {
    registry,
    viewProvider,
    worker,
    setTurnTrigger(participantId, trigger) {
      state.turnTriggers.set(participantId, trigger)
    },
    clearTurnTrigger(participantId) {
      state.turnTriggers.delete(participantId)
    },
    notifyInboxEvents,
  }
}
