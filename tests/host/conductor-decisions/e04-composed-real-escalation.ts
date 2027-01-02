/**
 * Correlated resolution settlement, wake-driven nested conductor escalation, and fake channel
 * helpers for `e04-composed-real.ts` (`R05 E04`, `DEC-01..03`).
 */
import type { BoundClientV1 } from '../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  ok,
  type RequestId,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import type { CoordinationClientV1, DecisionId } from '../../../packages/api-v1/src/coordination/index.js'
import type {
  EndpointAddressV1,
  EndpointTransportV1,
  InboxEntryV1,
  OutboundDeliveryV1,
} from '../../../packages/api-v1/src/messaging/index.js'
import type { ParticipantId, ScopeId } from '../../../packages/api-v1/src/organization/index.js'
import type {
  RuntimeCommandV1,
  RuntimeEventV1,
  RuntimeProviderV1,
  SessionRef,
} from '../../../packages/api-v1/src/session/index.js'

type ProviderExecuteReceipt = Awaited<ReturnType<RuntimeProviderV1['execute']>>
import type { ConductorRuntimeHandle } from '../../../packages/conductor/src/index.js'
import type { ClaudeRuntimeTransport } from '../../../packages/provider-claude/src/index.js'

/** Recorded delivery on a fake channel `EndpointTransportV1`. */
export interface FakeChannelDelivery {
  readonly address: EndpointAddressV1
  readonly outbound: OutboundDeliveryV1
}

/** Handle for an event-driven fake Telegram/Discord transport. */
export interface FakeChannelHandle {
  readonly transport: EndpointTransportV1
  readonly deliveries: readonly FakeChannelDelivery[]
  waitForDelivery(predicate: (d: FakeChannelDelivery) => boolean, timeoutMs?: number): Promise<FakeChannelDelivery>
}

/** Parsed decision tuple from a conductor wake or human channel delivery. */
export interface ParsedDecisionTuple {
  readonly to: string
  readonly decisionId: DecisionId
  readonly revision: number
  readonly stage: number
  readonly actionDigest: string
}

/** Creates an event-driven fake `EndpointTransportV1` with zero fixed sleeps. */
export function createFakeChannelTransport(id: 'telegram' | 'discord'): FakeChannelHandle {
  const deliveries: FakeChannelDelivery[] = []
  const waiters: Array<{
    predicate: (d: FakeChannelDelivery) => boolean
    resolve: (d: FakeChannelDelivery) => void
  }> = []
  const transport: EndpointTransportV1 = {
    id,
    async deliver(address, outbound) {
      const entry = { address, outbound }
      deliveries.push(entry)
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]
        if (w && w.predicate(entry)) {
          waiters.splice(i, 1)
          w.resolve(entry)
        }
      }
      return outbound.members.map((m) => ({ deliveryId: m.deliveryId, receipt: { kind: 'delivered' as const } }))
    },
  }
  const waitForDelivery = (
    predicate: (d: FakeChannelDelivery) => boolean,
    timeoutMs = 20_000,
  ): Promise<FakeChannelDelivery> => {
    const existing = deliveries.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timed out waiting for ${id} delivery`)), timeoutMs)
      waiters.push({
        predicate,
        resolve: (val) => {
          clearTimeout(timer)
          res(val)
        },
      })
    })
  }
  return { transport, deliveries, waitForDelivery }
}

/**
 * Executes a `resolveRequest` command against a provider and requires correlated terminal
 * `command.settled` confirmation before returning `'completed'`.
 *
 * Rejected receipts return `fail(...)`; `'in-doubt'` receipts, non-completed settlements, or
 * settlement timeouts return `ok({ state: 'in-doubt', receipt })` (never falsely `'completed'`).
 */
export async function resolveWithCorrelatedSettlement(
  provider: {
    subscribe(listener: (ev: RuntimeEventV1) => void): () => void
    execute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<ProviderExecuteReceipt>
  },
  input: {
    readonly sessionRef: SessionRef
    readonly requestId: RequestId
    readonly nativeRequestId: string
    readonly actionDigest: string
    readonly generation: number
    readonly decision: { readonly action: 'approve' | 'deny' | 'answer'; readonly answer?: string; readonly reason?: string }
  },
  timeoutMs = 30_000,
): Promise<ResultV1<{ readonly state: 'completed' | 'in-doubt'; readonly receipt: ProviderExecuteReceipt }>> {
  let resolveSettled!: (ev: Extract<RuntimeEventV1, { kind: 'command.settled' }> | null) => void
  const settledPromise = new Promise<Extract<RuntimeEventV1, { kind: 'command.settled' }> | null>((r) => {
    resolveSettled = r
  })
  const timer = setTimeout(() => {
    unsub()
    resolveSettled(null)
  }, timeoutMs)
  const unsub = provider.subscribe((ev) => {
    if (ev.kind === 'command.settled' && ev.requestId === input.requestId) {
      clearTimeout(timer)
      unsub()
      resolveSettled(ev)
    }
  })

  try {
    const receipt = await provider.execute(input.sessionRef, {
      kind: 'resolveRequest',
      requestId: input.requestId,
      nativeRequestId: input.nativeRequestId,
      actionDigest: input.actionDigest,
      generation: input.generation,
      decision: input.decision,
    })
    if (receipt.status === 'rejected') {
      clearTimeout(timer)
      unsub()
      return fail(receipt.error ?? conductableError('CONFLICT', 'Provider rejected resolveRequest'))
    }
    if (receipt.status === 'in-doubt') {
      clearTimeout(timer)
      unsub()
      return ok({ state: 'in-doubt', receipt })
    }
    const settled = await settledPromise
    if (!settled) {
      return ok({ state: 'in-doubt', receipt })
    }
    if (settled.outcome === 'failed') {
      return fail(settled.error ?? conductableError('CONFLICT', 'Provider resolveRequest settled as failed'))
    }
    return ok({ state: settled.outcome === 'completed' ? 'completed' : 'in-doubt', receipt })
  } catch (err) {
    clearTimeout(timer)
    unsub()
    return fail(conductableError('UNAVAILABLE', err instanceof Error ? err.message : String(err)))
  }
}

/**
 * Strictly asserts that a bridge apply result reached `'applied'` (or `'replayed'` of an already
 * applied decision) and rejects `'in-doubt'`, `'ignored'`, or error outcomes.
 */
export function assertStrictBridgeApplied(
  result: ResultV1<{ readonly kind: string }>,
  label: string,
): void {
  if (!result.ok) {
    throw new Error(`${label} failed: ${result.error.code} ${result.error.message}`)
  }
  if (result.value.kind !== 'applied' && result.value.kind !== 'replayed') {
    throw new Error(`${label} did not settle as applied: got kind=${result.value.kind}`)
  }
}

function parseDecisionFields(text: string): {
  readonly decisionId: DecisionId
  readonly revision: number
  readonly stage: number
  readonly actionDigest: string
} | null {
  const field = (key: string): string | undefined => {
    const m = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(text)
    return m?.[1]
  }
  const decisionId = field('decisionId')
  const revisionRaw = field('revision')
  const stageRaw = field('stage')
  const actionDigest = field('actionDigest')
  if (!decisionId || !revisionRaw || !stageRaw || !actionDigest) return null
  const revision = Number(revisionRaw)
  const stage = Number(stageRaw)
  if (!Number.isInteger(revision) || !Number.isInteger(stage)) return null
  return { decisionId: decisionId as DecisionId, revision, stage, actionDigest }
}

/** Parses and asserts an exact conductor wake message from a participant's durable inbox. */
export function parseConductorInboxWake(
  inboxItems: readonly InboxEntryV1[],
  expected: { readonly to: ParticipantId; readonly decisionId: DecisionId; readonly stage: number; readonly revision: number },
): ParsedDecisionTuple {
  for (const item of inboxItems) {
    const part = item.message.content[0]
    if (!part || part.kind !== 'text') continue
    const fields = parseDecisionFields(part.text)
    if (!fields) continue
    if (
      item.message.to === expected.to &&
      fields.decisionId === expected.decisionId &&
      fields.stage === expected.stage &&
      fields.revision === expected.revision
    ) {
      return { to: item.message.to, ...fields }
    }
  }
  throw new Error(
    `Missing conductor inbox wake for to=${expected.to} decisionId=${expected.decisionId} stage=${expected.stage} rev=${expected.revision}`,
  )
}

/** Parses and asserts an exact human channel delivery (accountId, wake flag, recipient, full tuple). */
export function parseHumanChannelDelivery(
  delivery: FakeChannelDelivery,
  expected: {
    readonly accountId: string
    readonly to: ParticipantId
    readonly decisionId: DecisionId
    readonly stage: number
    readonly revision: number
  },
): ParsedDecisionTuple {
  if (delivery.address.accountId !== expected.accountId || delivery.outbound.wake !== true) {
    throw new Error(
      `Unexpected human channel address/wake: expected accountId=${expected.accountId} wake=true, got ${JSON.stringify(delivery.address)}`,
    )
  }
  for (const member of delivery.outbound.members) {
    const part = member.message.content[0]
    if (!part || part.kind !== 'text') continue
    const fields = parseDecisionFields(part.text)
    if (!fields) continue
    if (
      member.message.to === expected.to &&
      fields.decisionId === expected.decisionId &&
      fields.stage === expected.stage &&
      fields.revision === expected.revision
    ) {
      return { to: member.message.to, ...fields }
    }
  }
  throw new Error(`Human channel delivery missing expected decision tuple for ${expected.decisionId}`)
}

/**
 * Drives a 2-level nested conductor escalation strictly from delivered inbox wakes (`p_lead` ->
 * `p_director` -> intended human channel), returning the parsed human delivery tuple so the caller
 * responds strictly using the delivered `(decisionId, revision, actionDigest)`.
 */
export async function driveNestedConductorEscalation(params: {
  readonly decisionId: DecisionId
  readonly scopeId: ScopeId
  readonly requestPrefix: string
  readonly conductor: ConductorRuntimeHandle
  readonly leadBound: BoundClientV1
  readonly dirBound: BoundClientV1
  readonly leadCoord: CoordinationClientV1
  readonly dirCoord: CoordinationClientV1
  readonly expectedHuman: ParticipantId
  readonly expectedAccountId: string
  readonly channel: FakeChannelHandle
}): Promise<ParsedDecisionTuple> {
  await params.conductor.whenIdle()
  const leadInbox = await params.leadBound.messaging.query('inbox', { scopeId: params.scopeId })
  if (!leadInbox.ok) throw new Error(`lead inbox query failed: ${leadInbox.error.code}`)
  const wakeLead = parseConductorInboxWake(leadInbox.value.items, {
    to: 'p_lead' as ParticipantId,
    decisionId: params.decisionId,
    stage: 0,
    revision: 0,
  })
  const esc1 = await params.leadCoord.command('escalateDecision', {
    requestId: asRequestId(`${params.requestPrefix}-esc1`),
    decisionId: wakeLead.decisionId,
    revision: asRevision(wakeLead.revision),
    reason: 'escalate stage 0 -> stage 1',
  })
  if (!esc1.ok) throw new Error(`stage 0 -> 1 escalation failed: ${esc1.error.code} ${esc1.error.message}`)
  if (esc1.value.decision.id !== params.decisionId) {
    throw new Error('DecisionId changed on stage 0 -> 1 escalation')
  }

  await params.conductor.whenIdle()
  const dirInbox = await params.dirBound.messaging.query('inbox', { scopeId: params.scopeId })
  if (!dirInbox.ok) throw new Error(`director inbox query failed: ${dirInbox.error.code}`)
  const wakeDir = parseConductorInboxWake(dirInbox.value.items, {
    to: 'p_director' as ParticipantId,
    decisionId: params.decisionId,
    stage: 1,
    revision: 1,
  })
  const esc2 = await params.dirCoord.command('escalateDecision', {
    requestId: asRequestId(`${params.requestPrefix}-esc2`),
    decisionId: wakeDir.decisionId,
    revision: asRevision(wakeDir.revision),
    reason: 'escalate stage 1 -> human stage 2',
  })
  if (!esc2.ok) throw new Error(`stage 1 -> 2 escalation failed: ${esc2.error.code} ${esc2.error.message}`)
  if (esc2.value.decision.id !== params.decisionId) {
    throw new Error('DecisionId changed on stage 1 -> 2 escalation')
  }

  const delivery = await params.channel.waitForDelivery(
    (d) =>
      d.address.accountId === params.expectedAccountId &&
      d.outbound.members.some(
        (m) => m.message.content[0]?.kind === 'text' && m.message.content[0].text.includes(params.decisionId),
      ),
  )
  return parseHumanChannelDelivery(delivery, {
    accountId: params.expectedAccountId,
    to: params.expectedHuman,
    decisionId: params.decisionId,
    stage: 2,
    revision: 2,
  })
}

/**
 * Verifies that a plain-text `"APPROVE <decisionId>"` message is ACTUALLY delivered to the
 * recipient's durable inbox and observed there while leaving the Decision pending with zero applies.
 */
export async function verifyPlainTextApprovalBlocked(params: {
  readonly senderBound: BoundClientV1
  readonly recipientBound: BoundClientV1
  readonly recipientId: ParticipantId
  readonly workerCoord: CoordinationClientV1
  readonly scopeId: ScopeId
  readonly decisionId: DecisionId
  readonly getAppliedCount: () => number
}): Promise<boolean> {
  const expectedText = `APPROVE ${params.decisionId}`
  const sent = await params.senderBound.messaging.command('send', {
    requestId: asRequestId(`e04-real-plaintext-${params.decisionId}`),
    to: params.recipientId,
    scopeId: params.scopeId,
    kind: 'direct',
    delivery: 'inbox',
    content: [{ kind: 'text', text: expectedText }],
  })
  if (!sent.ok) {
    throw new Error(`Plain-text control send failed: ${sent.error.code} ${sent.error.message}`)
  }
  const inbox = await params.recipientBound.messaging.query('inbox', { scopeId: params.scopeId })
  if (!inbox.ok) {
    throw new Error(`Plain-text control recipient inbox query failed: ${inbox.error.code}`)
  }
  const observed = inbox.value.items.some(
    (item) =>
      item.delivery.id === sent.value.deliveryId &&
      item.message.content[0]?.kind === 'text' &&
      item.message.content[0].text === expectedText,
  )
  if (!observed) {
    throw new Error(`Plain-text control message ${sent.value.deliveryId} was not observed in recipient inbox`)
  }
  const afterPlain = await params.workerCoord.query('getDecision', { decisionId: params.decisionId })
  if (!afterPlain.ok) throw new Error(`getDecision after plain-text failed: ${afterPlain.error.code}`)
  return afterPlain.value.status === 'pending' && afterPlain.value.revision === 2 && params.getAppliedCount() === 0
}

/** Extracts the observed Codex model ID from incoming JSON-RPC `result.model` trace frames. */
export function extractCodexModelFromTraces(
  rawTraces: readonly { readonly dir?: string; readonly frame?: unknown }[],
): string | null {
  let observed: string | null = null
  for (const entry of rawTraces) {
    if (entry.dir !== 'in' || !entry.frame || typeof entry.frame !== 'object') continue
    const result = (entry.frame as Record<string, unknown>)['result']
    if (result && typeof result === 'object') {
      const model = (result as Record<string, unknown>)['model']
      if (typeof model === 'string' && model.trim().length > 0) {
        observed = model.trim()
      }
    }
  }
  return observed
}

/**
 * Wraps a `ClaudeRuntimeTransport` to capture the real SDK `init` event's `model` field per
 * `nativeSessionId` at the transport boundary (without altering yielded events or fabricating IDs).
 */
export function wrapClaudeTransportForModelObservation(inner: ClaudeRuntimeTransport): {
  readonly transport: ClaudeRuntimeTransport
  getObservedModel(nativeSessionId: string): string | null
} {
  const observedBySession = new Map<string, string>()
  const transport: ClaudeRuntimeTransport = {
    startTurn(params) {
      const handle = inner.startTurn(params)
      const wrappedEvents = (async function* () {
        for await (const ev of handle.events) {
          if (
            ev.kind === 'init' &&
            typeof ev.nativeSessionId === 'string' &&
            typeof ev.model === 'string' &&
            ev.model.trim().length > 0
          ) {
            observedBySession.set(ev.nativeSessionId, ev.model.trim())
          }
          yield ev
        }
      })()
      return {
        events: wrappedEvents,
        interrupt: () => handle.interrupt(),
        close: () => handle.close(),
      }
    },
    ...(inner.discoverPersisted ? { discoverPersisted: inner.discoverPersisted.bind(inner) } : {}),
    ...(inner.persistPendingSession ? { persistPendingSession: inner.persistPendingSession.bind(inner) } : {}),
    ...(inner.clearPendingSession ? { clearPendingSession: inner.clearPendingSession.bind(inner) } : {}),
    listHistory: inner.listHistory.bind(inner),
  }
  return {
    transport,
    getObservedModel(nativeSessionId: string): string | null {
      return observedBySession.get(nativeSessionId) ?? null
    },
  }
}

/**
 * Registers a pre-send waiter for `command.settled` correlated strictly to `(sendRequestId, nativeSessionId)`.
 *
 * Ignores unrelated settlements (such as `resolveRequest` settlements), buffers early settlements
 * arriving before `await promise`, and rejects on any non-`'completed'` outcome (`failed`, `in-doubt`, etc.).
 */
export function createCorrelatedSendSettlementWaiter(
  subscribe: (listener: (ev: RuntimeEventV1) => void) => () => void,
  opts: {
    readonly nativeSessionId: string
    readonly sendRequestId: string
    readonly timeoutMs?: number
  },
): { readonly promise: Promise<void>; cancel(): void } {
  let done = false
  let resolvePromise!: () => void
  let rejectPromise!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolvePromise = res
    rejectPromise = rej
  })
  // Prevent unhandled-rejection warnings if an early failure arrives before the caller awaits `promise`.
  promise.catch(() => undefined)

  const cleanup = () => {
    clearTimeout(timer)
    unsub()
  }
  const timer = setTimeout(() => {
    if (done) return
    done = true
    unsub()
    rejectPromise(new Error(`Timed out waiting for command.settled requestId=${opts.sendRequestId}`))
  }, opts.timeoutMs ?? 60_000)

  const unsub = subscribe((ev) => {
    if (done) return
    if (ev.kind !== 'command.settled') return
    if (ev.requestId !== opts.sendRequestId) return
    if (ev.sessionRef?.nativeId !== opts.nativeSessionId) return
    done = true
    cleanup()
    if (ev.outcome === 'completed') {
      resolvePromise()
    } else {
      rejectPromise(
        new Error(
          `Send command ${opts.sendRequestId} settled with non-completed outcome=${ev.outcome}`,
        ),
      )
    }
  })

  return {
    promise,
    cancel() {
      if (done) return
      done = true
      cleanup()
    },
  }
}
