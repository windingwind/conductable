/**
 * Core runtime for `@conductable/channel-feishu` (ADR-0013 Amendment A, owner decision D315).
 *
 * Wires `IngressVerifierV1` (single-use `channelIdentity` assertions scoped to
 * `feishu:<appId>:<openId>`), `EndpointTransportV1` (`id: 'feishu'`, per-member
 * `MemberReceiptV1[]` settlement, `appId` verification before I/O and reconcile, SQLite-backed
 * `(delivery_id, endpoint_ref)` correlation store), WebSocket (default) and mandatory-encrypted
 * HTTP webhook intake, deduplication, unresolved-cursor watermark safety, untrusted text
 * containment, structured interactive card decision callbacks, and 4-secret redaction.
 */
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
import type { EndpointRef, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { FeishuAssertionStore } from './assertions.js'
import type { FeishuApiClient, FeishuSendMessageRequest } from './client.js'
import {
  FeishuNonceCache,
  constantTimeStringEqual,
  decryptFeishuPayload,
  verifyFeishuWebhookSignature,
} from './crypto.js'
import {
  FEISHU_CHAT_ID_RE,
  FEISHU_MESSAGE_ID_RE,
  FEISHU_OPEN_ID_RE,
  buildFeishuEndpointRef,
  parseFeishuAccountId,
} from './endpoint-ref.js'
import { containsFeishuSecret, redactFeishuSecrets } from './redact.js'
import { FeishuChannelStore } from './store.js'

/** Feishu / Lark event intake mode (WebSocket long-connection is the default per ADR-0013 §A.2). */
export type FeishuIntakeMode = 'websocket' | 'http'

/** Minimal verified Feishu sender descriptor. */
export interface FeishuSender {
  readonly openId?: string
  readonly senderType?: 'user' | 'app' | 'bot' | string
}

/** Structured interactive card decision callback payload (no caller-supplied identity). */
export interface FeishuCardActionValue {
  readonly decisionId: string
  readonly revision: number
  readonly actionDigest: string
  readonly action: 'approve' | 'deny' | 'answer'
  readonly answer?: string
  readonly reason?: string
}

/** Inbound Feishu event delivered over WebSocket long-connection or decrypted HTTP webhook. */
export type FeishuInboundEvent =
  | {
      readonly kind: 'im.message.receive_v1'
      readonly eventId: string
      readonly sequence?: number
      readonly chatId?: string
      readonly chatType?: 'p2p' | 'group' | string
      readonly messageType?: 'text' | 'post' | string
      readonly sender?: FeishuSender
      readonly content: string
    }
  | {
      readonly kind: 'card.action.trigger'
      readonly eventId: string
      readonly sequence?: number
      readonly chatId?: string
      readonly operatorOpenId?: string
      readonly actionValue: FeishuCardActionValue
    }

/** Raw HTTP webhook delivery passed to `FeishuChannelRuntime.handleHttpWebhook`. */
export interface FeishuHttpWebhookInput {
  readonly timestamp: string
  readonly nonce: string
  readonly signatureHex: string
  readonly rawBody: string
  readonly sequence?: number
}

/** Structured decision response forwarded to `onDecisionCallback` (caller identity comes from `client`). */
export interface FeishuDecisionCallbackInput {
  readonly requestId: string
  readonly decisionId: string
  readonly revision: number
  readonly actionDigest: string
  readonly action: 'approve' | 'deny' | 'answer'
  readonly answer?: string
  readonly reason?: string
}

/** Outcome returned by `handleInboundEvent` and `handleHttpWebhook`. */
export type FeishuInboundOutcome =
  | { readonly kind: 'dispatched'; readonly requestId: string }
  | { readonly kind: 'duplicate'; readonly eventId: string }
  | {
      readonly kind: 'rejected'
      readonly code: ConductableErrorCode
      readonly externalNotice: string
      readonly message: string
    }

/** Options for creating a `FeishuChannelRuntime`. */
export interface FeishuChannelRuntimeOptions {
  readonly appId: string
  readonly dbPath: string
  readonly apiClient: FeishuApiClient
  readonly access?: AccessServiceV1
  readonly ingressId?: IngressId
  /** Event intake mode: `'websocket'` (default) or `'http'` (requires both `encryptKey` and `verificationToken`). */
  readonly mode?: FeishuIntakeMode
  /** Mandatory in `'http'` mode; also registered for secret redaction. */
  readonly encryptKey?: string
  /** Mandatory in `'http'` mode; also registered for secret redaction. */
  readonly verificationToken?: string
  /** Optional `appSecret` registered solely for redaction scrubbing in errors/receipts/SQLite. */
  readonly appSecretForRedaction?: string
  /** Maximum allowed HTTP webhook timestamp skew in seconds (defaults to 300 = ±5 minutes). */
  readonly maxTimestampSkewSeconds?: number
  /** Maximum bounded nonce cache entries for HTTP webhook replay protection (defaults to 10_000). */
  readonly maxNonceCacheEntries?: number
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: FeishuDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
  readonly clock?: () => number
  readonly assertionTtlMs?: number
}

/** Running `@conductable/channel-feishu` runtime handle. */
export interface FeishuChannelRuntime {
  readonly ingressId: IngressId
  readonly mode: FeishuIntakeMode
  readonly ingressVerifier: IngressVerifierV1
  readonly transport: EndpointTransportV1
  handleInboundEvent(event: FeishuInboundEvent): Promise<FeishuInboundOutcome>
  handleHttpWebhook(input: FeishuHttpWebhookInput): Promise<FeishuInboundOutcome>
  getLastSequence(): number | undefined
  dispose(): void
}

const GENERIC_AUTH_REFUSAL = 'Access denied.'
const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300
const CURSOR_KEY = 'last_sequence'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extractTextFromFeishuContent(content: string, messageType?: string): string {
  if (messageType === 'text' || content.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(content)
      if (isRecord(parsed) && typeof parsed['text'] === 'string') {
        return parsed['text']
      }
    } catch {
      // Fall through to raw string as untrusted text.
    }
  }
  return content
}

function parseCardActionValue(raw: unknown): FeishuCardActionValue | undefined {
  if (!isRecord(raw)) return undefined
  const decisionId = raw['decisionId']
  const revision = raw['revision']
  const actionDigest = raw['actionDigest']
  const action = raw['action']
  if (typeof decisionId !== 'string' || decisionId.trim().length === 0) return undefined
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return undefined
  if (typeof actionDigest !== 'string' || actionDigest.trim().length === 0) return undefined
  if (action !== 'approve' && action !== 'deny' && action !== 'answer') return undefined
  const answer = typeof raw['answer'] === 'string' ? raw['answer'] : undefined
  const reason = typeof raw['reason'] === 'string' ? raw['reason'] : undefined
  return {
    decisionId,
    revision,
    actionDigest,
    action,
    ...(answer !== undefined ? { answer } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

function parseDecryptedFeishuWebhookPayload(
  decryptedJson: string,
  expectedVerificationToken: string,
  sequence?: number,
): { readonly ok: true; readonly event: FeishuInboundEvent } | { readonly ok: false; readonly reason: string } {
  let payload: unknown
  try {
    payload = JSON.parse(decryptedJson)
  } catch {
    return { ok: false, reason: 'decrypted Feishu webhook body is not valid JSON' }
  }
  if (!isRecord(payload)) {
    return { ok: false, reason: 'decrypted Feishu webhook body must be an object' }
  }

  const header = isRecord(payload['header']) ? payload['header'] : undefined
  const token =
    typeof header?.['token'] === 'string'
      ? header['token']
      : typeof payload['token'] === 'string'
        ? payload['token']
        : ''
  if (!constantTimeStringEqual(token, expectedVerificationToken)) {
    return { ok: false, reason: 'Feishu webhook Verification Token mismatch' }
  }

  const eventType = typeof header?.['event_type'] === 'string' ? header['event_type'] : ''
  const eventId = typeof header?.['event_id'] === 'string' ? header['event_id'] : ''
  const eventObj = isRecord(payload['event']) ? payload['event'] : undefined
  if (!eventId || !eventObj) {
    return { ok: false, reason: 'Feishu webhook payload missing header.event_id or event object' }
  }

  if (eventType === 'im.message.receive_v1') {
    const senderObj = isRecord(eventObj['sender']) ? eventObj['sender'] : undefined
    const senderIdObj = isRecord(senderObj?.['sender_id']) ? senderObj['sender_id'] : undefined
    const openId = typeof senderIdObj?.['open_id'] === 'string' ? senderIdObj['open_id'] : undefined
    const senderType = typeof senderObj?.['sender_type'] === 'string' ? senderObj['sender_type'] : undefined
    const msgObj = isRecord(eventObj['message']) ? eventObj['message'] : undefined
    const chatId = typeof msgObj?.['chat_id'] === 'string' ? msgObj['chat_id'] : undefined
    const chatType = typeof msgObj?.['chat_type'] === 'string' ? msgObj['chat_type'] : undefined
    const messageType = typeof msgObj?.['message_type'] === 'string' ? msgObj['message_type'] : undefined
    const content = typeof msgObj?.['content'] === 'string' ? msgObj['content'] : ''
    return {
      ok: true,
      event: {
        kind: 'im.message.receive_v1',
        eventId,
        ...(sequence !== undefined ? { sequence } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
        ...(chatType !== undefined ? { chatType } : {}),
        ...(messageType !== undefined ? { messageType } : {}),
        sender: {
          ...(openId !== undefined ? { openId } : {}),
          ...(senderType !== undefined ? { senderType } : {}),
        },
        content,
      },
    }
  }

  if (eventType === 'card.action.trigger') {
    const operatorObj = isRecord(eventObj['operator']) ? eventObj['operator'] : undefined
    const operatorOpenId = typeof operatorObj?.['open_id'] === 'string' ? operatorObj['open_id'] : undefined
    const contextObj = isRecord(eventObj['context']) ? eventObj['context'] : undefined
    const chatId = typeof contextObj?.['open_chat_id'] === 'string' ? contextObj['open_chat_id'] : undefined
    const actionObj = isRecord(eventObj['action']) ? eventObj['action'] : undefined
    const actionValue = parseCardActionValue(actionObj?.['value'])
    if (!actionValue) {
      return { ok: false, reason: 'Feishu card.action.trigger missing valid structured action.value' }
    }
    return {
      ok: true,
      event: {
        kind: 'card.action.trigger',
        eventId,
        ...(sequence !== undefined ? { sequence } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
        ...(operatorOpenId !== undefined ? { operatorOpenId } : {}),
        actionValue,
      },
    }
  }

  return { ok: false, reason: `unsupported Feishu event_type: ${eventType || '(missing)'}` }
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
        return {
          msgType: 'interactive',
          content: JSON.stringify(part.value['card']),
        }
      }
      if (requestedType === 'post') {
        const title = typeof part.value['title'] === 'string' ? part.value['title'] : ''
        const text = typeof part.value['text'] === 'string' ? part.value['text'] : renderMessageText(message)
        return {
          msgType: 'post',
          content: JSON.stringify({
            zh_cn: {
              title,
              content: [[{ tag: 'text', text }]],
            },
          }),
        }
      }
    }
  }
  return {
    msgType: 'text',
    content: JSON.stringify({ text: renderMessageText(message) }),
  }
}

/** Create a `@conductable/channel-feishu` runtime with ingress verifier, transport, and SQLite store. */
export function createFeishuChannelRuntime(options: FeishuChannelRuntimeOptions): FeishuChannelRuntime {
  const mode: FeishuIntakeMode = options.mode ?? 'websocket'
  if (mode === 'http') {
    if (!options.encryptKey || !options.verificationToken) {
      throw conductableError(
        'INVALID',
        'Feishu HTTP webhook mode requires both encryptKey and verificationToken (ADR-0013 §A.2)',
      )
    }
  }

  const clock = options.clock ?? (() => Date.now())
  const ingressId: IngressId = options.ingressId ?? ('channel-feishu' as IngressId)
  const maxSkewSeconds = options.maxTimestampSkewSeconds ?? DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS
  const store = new FeishuChannelStore(options.dbPath)
  const assertions = new FeishuAssertionStore({
    appId: options.appId,
    clock,
    ...(options.assertionTtlMs !== undefined ? { ttlMs: options.assertionTtlMs } : {}),
  })
  const nonceCache = new FeishuNonceCache({
    ttlSeconds: maxSkewSeconds,
    ...(options.maxNonceCacheEntries !== undefined ? { maxEntries: options.maxNonceCacheEntries } : {}),
  })
  const inFlight = new Set<string>()
  let disposed = false

  const activeSecrets = (): string[] => {
    const list: string[] = []
    if (options.appSecretForRedaction) list.push(options.appSecretForRedaction)
    if (options.verificationToken) list.push(options.verificationToken)
    if (options.encryptKey) list.push(options.encryptKey)
    const token = options.apiClient.getActiveTokenForRedaction?.()
    if (token) list.push(token)
    return list
  }

  const scrub = (text: string): string => redactFeishuSecrets(text, activeSecrets())

  async function handleVerifiedEvent(event: FeishuInboundEvent): Promise<FeishuInboundOutcome> {
    if (disposed) {
      return {
        kind: 'rejected',
        code: 'UNAVAILABLE',
        externalNotice: GENERIC_AUTH_REFUSAL,
        message: 'Feishu channel runtime is disposed',
      }
    }

    // 1. Validate author identity & drop bots before auth or dedupe.
    let verifiedOpenId: string | undefined
    if (event.kind === 'im.message.receive_v1') {
      const senderType = event.sender?.senderType
      if (senderType === 'app' || senderType === 'bot') {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'bot-authored Feishu messages are dropped',
        }
      }
      verifiedOpenId = event.sender?.openId
    } else {
      verifiedOpenId = event.operatorOpenId
    }

    if (!verifiedOpenId || !FEISHU_OPEN_ID_RE.test(verifiedOpenId)) {
      return {
        kind: 'rejected',
        code: 'FORBIDDEN',
        externalNotice: GENERIC_AUTH_REFUSAL,
        message: 'Feishu inbound event missing valid ou_* open_id (chat_id/union_id forbidden)',
      }
    }

    // 2. Validate card callback payload before dedupe / cursor persistence.
    if (event.kind === 'card.action.trigger') {
      const val = event.actionValue
      const secrets = activeSecrets()
      if (containsFeishuSecret(val.decisionId, secrets) || containsFeishuSecret(val.actionDigest, secrets)) {
        return {
          kind: 'rejected',
          code: 'INVALID',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'Feishu card callback decisionId or actionDigest rejected (secret detected)',
        }
      }
    }

    // 3. Dedupe check (persisted + in-flight).
    if (store.hasInboundEvent(event.eventId) || inFlight.has(event.eventId)) {
      return { kind: 'duplicate', eventId: event.eventId }
    }

    const cursor = event.sequence !== undefined ? { key: CURSOR_KEY, value: event.sequence } : undefined
    inFlight.add(event.eventId)
    store.recordInboundPending(event.eventId, clock(), cursor)

    try {
      if (!options.access) {
        return {
          kind: 'rejected',
          code: 'UNAVAILABLE',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'conductableAccessV1 service not available',
        }
      }

      const endpointRef = buildFeishuEndpointRef(options.appId, verifiedOpenId)
      const assertion = assertions.mint(endpointRef)
      const authRes = await options.access.authenticate({
        kind: 'channelIdentity',
        ingressId,
        assertion,
      })

      if (!authRes.ok) {
        if (authRes.error.code !== 'UNAVAILABLE') {
          store.clearInboundPending(clock(), cursor)
        }
        return {
          kind: 'rejected',
          code: authRes.error.code,
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: scrub(authRes.error.message),
        }
      }

      const client = authRes.value

      if (event.kind === 'im.message.receive_v1') {
        const requestId = asRequestId(`ch:fs:${event.eventId}`)
        const target = options.defaultTargetParticipantId
        const scopeId = options.defaultScopeId
        if (!target || !scopeId) {
          store.clearInboundPending(clock(), cursor)
          return {
            kind: 'rejected',
            code: 'UNAVAILABLE',
            externalNotice: GENERIC_AUTH_REFUSAL,
            message: 'defaultTargetParticipantId and defaultScopeId are required to dispatch inbound messages',
          }
        }
        const safeText = scrub(extractTextFromFeishuContent(event.content, event.messageType))
        const sendRes = await client.messaging.command('send', {
          requestId,
          to: target,
          scopeId,
          kind: 'direct',
          content: [{ kind: 'text', text: safeText }],
          delivery: 'wake',
        })
        if (!sendRes.ok) {
          if (sendRes.error.code !== 'UNAVAILABLE') {
            store.clearInboundPending(clock(), cursor)
          }
          return {
            kind: 'rejected',
            code: sendRes.error.code,
            externalNotice: GENERIC_AUTH_REFUSAL,
            message: scrub(sendRes.error.message),
          }
        }
        store.recordInboundSuccess(event.eventId, requestId, clock(), cursor)
        return { kind: 'dispatched', requestId }
      }

      // card.action.trigger
      const requestId = asRequestId(`ch:fs:card:${event.eventId}`)
      if (!options.onDecisionCallback) {
        store.clearInboundPending(clock(), cursor)
        return {
          kind: 'rejected',
          code: 'UNAVAILABLE',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'onDecisionCallback is not configured',
        }
      }
      const val = event.actionValue
      const cbInput: FeishuDecisionCallbackInput = {
        requestId,
        decisionId: val.decisionId,
        revision: val.revision,
        actionDigest: val.actionDigest,
        action: val.action,
        ...(val.answer !== undefined ? { answer: scrub(val.answer) } : {}),
        ...(val.reason !== undefined ? { reason: scrub(val.reason) } : {}),
      }
      const cbRes = await options.onDecisionCallback(client, cbInput)
      if (!cbRes.ok) {
        if (cbRes.error.code !== 'UNAVAILABLE') {
          store.clearInboundPending(clock(), cursor)
        }
        return {
          kind: 'rejected',
          code: cbRes.error.code,
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: scrub(cbRes.error.message),
        }
      }
      store.recordInboundSuccess(event.eventId, requestId, clock(), cursor)
      return { kind: 'dispatched', requestId }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        kind: 'rejected',
        code: 'UNAVAILABLE',
        externalNotice: GENERIC_AUTH_REFUSAL,
        message: scrub(msg),
      }
    } finally {
      inFlight.delete(event.eventId)
    }
  }

  const transport: EndpointTransportV1 = {
    id: 'feishu',

    async deliver(address: EndpointAddressV1, outbound: OutboundDeliveryV1): Promise<readonly MemberReceiptV1[]> {
      const parsed = parseFeishuAccountId(address.accountId)
      if (!parsed || parsed.appId !== options.appId) {
        // Zero network I/O on appId mismatch or bare openId (ADR-0013 §A.5).
        return outbound.members.map((member) => ({
          deliveryId: member.deliveryId,
          receipt: {
            kind: 'failed',
            retryable: false,
            errorCode: 'FS_APP_MISMATCH',
          },
        }))
      }

      const endpointRef: EndpointRef = buildFeishuEndpointRef(parsed.appId, parsed.openId)
      const useChat =
        typeof address.conversationId === 'string' && FEISHU_CHAT_ID_RE.test(address.conversationId)
      const receiveIdType: 'chat_id' | 'open_id' = useChat ? 'chat_id' : 'open_id'
      const receiveId = useChat ? (address.conversationId as string) : parsed.openId

      const results: MemberReceiptV1[] = []

      for (const member of outbound.members) {
        const existing = store.getCorrelation(member.deliveryId, endpointRef)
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

        const formatted = formatOutboundMessage(member.message)
        const req: FeishuSendMessageRequest = {
          receiveIdType,
          receiveId,
          msgType: formatted.msgType,
          content: formatted.content,
          uuid: String(member.deliveryId).slice(0, 50),
        }

        const now = clock()
        let receipt: DeliveryReceiptV1
        try {
          const res = await options.apiClient.sendMessage(req)
          if (res.kind === 'ok') {
            if (!FEISHU_MESSAGE_ID_RE.test(res.messageId) || containsFeishuSecret(res.messageId, activeSecrets())) {
              const safeReason = 'Feishu API returned invalid or unsafe message_id'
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
              receipt = { kind: 'in_doubt', reason: safeReason }
            } else {
              store.recordCorrelation({
                deliveryId: member.deliveryId,
                endpointRef,
                externalMessageId: res.messageId,
                status: 'delivered',
                retryable: false,
                errorCode: null,
                reason: null,
                updatedAt: now,
              })
              receipt = { kind: 'delivered', externalReceiptId: res.messageId }
            }
          } else if (res.kind === 'rate_limited') {
            const safeReason = scrub(res.message)
            store.recordCorrelation({
              deliveryId: member.deliveryId,
              endpointRef,
              externalMessageId: null,
              status: 'failed',
              retryable: true,
              errorCode: 'FS_RATE_LIMIT',
              reason: safeReason,
              updatedAt: now,
            })
            receipt = { kind: 'failed', retryable: true, errorCode: 'FS_RATE_LIMIT' }
          } else if (res.kind === 'timeout' || res.kind === 'server_error') {
            const safeReason = scrub(res.message)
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
            receipt = { kind: 'in_doubt', reason: safeReason }
          } else {
            const errorCode =
              res.feishuCode !== undefined ? `FS_${res.feishuCode}` : `FS_HTTP_${res.status}`
            const safeReason = scrub(res.message)
            store.recordCorrelation({
              deliveryId: member.deliveryId,
              endpointRef,
              externalMessageId: null,
              status: 'failed',
              retryable: false,
              errorCode,
              reason: safeReason,
              updatedAt: now,
            })
            receipt = { kind: 'failed', retryable: false, errorCode }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          const safeReason = scrub(msg)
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
          receipt = { kind: 'in_doubt', reason: safeReason }
        }

        results.push({ deliveryId: member.deliveryId, receipt })
      }

      return results
    },

    async reconcile(deliveryId: DeliveryId, address: EndpointAddressV1): Promise<DeliveryReceiptV1> {
      const parsed = parseFeishuAccountId(address.accountId)
      if (!parsed || parsed.appId !== options.appId) {
        return { kind: 'in_doubt', reason: 'feishu appId mismatch' }
      }
      const endpointRef = buildFeishuEndpointRef(parsed.appId, parsed.openId)
      const row = store.getCorrelation(deliveryId, endpointRef)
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
      return {
        kind: 'in_doubt',
        reason: row.reason ?? 'delivery outcome in doubt',
      }
    },
  }

  return {
    ingressId,
    mode,
    ingressVerifier: assertions.createVerifier(ingressId),
    transport,

    async handleInboundEvent(event: FeishuInboundEvent): Promise<FeishuInboundOutcome> {
      if (mode === 'http') {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'Feishu HTTP webhook mode requires handleHttpWebhook() with encrypted signed payload',
        }
      }
      return handleVerifiedEvent(event)
    },

    async handleHttpWebhook(input: FeishuHttpWebhookInput): Promise<FeishuInboundOutcome> {
      if (!options.encryptKey || !options.verificationToken) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'Feishu HTTP webhook requires configured encryptKey and verificationToken',
        }
      }

      // 1. Mandatory encrypted envelope check before signature/decrypt.
      let envelope: unknown
      try {
        envelope = JSON.parse(input.rawBody)
      } catch {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'Feishu HTTP webhook body is not valid JSON',
        }
      }
      if (!isRecord(envelope) || typeof envelope['encrypt'] !== 'string' || envelope['encrypt'].length === 0) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'Feishu HTTP webhook requires encrypted { encrypt } body (ADR-0013 §A.2)',
        }
      }

      // 2. Signature + timestamp freshness verification.
      const sigResult = verifyFeishuWebhookSignature({
        timestamp: input.timestamp,
        nonce: input.nonce,
        encryptKey: options.encryptKey,
        rawBody: input.rawBody,
        signatureHex: input.signatureHex,
        nowMs: clock(),
        maxSkewSeconds,
      })
      if (!sigResult.ok) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: sigResult.reason,
        }
      }

      // 3. Full-window fail-closed nonce replay check.
      const nonceRes = nonceCache.consume(input.nonce, sigResult.timestampSec, clock())
      if (!nonceRes.ok) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message:
            nonceRes.reason === 'replay'
              ? 'Feishu webhook nonce replay detected'
              : 'Feishu webhook nonce cache full (fail closed)',
        }
      }

      // 4. Decrypt AES-256-CBC payload.
      const decrypted = decryptFeishuPayload(envelope['encrypt'], options.encryptKey)
      if (!decrypted) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'Feishu webhook payload decryption failed',
        }
      }

      // 5. Verify Verification Token and extract event exclusively from decrypted body.
      const parsedEvent = parseDecryptedFeishuWebhookPayload(
        decrypted,
        options.verificationToken,
        input.sequence,
      )
      if (!parsedEvent.ok) {
        return {
          kind: 'rejected',
          code: 'FORBIDDEN',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: parsedEvent.reason,
        }
      }

      return handleVerifiedEvent(parsedEvent.event)
    },

    getLastSequence(): number | undefined {
      const val = store.getCursor(CURSOR_KEY)
      if (val === undefined) return undefined
      const num = Number(val)
      return Number.isSafeInteger(num) ? num : undefined
    },

    dispose(): void {
      if (disposed) return
      disposed = true
      assertions.dispose()
      nonceCache.clear()
      options.apiClient.dispose?.()
      store.close()
    },
  }
}
