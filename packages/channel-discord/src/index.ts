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
import {
  ORGANIZATION_SERVICE_KEY,
  type OrganizationRegistryV1,
  type ParticipantId,
  type ScopeId,
} from '@conductable/api-v1/organization'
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
  [ORGANIZATION_SERVICE_KEY]: { required: false },
} as const

/** Optional configuration for activating `@conductable/channel-discord` as a Cordis plugin. */
export interface DiscordPluginConfig {
  readonly appId?: string
  readonly dbPath?: string
  readonly apiClient?: DiscordApiClient
  readonly botToken?: string
  readonly publicKeyHex?: string
  readonly ingressId?: IngressId
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: DiscordDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
}

export {
  DiscordAssertionStore,
  DiscordChannelStore,
  FakeDiscordApiClient,
  buildDiscordEndpointRef,
  createDiscordChannelRuntime,
  createDiscordHttpClient,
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
  type DiscordOutboundCorrelationRow,
  type DiscordProfilePathContext,
  type DiscordSendMessageRequest,
  type DiscordSendMessageResult,
  type DiscordSignatureVerificationInput,
  type DiscordUser,
  type ParsedDiscordEndpointRef,
}

/** Activate `@conductable/channel-discord`, registering ingress + transport and cleanup on dispose. */
export function apply(ctx: Context, config?: DiscordPluginConfig): void {
  const dbPath = resolveDiscordDbPath(ctx as unknown as DiscordProfilePathContext, config?.dbPath)
  const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
  const messaging = ctx.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1 | undefined
  const organization = ctx.get(ORGANIZATION_SERVICE_KEY) as OrganizationRegistryV1 | undefined
  const appId = config?.appId ?? '000000000000000000'
  const apiClient =
    config?.apiClient ??
    (config?.botToken
      ? createDiscordHttpClient({ botToken: config.botToken })
      : {
          async sendMessage() {
            return { kind: 'error', status: 503, message: 'discord bot token not configured' }
          },
        })

  const runtime = createDiscordChannelRuntime({
    appId,
    dbPath,
    apiClient,
    ...(access ? { access } : {}),
    ...(organization ? { organization } : {}),
    ...(config?.ingressId !== undefined ? { ingressId: config.ingressId } : {}),
    ...(config?.publicKeyHex !== undefined ? { publicKeyHex: config.publicKeyHex } : {}),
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
        const disposePair = org.registerPairingIngress?.('discord', runtime.ingressVerifier)
        subCtx.effect(() => () => {
          disposePair?.()
          runtime.setOrganization(undefined)
        })
      })
    } else if (organization?.registerPairingIngress) {
      disposers.push(organization.registerPairingIngress('discord', runtime.ingressVerifier))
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
