/**
 * @conductable/channel-feishu — DSH (Cordis) plugin entry (ADR-0013 Amendment A, R06, D315).
 *
 * Registers `IngressVerifierV1` (`accepts: ['channelIdentity']`) on `conductableAccessV1` and
 * `EndpointTransportV1` (`id: 'feishu'`) on `conductableMessagingV1` when present, wires any
 * configured `FeishuInboundSource` to the runtime with clean disposal, and persists correlations
 * and cursors in a profile-scoped SQLite store (ADR-0005).
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessServiceV1,
  type BoundClientV1,
  type IngressId,
} from '@conductable/api-v1/access'
import type { Disposer, ResultV1 } from '@conductable/api-v1/common'
import { MESSAGING_SERVICE_KEY, type MessagingRegistryV1 } from '@conductable/api-v1/messaging'
import type { ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import { FeishuAssertionStore, type FeishuAssertionStoreOptions } from './assertions.js'
import {
  FEISHU_DOMAIN_BASE_URLS,
  FakeFeishuApiClient,
  createFeishuHttpClient,
  resolveFeishuBaseUrl,
  type FakeFeishuSentMessage,
  type FeishuApiClient,
  type FeishuDomain,
  type FeishuHttpClientOptions,
  type FeishuSendMessageRequest,
  type FeishuSendMessageResult,
} from './client.js'
import {
  FeishuNonceCache,
  constantTimeStringEqual,
  decryptFeishuPayload,
  encryptFeishuPayloadForTest,
  signFeishuWebhookForTest,
  verifyFeishuWebhookSignature,
  type FeishuSignatureVerificationInput,
  type FeishuSignatureVerificationResult,
} from './crypto.js'
import {
  FEISHU_CHAT_ID_RE,
  FEISHU_MESSAGE_ID_RE,
  FEISHU_OPEN_ID_RE,
  buildFeishuEndpointRef,
  parseFeishuAccountId,
  parseFeishuEndpointRef,
  type ParsedFeishuAccountId,
  type ParsedFeishuEndpointRef,
} from './endpoint-ref.js'
import {
  createFeishuWebSocketInboundSource,
  decodeFeishuPbbp2Frame,
  encodeFeishuPbbp2Frame,
  type FeishuWebSocketInboundOptions,
} from './inbound.js'
import { containsFeishuSecret, redactFeishuSecrets } from './redact.js'
import {
  FakeFeishuInboundSource,
  createFeishuChannelRuntime,
  type FeishuCardActionValue,
  type FeishuChannelRuntime,
  type FeishuChannelRuntimeOptions,
  type FeishuDecisionCallbackInput,
  type FeishuHttpWebhookInput,
  type FeishuInboundEvent,
  type FeishuInboundHandlers,
  type FeishuInboundOutcome,
  type FeishuInboundSource,
  type FeishuIntakeMode,
  type FeishuSender,
} from './runtime.js'
import {
  FeishuChannelStore,
  resolveFeishuDbPath,
  type FeishuOutboundCorrelationRow,
  type FeishuProfilePathContext,
} from './store.js'
import { createFeishuTransport, type FeishuTransportDependencies } from './transport.js'
import {
  parseCardActionValue,
  parseDecryptedFeishuWebhookPayload,
  verifyAndParseFeishuWebhook,
  type FeishuWebhookParseResult,
  type FeishuWebhookVerificationContext,
} from './webhook.js'

/** Cordis plugin name. */
export const name = 'conductable-channel-feishu'

/** Optional Conductable v1 service injections (fail-closed when absent). */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [MESSAGING_SERVICE_KEY]: { required: false },
} as const

/** Optional configuration for activating `@conductable/channel-feishu` as a Cordis plugin. */
export interface FeishuPluginConfig {
  readonly appId?: string
  readonly domain?: FeishuDomain
  readonly mode?: FeishuIntakeMode
  readonly dbPath?: string
  readonly apiClient?: FeishuApiClient
  /** Optional inbound event source wired through `apply()` and torn down on plugin dispose. */
  readonly inboundSource?: FeishuInboundSource
  readonly appSecret?: string
  readonly encryptKey?: string
  readonly verificationToken?: string
  readonly retryDelayMs?: number
  readonly ingressId?: IngressId
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly fetchImpl?: typeof fetch
  readonly wsImpl?: typeof WebSocket
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: FeishuDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
  readonly onStatus?: (status: FeishuPluginStatus) => void
}

/** Loud availability status emitted by `@conductable/channel-feishu` (D326 PI-01). */
export interface FeishuPluginStatus {
  readonly status: 'ACTIVE' | 'UNAVAILABLE'
  readonly missingDependencies: readonly string[]
  readonly inboundActive: boolean
}

export {
  FEISHU_CHAT_ID_RE,
  FEISHU_DOMAIN_BASE_URLS,
  FEISHU_MESSAGE_ID_RE,
  FEISHU_OPEN_ID_RE,
  FakeFeishuApiClient,
  FakeFeishuInboundSource,
  FeishuAssertionStore,
  FeishuChannelStore,
  FeishuNonceCache,
  buildFeishuEndpointRef,
  constantTimeStringEqual,
  containsFeishuSecret,
  createFeishuChannelRuntime,
  createFeishuHttpClient,
  createFeishuTransport,
  createFeishuWebSocketInboundSource,
  decodeFeishuPbbp2Frame,
  decryptFeishuPayload,
  encodeFeishuPbbp2Frame,
  encryptFeishuPayloadForTest,
  parseCardActionValue,
  parseDecryptedFeishuWebhookPayload,
  parseFeishuAccountId,
  parseFeishuEndpointRef,
  redactFeishuSecrets,
  resolveFeishuBaseUrl,
  resolveFeishuDbPath,
  signFeishuWebhookForTest,
  verifyAndParseFeishuWebhook,
  verifyFeishuWebhookSignature,
  type FakeFeishuSentMessage,
  type FeishuApiClient,
  type FeishuAssertionStoreOptions,
  type FeishuCardActionValue,
  type FeishuChannelRuntime,
  type FeishuChannelRuntimeOptions,
  type FeishuDecisionCallbackInput,
  type FeishuDomain,
  type FeishuHttpClientOptions,
  type FeishuHttpWebhookInput,
  type FeishuInboundEvent,
  type FeishuInboundHandlers,
  type FeishuInboundOutcome,
  type FeishuInboundSource,
  type FeishuIntakeMode,
  type FeishuOutboundCorrelationRow,
  type FeishuProfilePathContext,
  type FeishuSendMessageRequest,
  type FeishuSendMessageResult,
  type FeishuSender,
  type FeishuSignatureVerificationInput,
  type FeishuSignatureVerificationResult,
  type FeishuTransportDependencies,
  type FeishuWebhookParseResult,
  type FeishuWebhookVerificationContext,
  type FeishuWebSocketInboundOptions,
  type ParsedFeishuAccountId,
  type ParsedFeishuEndpointRef,
}

/** Activate `@conductable/channel-feishu`, resolving services via `ctx.inject` with reload re-wiring. */
export function apply(ctx: Context, config?: FeishuPluginConfig): void {
  const dbPath = resolveFeishuDbPath(ctx as unknown as FeishuProfilePathContext, config?.dbPath)
  const appId = config?.appId ?? 'cli_unconfigured'
  const apiClient =
    config?.apiClient ??
    (config?.appSecret
      ? createFeishuHttpClient({
          appId,
          appSecret: config.appSecret,
          ...(config.domain !== undefined ? { domain: config.domain } : {}),
          ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
          extraSecretsForRedaction: [
            ...(config.verificationToken ? [config.verificationToken] : []),
            ...(config.encryptKey ? [config.encryptKey] : []),
          ],
        })
      : {
          async sendMessage() {
            return { kind: 'server_error' as const, status: 503, message: 'feishu appSecret not configured' }
          },
        })

  const runtime = createFeishuChannelRuntime({
    appId,
    dbPath,
    apiClient,
    ...(config?.mode !== undefined ? { mode: config.mode } : {}),
    ...(config?.ingressId !== undefined ? { ingressId: config.ingressId } : {}),
    ...(config?.encryptKey !== undefined ? { encryptKey: config.encryptKey } : {}),
    ...(config?.verificationToken !== undefined ? { verificationToken: config.verificationToken } : {}),
    ...(config?.appSecret !== undefined ? { appSecretForRedaction: config.appSecret } : {}),
    ...(config?.defaultTargetParticipantId !== undefined
      ? { defaultTargetParticipantId: config.defaultTargetParticipantId }
      : {}),
    ...(config?.defaultScopeId !== undefined ? { defaultScopeId: config.defaultScopeId } : {}),
    ...(config?.onDecisionCallback !== undefined ? { onDecisionCallback: config.onDecisionCallback } : {}),
  })

  let hasAccess = false
  let hasMessaging = false
  let inboundActive = false
  const logWarn = (msg: string) => {
    const logger = (ctx as unknown as { logger?: { warn?: (m: string) => void } }).logger
    if (typeof logger?.warn === 'function') logger.warn(msg)
    else console.warn(`[${name}] ${msg}`)
  }
  const emitStatus = () => {
    const missing: string[] = []
    if (!hasAccess) missing.push(ACCESS_SERVICE_KEY)
    if (!hasMessaging) missing.push(MESSAGING_SERVICE_KEY)
    if (!inboundActive) missing.push('appId+appSecret/inboundSource')
    const status: FeishuPluginStatus = {
      status: missing.length === 0 ? 'ACTIVE' : 'UNAVAILABLE',
      missingDependencies: missing,
      inboundActive,
    }
    config?.onStatus?.(status)
    if (status.status === 'UNAVAILABLE') {
      logWarn(`UNAVAILABLE: missing dependency/config (${missing.join(', ')})`)
    }
  }

  const bindAccess = (access: AccessServiceV1, scopeCtx: Context) => {
    runtime.setAccess(access)
    const disposeIngress = access.register('ingress', runtime.ingressVerifier)
    hasAccess = true
    emitStatus()
    scopeCtx.effect(() => () => {
      disposeIngress()
      runtime.setAccess(undefined)
      hasAccess = false
      emitStatus()
    })
  }
  const bindMessaging = (messaging: MessagingRegistryV1, scopeCtx: Context) => {
    const disposeTransport = messaging.register('endpoint', runtime.transport)
    hasMessaging = true
    emitStatus()
    scopeCtx.effect(() => () => {
      disposeTransport()
      hasMessaging = false
      emitStatus()
    })
  }

  const fallbackDisposers: Disposer[] = []
  if (typeof ctx.inject === 'function') {
    ctx.inject([ACCESS_SERVICE_KEY], (subCtx) => {
      bindAccess(subCtx.get(ACCESS_SERVICE_KEY) as AccessServiceV1, subCtx)
    })
    ctx.inject([MESSAGING_SERVICE_KEY], (subCtx) => {
      bindMessaging(subCtx.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1, subCtx)
    })
  } else {
    const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
    const messaging = ctx.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1 | undefined
    if (access) {
      runtime.setAccess(access)
      const d = access.register('ingress', runtime.ingressVerifier)
      hasAccess = true
      fallbackDisposers.push(() => { d(); runtime.setAccess(undefined); hasAccess = false })
    }
    if (messaging) {
      const d = messaging.register('endpoint', runtime.transport)
      hasMessaging = true
      fallbackDisposers.push(() => { d(); hasMessaging = false })
    }
  }

  const inboundSource: FeishuInboundSource | undefined =
    config?.inboundSource ??
    (runtime.mode === 'websocket' && config?.appId && config?.appSecret
      ? createFeishuWebSocketInboundSource({
          appId: config.appId,
          appSecret: config.appSecret,
          ...(config.domain !== undefined ? { domain: config.domain } : {}),
          ...(config.retryDelayMs !== undefined ? { retryDelayMs: config.retryDelayMs } : {}),
          ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
          ...(config.wsImpl ? { wsImpl: config.wsImpl } : {}),
          onError: (m) => logWarn(`UNAVAILABLE: ${m}`),
        })
      : undefined)

  let stopInbound: Disposer | void | undefined
  if (inboundSource) {
    stopInbound = inboundSource.start({
      mode: runtime.mode,
      onEvent: (event) => runtime.handleInboundEvent(event),
      onHttpWebhook: (input) => runtime.handleHttpWebhook(input),
    })
    inboundActive = true
  }
  emitStatus()

  ctx.effect(() => () => {
    if (typeof stopInbound === 'function') stopInbound()
    inboundActive = false
    for (const d of fallbackDisposers.toReversed()) d()
    runtime.dispose()
  })
}
