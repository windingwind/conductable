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
import {
  ORGANIZATION_SERVICE_KEY,
  type OrganizationRegistryV1,
  type ParticipantId,
  type ScopeId,
} from '@conductable/api-v1/organization'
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
  [ORGANIZATION_SERVICE_KEY]: { required: false },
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
  readonly ingressId?: IngressId
  readonly defaultTargetParticipantId?: ParticipantId
  readonly defaultScopeId?: ScopeId
  readonly onDecisionCallback?: (
    client: BoundClientV1,
    input: FeishuDecisionCallbackInput,
  ) => Promise<ResultV1<unknown>>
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
  decryptFeishuPayload,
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
  type ParsedFeishuAccountId,
  type ParsedFeishuEndpointRef,
}

/** Activate `@conductable/channel-feishu`, registering ingress, transport, and inbound source with cleanup on dispose. */
export function apply(ctx: Context, config?: FeishuPluginConfig): void {
  const dbPath = resolveFeishuDbPath(ctx as unknown as FeishuProfilePathContext, config?.dbPath)
  const access = ctx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined
  const messaging = ctx.get(MESSAGING_SERVICE_KEY) as MessagingRegistryV1 | undefined
  const organization = ctx.get(ORGANIZATION_SERVICE_KEY) as OrganizationRegistryV1 | undefined
  const appId = config?.appId ?? 'cli_unconfigured'
  const apiClient =
    config?.apiClient ??
    (config?.appSecret
      ? createFeishuHttpClient({
          appId,
          appSecret: config.appSecret,
          ...(config.domain !== undefined ? { domain: config.domain } : {}),
          extraSecretsForRedaction: [
            ...(config.verificationToken ? [config.verificationToken] : []),
            ...(config.encryptKey ? [config.encryptKey] : []),
          ],
        })
      : {
          async sendMessage() {
            return { kind: 'server_error', status: 503, message: 'feishu appSecret not configured' }
          },
        })

  const runtime = createFeishuChannelRuntime({
    appId,
    dbPath,
    apiClient,
    ...(access ? { access } : {}),
    ...(organization ? { organization } : {}),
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
        const disposePair = org.registerPairingIngress?.('feishu', runtime.ingressVerifier)
        subCtx.effect(() => () => {
          disposePair?.()
          runtime.setOrganization(undefined)
        })
      })
    } else if (organization?.registerPairingIngress) {
      disposers.push(organization.registerPairingIngress('feishu', runtime.ingressVerifier))
    }
    if (config?.inboundSource) {
      const stopSource = config.inboundSource.start({
        mode: runtime.mode,
        onEvent: (event) => runtime.handleInboundEvent(event),
        onHttpWebhook: (input) => runtime.handleHttpWebhook(input),
      })
      if (typeof stopSource === 'function') {
        disposers.push(stopSource)
      }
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
