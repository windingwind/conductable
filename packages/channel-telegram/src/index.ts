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
import {
  ORGANIZATION_SERVICE_KEY,
  type OrganizationRegistryV1,
  type ParticipantId,
  type ScopeId,
} from '@conductable/api-v1/organization'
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
import { redactTelegramSecrets } from './redact.js'
import {
  createTelegramChannelRuntime,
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
  [ORGANIZATION_SERVICE_KEY]: { required: false },
} as const

/** Optional configuration for activating `@conductable/channel-telegram` as a Cordis plugin. */
export interface TelegramPluginConfig {
  readonly botId?: string
  readonly dbPath?: string
  readonly apiClient?: TelegramApiClient
  readonly botToken?: string
  readonly webhookSecret?: string
  readonly ingressId?: IngressId
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: TelegramDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
}

export {
  FakeTelegramApiClient,
  TelegramAssertionStore,
  TelegramChannelStore,
  buildTelegramEndpointRef,
  createTelegramChannelRuntime,
  createTelegramHttpClient,
  parseTelegramEndpointRef,
  redactTelegramSecrets,
  resolveTelegramDbPath,
  type OutboundCorrelationRow,
  type ParsedTelegramEndpointRef,
  type TelegramApiClient,
  type TelegramAssertionStoreOptions,
  type TelegramChannelRuntime,
  type TelegramChannelRuntimeOptions,
  type TelegramChat,
  type TelegramDecisionCallbackInput,
  type TelegramHttpClientOptions,
  type TelegramInboundCallbackQuery,
  type TelegramInboundMessage,
  type TelegramInboundMeta,
  type TelegramInboundOutcome,
  type TelegramInboundUpdate,
  type TelegramProfilePathContext,
  type TelegramSendMessageRequest,
  type TelegramSendMessageResult,
  type TelegramUser,
}

/** Activate `@conductable/channel-telegram`, registering ingress + transport and cleanup on dispose. */
export function apply(ctx: Context, config?: TelegramPluginConfig): void {
  const dbPath = resolveTelegramDbPath(ctx as unknown as TelegramProfilePathContext, config?.dbPath)
  const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
  const messaging = ctx.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1 | undefined
  const organization = ctx.get(ORGANIZATION_SERVICE_KEY) as OrganizationRegistryV1 | undefined
  const botId = config?.botId ?? 'default'
  const apiClient =
    config?.apiClient ??
    (config?.botToken
      ? createTelegramHttpClient({ botToken: config.botToken })
      : {
          async sendMessage() {
            return { kind: 'error', status: 503, message: 'telegram bot token not configured' }
          },
        })

  const runtime = createTelegramChannelRuntime({
    botId,
    dbPath,
    apiClient,
    ...(access ? { access } : {}),
    ...(organization ? { organization } : {}),
    ...(config?.ingressId !== undefined ? { ingressId: config.ingressId } : {}),
    ...(config?.webhookSecret !== undefined ? { webhookSecret: config.webhookSecret } : {}),
    ...(config?.botToken !== undefined ? { botTokenForRedaction: config.botToken } : {}),
    ...(config?.defaultTargetParticipantId !== undefined
      ? { defaultTargetParticipantId: config.defaultTargetParticipantId }
      : {}),
    ...(config?.defaultScopeId !== undefined ? { defaultScopeId: config.defaultScopeId } : {}),
    ...(config?.onDecisionCallback !== undefined ? { onDecisionCallback: config.onDecisionCallback } : {}),
  })

  const disposers: Disposer[] = []
  try {
    if (access) {
      disposers.push(access.register('ingress', runtime.ingressVerifier))
    }
    if (messaging) {
      disposers.push(messaging.register('endpoint', runtime.transport))
    }
    if (typeof ctx.inject === 'function') {
      ctx.inject([ORGANIZATION_SERVICE_KEY], (subCtx) => {
        const org = subCtx.get(ORGANIZATION_SERVICE_KEY) as OrganizationRegistryV1
        runtime.setOrganization(org)
        const disposePair = org.registerPairingIngress?.('telegram', runtime.ingressVerifier)
        subCtx.effect(() => () => {
          disposePair?.()
          runtime.setOrganization(undefined)
        })
      })
    } else if (organization?.registerPairingIngress) {
      disposers.push(organization.registerPairingIngress('telegram', runtime.ingressVerifier))
    }
  } catch (err) {
    for (const d of disposers.toReversed()) d()
    runtime.dispose()
    throw err
  }

  ctx.effect(() => () => {
    for (const d of disposers.toReversed()) d()
    runtime.dispose()
  })
}
