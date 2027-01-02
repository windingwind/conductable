/**
 * Core runtime for `@conductable/channel-feishu` (ADR-0013 Amendment A, owner decision D315).
 *
 * Wires `IngressVerifierV1` (single-use `channelIdentity` assertions scoped to
 * `feishu:<appId>:<openId>`), `EndpointTransportV1` (`id: 'feishu'`), WebSocket (default) and
 * mandatory-encrypted HTTP webhook intake, deduplication, unresolved-cursor watermark safety
 * (preserving both `UNAVAILABLE` and `IN_DOUBT` outcomes), untrusted text containment, structured
 * interactive card decision callbacks, and 4-secret redaction.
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
  type Disposer,
  type ResultV1,
} from '@conductable/api-v1/common'
import type { EndpointTransportV1 } from '@conductable/api-v1/messaging'
import type { OrganizationRegistryV1, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { FeishuAssertionStore } from './assertions.js'
import type { FeishuApiClient } from './client.js'
import { FeishuNonceCache } from './crypto.js'
import { FEISHU_OPEN_ID_RE, buildFeishuEndpointRef } from './endpoint-ref.js'
import {
  GENERIC_PAIRING_DM_ONLY_NOTICE,
  GENERIC_PAIRING_FAILURE_NOTICE,
  GENERIC_PAIRING_SUCCESS_NOTICE,
  PairingRateLimiter,
  parseFeishuPairingCommand,
  scrubFeishuPairingText,
  type PairingRateLimitOptions,
} from './pairing.js'
import { containsFeishuSecret, redactFeishuSecrets } from './redact.js'
import { FeishuChannelStore } from './store.js'
import { createFeishuTransport } from './transport.js'
import { verifyAndParseFeishuWebhook } from './webhook.js'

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
  | { readonly kind: 'paired'; readonly requestId: string; readonly externalNotice: string }
  | { readonly kind: 'duplicate'; readonly eventId: string }
  | {
      readonly kind: 'rejected'
      readonly code: ConductableErrorCode
      readonly externalNotice: string
      readonly message: string
    }

/** Inbound dispatch callbacks supplied by `apply()` to a `FeishuInboundSource`. */
export interface FeishuInboundHandlers {
  readonly mode: FeishuIntakeMode
  onEvent(event: FeishuInboundEvent): Promise<FeishuInboundOutcome>
  onHttpWebhook(input: FeishuHttpWebhookInput): Promise<FeishuInboundOutcome>
}

/**
 * Pluggable inbound event source wired through `apply(ctx, config)` (e.g. a live WebSocket
 * long-connection client, an HTTP webhook listener, or `FakeFeishuInboundSource` in tests).
 */
export interface FeishuInboundSource {
  start(handlers: FeishuInboundHandlers): Disposer | void
}

/** Deterministic in-memory inbound source for exercising the `apply()` plugin boundary in tests. */
export class FakeFeishuInboundSource implements FeishuInboundSource {
  private handlers: FeishuInboundHandlers | undefined
  private stopped = false

  start(handlers: FeishuInboundHandlers): Disposer {
    this.handlers = handlers
    this.stopped = false
    return () => {
      this.stopped = true
      this.handlers = undefined
    }
  }

  isActive(): boolean {
    return this.handlers !== undefined && !this.stopped
  }

  async emitEvent(event: FeishuInboundEvent): Promise<FeishuInboundOutcome> {
    if (!this.handlers) {
      return {
        kind: 'rejected',
        code: 'UNAVAILABLE',
        externalNotice: GENERIC_AUTH_REFUSAL,
        message: 'FakeFeishuInboundSource is not started',
      }
    }
    return this.handlers.onEvent(event)
  }

  async emitHttpWebhook(input: FeishuHttpWebhookInput): Promise<FeishuInboundOutcome> {
    if (!this.handlers) {
      return {
        kind: 'rejected',
        code: 'UNAVAILABLE',
        externalNotice: GENERIC_AUTH_REFUSAL,
        message: 'FakeFeishuInboundSource is not started',
      }
    }
    return this.handlers.onHttpWebhook(input)
  }
}

/** Options for creating a `FeishuChannelRuntime`. */
export interface FeishuChannelRuntimeOptions {
  readonly appId: string
  readonly dbPath: string
  readonly apiClient: FeishuApiClient
  readonly access?: AccessServiceV1
  readonly organization?: OrganizationRegistryV1
  readonly pairingRateLimit?: PairingRateLimitOptions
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
  setOrganization(organization: OrganizationRegistryV1 | undefined): void
  handleInboundEvent(event: FeishuInboundEvent): Promise<FeishuInboundOutcome>
  handleHttpWebhook(input: FeishuHttpWebhookInput): Promise<FeishuInboundOutcome>
  getLastSequence(): number | undefined
  dispose(): void
}

const GENERIC_AUTH_REFUSAL = 'Access denied.'
const DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS = 300
const CURSOR_KEY = 'last_sequence'

function isRetryableOutcome(code: ConductableErrorCode): boolean {
  return code === 'UNAVAILABLE' || code === 'IN_DOUBT'
}

function extractTextFromFeishuContent(content: string, messageType?: string): string {
  if (messageType === 'text' || content.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(content)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const text = (parsed as Record<string, unknown>)['text']
        if (typeof text === 'string') return text
      }
    } catch {
      // Fall through to raw string as untrusted text.
    }
  }
  return content
}

/** Create a `@conductable/channel-feishu` runtime with ingress verifier, transport, and SQLite store. */
export function createFeishuChannelRuntime(options: FeishuChannelRuntimeOptions): FeishuChannelRuntime {
  const mode: FeishuIntakeMode = options.mode ?? 'websocket'
  if (mode === 'http' && (!options.encryptKey || !options.verificationToken)) {
    throw conductableError(
      'INVALID',
      'Feishu HTTP webhook mode requires both encryptKey and verificationToken (ADR-0013 §A.2)',
    )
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
  const ingressVerifier = assertions.createVerifier(ingressId)
  const pairingLimiter = new PairingRateLimiter(clock, options.pairingRateLimit)
  let activeOrganization: OrganizationRegistryV1 | undefined = options.organization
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

    if (store.hasInboundEvent(event.eventId) || inFlight.has(event.eventId)) {
      return { kind: 'duplicate', eventId: event.eventId }
    }

    const cursor = event.sequence !== undefined ? { key: CURSOR_KEY, value: event.sequence } : undefined
    inFlight.add(event.eventId)
    store.recordInboundPending(event.eventId, clock(), cursor)

    try {
      const endpointRef = buildFeishuEndpointRef(options.appId, verifiedOpenId)

      // Handle DM-only owner-issued `/pair <code>` before bound-participant authentication (D325).
      if (event.kind === 'im.message.receive_v1') {
        const rawText = extractTextFromFeishuContent(event.content, event.messageType)
        const pairCmd = parseFeishuPairingCommand(rawText)
        if (pairCmd) {
          const requestId = asRequestId(`ch:fs:${event.eventId}`)
          if (event.chatType !== 'p2p') {
            store.clearInboundPending(clock(), cursor)
            return {
              kind: 'rejected',
              code: 'FORBIDDEN',
              externalNotice: GENERIC_PAIRING_DM_ONLY_NOTICE,
              message: 'pairing is only allowed in a direct message',
            }
          }
          if (!pairingLimiter.consume(endpointRef, event.eventId)) {
            store.clearInboundPending(clock(), cursor)
            return {
              kind: 'rejected',
              code: 'FORBIDDEN',
              externalNotice: GENERIC_PAIRING_FAILURE_NOTICE,
              message: 'pairing rate limit exceeded',
            }
          }
          if (pairCmd.code.length === 0 || /\s/.test(pairCmd.code)) {
            store.clearInboundPending(clock(), cursor)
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
            if (!isRetryableOutcome(redeemRes.error.code)) {
              store.clearInboundPending(clock(), cursor)
            }
            return {
              kind: 'rejected',
              code: redeemRes.error.code,
              externalNotice: GENERIC_PAIRING_FAILURE_NOTICE,
              message: scrubFeishuPairingText(redeemRes.error.message, activeSecrets(), pairCmd.code),
            }
          }
          store.recordInboundSuccess(event.eventId, requestId, clock(), cursor)
          return { kind: 'paired', requestId, externalNotice: GENERIC_PAIRING_SUCCESS_NOTICE }
        }
      }

      if (!options.access) {
        return {
          kind: 'rejected',
          code: 'UNAVAILABLE',
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: 'conductableAccessV1 service not available',
        }
      }

      const assertion = assertions.mint(endpointRef)
      const authRes = await options.access.authenticate({
        kind: 'channelIdentity',
        ingressId,
        assertion,
      })

      if (!authRes.ok) {
        if (!isRetryableOutcome(authRes.error.code)) {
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
          if (!isRetryableOutcome(sendRes.error.code)) {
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

      const requestId = asRequestId(`ch:fs:card:${event.eventId}`)
      if (!options.onDecisionCallback) {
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
        if (!isRetryableOutcome(cbRes.error.code)) {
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

  const transport = createFeishuTransport({
    appId: options.appId,
    apiClient: options.apiClient,
    store,
    clock,
    activeSecrets,
    scrub,
  })

  return {
    ingressId,
    mode,
    ingressVerifier,
    transport,
    setOrganization(next: OrganizationRegistryV1 | undefined): void {
      activeOrganization = next
    },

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
      const parsed = verifyAndParseFeishuWebhook(input, {
        appId: options.appId,
        ...(options.encryptKey !== undefined ? { encryptKey: options.encryptKey } : {}),
        ...(options.verificationToken !== undefined ? { verificationToken: options.verificationToken } : {}),
        maxSkewSeconds,
        nonceCache,
        clock,
      })
      if (!parsed.ok) {
        return {
          kind: 'rejected',
          code: parsed.code,
          externalNotice: GENERIC_AUTH_REFUSAL,
          message: parsed.message,
        }
      }
      return handleVerifiedEvent(parsed.event)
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
      pairingLimiter.clear()
      assertions.dispose()
      nonceCache.clear()
      options.apiClient.dispose?.()
      store.close()
    },
  }
}
