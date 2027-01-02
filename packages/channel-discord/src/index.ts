/**
 * @conductable/channel-discord — DSH (Cordis) plugin entry (ADR-0013, R06).
 *
 * Registers `IngressVerifierV1` (`accepts: ['channelIdentity']`) on `conductableAccessV1` and
 * `EndpointTransportV1` (`id: 'discord'`) on `conductableMessagingV1` when present, backed by a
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
  DiscordAssertionStore,
  type DiscordAssertionStoreOptions,
} from './assertions.js'
import {
  FakeDiscordApiClient,
  createDiscordHttpClient,
  type DiscordApiClient,
  type DiscordHttpClientOptions,
  type DiscordSendMessageRequest,
  type DiscordSendMessageResult,
} from './client.js'
import {
  buildDiscordEndpointRef,
  parseDiscordEndpointRef,
  type ParsedDiscordEndpointRef,
} from './endpoint-ref.js'
import {
  createDiscordPollingInboundSource,
  type DiscordInboundSource,
  type DiscordPollingInboundOptions,
} from './inbound.js'
import { redactDiscordSecrets } from './redact.js'
import {
  createDiscordChannelRuntime,
  type DiscordChannelRuntime,
  type DiscordChannelRuntimeOptions,
  type DiscordDecisionCallbackInput,
  type DiscordInboundEvent,
  type DiscordInboundMeta,
  type DiscordInboundOutcome,
  type DiscordUser,
} from './runtime.js'
import {
  verifyDiscordSignature,
  type DiscordSignatureVerificationInput,
} from './signature.js'
import {
  DiscordChannelStore,
  resolveDiscordDbPath,
  type DiscordOutboundCorrelationRow,
  type DiscordProfilePathContext,
} from './store.js'

/** Cordis plugin name. */
export const name = 'conductable-channel-discord'

/** Optional Conductable v1 service injections (fail-closed when absent). */
export const inject = {
  [ACCESS_SERVICE_KEY]: { required: false },
  [MESSAGING_SERVICE_KEY]: { required: false },
} as const

/** Optional configuration for activating `@conductable/channel-discord` as a Cordis plugin. */
export interface DiscordPluginConfig {
  readonly appId?: string
  readonly dbPath?: string
  readonly apiClient?: DiscordApiClient
  readonly inboundSource?: DiscordInboundSource
  readonly botToken?: string
  readonly publicKeyHex?: string
  readonly pollChannelIds?: readonly string[]
  readonly dmRecipientIds?: readonly string[]
  readonly pollIntervalMs?: number
  readonly ingressId?: IngressId
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly fetchImpl?: typeof fetch
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: DiscordDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
  readonly onStatus?: (status: DiscordPluginStatus) => void
}

/** Loud availability status emitted by `@conductable/channel-discord` (D326 PI-01). */
export interface DiscordPluginStatus {
  readonly status: 'ACTIVE' | 'UNAVAILABLE'
  readonly missingDependencies: readonly string[]
  readonly inboundActive: boolean
}

export {
  DiscordAssertionStore,
  DiscordChannelStore,
  FakeDiscordApiClient,
  buildDiscordEndpointRef,
  createDiscordChannelRuntime,
  createDiscordHttpClient,
  createDiscordPollingInboundSource,
  parseDiscordEndpointRef,
  redactDiscordSecrets,
  resolveDiscordDbPath,
  verifyDiscordSignature,
  type DiscordApiClient,
  type DiscordAssertionStoreOptions,
  type DiscordChannelRuntime,
  type DiscordChannelRuntimeOptions,
  type DiscordDecisionCallbackInput,
  type DiscordHttpClientOptions,
  type DiscordInboundEvent,
  type DiscordInboundMeta,
  type DiscordInboundOutcome,
  type DiscordInboundSource,
  type DiscordOutboundCorrelationRow,
  type DiscordPollingInboundOptions,
  type DiscordProfilePathContext,
  type DiscordSendMessageRequest,
  type DiscordSendMessageResult,
  type DiscordSignatureVerificationInput,
  type DiscordUser,
  type ParsedDiscordEndpointRef,
}

/** Activate `@conductable/channel-discord`, resolving services via `ctx.inject` with reload re-wiring. */
export function apply(ctx: Context, config?: DiscordPluginConfig): void {
  const dbPath = resolveDiscordDbPath(ctx as unknown as DiscordProfilePathContext, config?.dbPath)
  const appId = config?.appId ?? '000000000000000000'
  const apiClient =
    config?.apiClient ??
    (config?.botToken
      ? createDiscordHttpClient({
          botToken: config.botToken,
          ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
        })
      : {
          async sendMessage() {
            return { kind: 'error' as const, status: 503, message: 'discord bot token not configured' }
          },
        })

  const runtime = createDiscordChannelRuntime({
    appId,
    dbPath,
    apiClient,
    ...(config?.ingressId !== undefined ? { ingressId: config.ingressId } : {}),
    ...(config?.publicKeyHex !== undefined ? { publicKeyHex: config.publicKeyHex } : {}),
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
    if (!inboundActive) missing.push('botToken+pollChannelIds/dmRecipientIds/inboundSource')
    const status: DiscordPluginStatus = {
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

  const hasPollTargets = Boolean((config?.pollChannelIds?.length ?? 0) > 0 || (config?.dmRecipientIds?.length ?? 0) > 0)
  const inboundSource: DiscordInboundSource | undefined =
    config?.inboundSource ??
    (config?.botToken && hasPollTargets
      ? createDiscordPollingInboundSource({
          botToken: config.botToken,
          ...(config.pollChannelIds ? { pollChannelIds: config.pollChannelIds } : {}),
          ...(config.dmRecipientIds ? { dmRecipientIds: config.dmRecipientIds } : {}),
          ...(config.pollIntervalMs !== undefined ? { pollIntervalMs: config.pollIntervalMs } : {}),
          ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
          onError: (m) => logWarn(`UNAVAILABLE: ${m}`),
        })
      : undefined)

  let stopInbound: Disposer | undefined
  if (inboundSource) {
    stopInbound = inboundSource.start((event) => runtime.handleInboundEvent(event))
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
