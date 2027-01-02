/**
 * @conductable/channel-telegram — DSH (Cordis) plugin entry (ADR-0013, R06).
 *
 * Registers `IngressVerifierV1` (`accepts: ['channelIdentity']`) on `conductableAccessV1` and
 * `EndpointTransportV1` (`id: 'telegram'`) on `conductableMessagingV1` when present, backed by a
 * profile-scoped SQLite correlation/dedupe store (ADR-0005).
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
import {
  TelegramAssertionStore,
  type TelegramAssertionStoreOptions,
} from './assertions.js'
import {
  FakeTelegramApiClient,
  createTelegramHttpClient,
  type TelegramApiClient,
  type TelegramHttpClientOptions,
  type TelegramSendMessageRequest,
  type TelegramSendMessageResult,
} from './client.js'
import {
  buildTelegramEndpointRef,
  parseTelegramEndpointRef,
  type ParsedTelegramEndpointRef,
} from './endpoint-ref.js'
import {
  createTelegramPollingInboundSource,
  type TelegramInboundSource,
  type TelegramPollingInboundOptions,
} from './inbound.js'
import { redactTelegramSecrets } from './redact.js'
import {
  createTelegramChannelRuntime,
  type TelegramCallbackReferenceInput,
  type TelegramChannelRuntime,
  type TelegramChannelRuntimeOptions,
  type TelegramChat,
  type TelegramDecisionCallbackInput,
  type TelegramInboundCallbackQuery,
  type TelegramInboundMessage,
  type TelegramInboundMeta,
  type TelegramInboundOutcome,
  type TelegramInboundUpdate,
  type TelegramUser,
} from './runtime.js'
import {
  TelegramChannelStore,
  resolveTelegramDbPath,
  type OutboundCorrelationRow,
  type TelegramProfilePathContext,
} from './store.js'

/** Cordis plugin name. */
export const name = 'conductable-channel-telegram'

/** Optional Conductable v1 service injections (fail-closed when absent). */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [MESSAGING_SERVICE_KEY]: { required: false },
} as const

/** Optional configuration for activating `@conductable/channel-telegram` as a Cordis plugin. */
export interface TelegramPluginConfig {
  readonly botId?: string
  readonly dbPath?: string
  readonly apiClient?: TelegramApiClient
  readonly inboundSource?: TelegramInboundSource
  readonly botToken?: string
  readonly webhookSecret?: string
  readonly pollTimeoutSeconds?: number
  readonly retryDelayMs?: number
  readonly ingressId?: IngressId
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly fetchImpl?: typeof fetch
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: TelegramDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
  readonly onStatus?: (status: TelegramPluginStatus) => void
  /** Optional runtime callback hook (test seam for inspecting runtime or registering opaque callback refs). */
  readonly onRuntimeReady?: (runtime: TelegramChannelRuntime) => void
}

/** Loud availability status emitted by `@conductable/channel-telegram` (D326 PI-01). */
export interface TelegramPluginStatus {
  readonly status: 'ACTIVE' | 'UNAVAILABLE'
  readonly missingDependencies: readonly string[]
  readonly inboundActive: boolean
}

export {
  FakeTelegramApiClient,
  TelegramAssertionStore,
  TelegramChannelStore,
  buildTelegramEndpointRef,
  createTelegramChannelRuntime,
  createTelegramHttpClient,
  createTelegramPollingInboundSource,
  parseTelegramEndpointRef,
  redactTelegramSecrets,
  resolveTelegramDbPath,
  type OutboundCorrelationRow,
  type ParsedTelegramEndpointRef,
  type TelegramApiClient,
  type TelegramAssertionStoreOptions,
  type TelegramCallbackReferenceInput,
  type TelegramChannelRuntime,
  type TelegramChannelRuntimeOptions,
  type TelegramChat,
  type TelegramDecisionCallbackInput,
  type TelegramHttpClientOptions,
  type TelegramInboundCallbackQuery,
  type TelegramInboundMessage,
  type TelegramInboundMeta,
  type TelegramInboundOutcome,
  type TelegramInboundSource,
  type TelegramInboundUpdate,
  type TelegramPollingInboundOptions,
  type TelegramProfilePathContext,
  type TelegramSendMessageRequest,
  type TelegramSendMessageResult,
  type TelegramUser,
}

/** Activate `@conductable/channel-telegram`, resolving services via `ctx.inject` with reload re-wiring. */
export function apply(ctx: Context, config?: TelegramPluginConfig): void {
  const dbPath = resolveTelegramDbPath(ctx as unknown as TelegramProfilePathContext, config?.dbPath)
  const botId = config?.botId ?? 'default'
  const apiClient =
    config?.apiClient ??
    (config?.botToken
      ? createTelegramHttpClient({
          botToken: config.botToken,
          ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
        })
      : {
          async sendMessage() {
            return { kind: 'error' as const, status: 503, message: 'telegram bot token not configured' }
          },
        })

  const runtime = createTelegramChannelRuntime({
    botId,
    dbPath,
    apiClient,
    ...(config?.ingressId !== undefined ? { ingressId: config.ingressId } : {}),
    ...(config?.webhookSecret !== undefined ? { webhookSecret: config.webhookSecret } : {}),
    ...(config?.botToken !== undefined ? { botTokenForRedaction: config.botToken } : {}),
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
    if (!inboundActive) missing.push('botToken/inboundSource')
    const status: TelegramPluginStatus = {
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

  config?.onRuntimeReady?.(runtime)

  const inboundSource: TelegramInboundSource | undefined =
    config?.inboundSource ??
    (config?.botToken && !config.webhookSecret
      ? createTelegramPollingInboundSource({
          botToken: config.botToken,
          ...(runtime.getLastUpdateId() !== undefined ? { initialOffset: runtime.getLastUpdateId()! + 1 } : {}),
          ...(config.pollTimeoutSeconds !== undefined ? { pollTimeoutSeconds: config.pollTimeoutSeconds } : {}),
          ...(config.retryDelayMs !== undefined ? { retryDelayMs: config.retryDelayMs } : {}),
          ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
          onError: (m) => logWarn(`UNAVAILABLE: ${m}`),
        })
      : undefined)
  if (config?.botToken && config.webhookSecret && !config.inboundSource) {
    logWarn('UNAVAILABLE: webhookSecret is configured without a webhook inboundSource; polling loop not started')
  }

  let stopInbound: Disposer | undefined
  if (inboundSource) {
    stopInbound = inboundSource.start((update) => runtime.handleInboundUpdate(update))
    inboundActive = true
  }
  emitStatus()

  ctx.effect(() => () => {
    stopInbound?.()
    inboundActive = false
    for (const d of fallbackDisposers.toReversed()) d()
    runtime.dispose()
  })
}
