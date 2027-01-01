/**
 * Feishu / Lark Open Platform API client, in-memory `tenant_access_token` manager, and
 * deterministic fake client for `@conductable/channel-feishu` (ADR-0013 §§A.1, A.4, A.5).
 *
 * Official API origins are allowlisted (`open.feishu.cn` for Feishu, `open.larksuite.com` for
 * Lark). Any test base-URL override is programmatic-only (never read from user config or env).
 * `tenant_access_token` is held exclusively in memory, proactively refreshed before expiry, and
 * cleared on `dispose()`.
 */
import { conductableError } from '@conductable/api-v1/common'
import { FEISHU_MESSAGE_ID_RE } from './endpoint-ref.js'
import { redactFeishuSecrets } from './redact.js'

/** Supported official Feishu / Lark API domains. */
export type FeishuDomain = 'feishu' | 'lark'

/** Allowlisted official API origins (ADR-0013 §A.1). */
export const FEISHU_DOMAIN_BASE_URLS: Readonly<Record<FeishuDomain, string>> = Object.freeze({
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
})

/** Feishu rate-limit API error codes treated as retryable `FS_RATE_LIMIT`. */
const FEISHU_RATE_LIMIT_CODES = new Set<number>([99991400, 230020])
const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 60_000
const DEFAULT_HTTP_TIMEOUT_MS = 10_000

/** Resolve an official allowlisted Feishu / Lark base URL from `domain` (defaults to `'feishu'`). */
export function resolveFeishuBaseUrl(domain: FeishuDomain = 'feishu'): string {
  const url = FEISHU_DOMAIN_BASE_URLS[domain]
  if (!url) {
    throw conductableError('INVALID', `Unsupported Feishu/Lark domain: ${String(domain)}`)
  }
  return url
}

/** Outbound Feishu IM v1 message send request. */
export interface FeishuSendMessageRequest {
  readonly receiveIdType: 'open_id' | 'chat_id'
  readonly receiveId: string
  readonly msgType: 'text' | 'post' | 'interactive'
  /** JSON-encoded Feishu message content matching `msgType`. */
  readonly content: string
  /** Optional idempotency UUID (max 50 chars per Feishu IM v1 API). */
  readonly uuid?: string
}

/** Structured result returned by `FeishuApiClient.sendMessage`. */
export type FeishuSendMessageResult =
  | { readonly kind: 'ok'; readonly messageId: string }
  | { readonly kind: 'rate_limited'; readonly retryAfterMs?: number; readonly message: string }
  | { readonly kind: 'timeout'; readonly message: string }
  | { readonly kind: 'server_error'; readonly status: number; readonly message: string }
  | {
      readonly kind: 'client_error'
      readonly status: number
      readonly feishuCode?: number
      readonly message: string
    }

/** Minimal Feishu IM API client interface implemented by the real HTTP client and deterministic fake. */
export interface FeishuApiClient {
  sendMessage(req: FeishuSendMessageRequest): Promise<FeishuSendMessageResult>
  /** Return the current in-memory `tenant_access_token` (if any) strictly for secret scrubbing. */
  getActiveTokenForRedaction?(): string | undefined
  /** Clear any cached in-memory tokens on plugin disposal. */
  dispose?(): void
}

/** Options for creating the real Feishu / Lark HTTP client. */
export interface FeishuHttpClientOptions {
  readonly appId: string
  readonly appSecret: string
  readonly domain?: FeishuDomain
  /**
   * Programmatic-only base URL override for local HTTP tests.
   * MUST NEVER be populated from user/plugin configuration or environment variables (ADR-0013 §A.1).
   */
  readonly testBaseUrlOverride?: string
  readonly fetchImpl?: typeof fetch
  readonly clock?: () => number
  readonly timeoutMs?: number
  readonly tokenRefreshMarginMs?: number
  readonly extraSecretsForRedaction?: readonly string[]
}

interface CachedTenantToken {
  readonly token: string
  readonly expiresAtMs: number
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined
  const seconds = Number(headerValue)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  return undefined
}

/** Create a real Feishu / Lark HTTP client backed by Node 24 `fetch` and in-memory token refresh. */
export function createFeishuHttpClient(options: FeishuHttpClientOptions): FeishuApiClient {
  const baseUrl = (options.testBaseUrlOverride ?? resolveFeishuBaseUrl(options.domain)).replace(/\/+$/, '')
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const clock = options.clock ?? (() => Date.now())
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  const refreshMarginMs = options.tokenRefreshMarginMs ?? DEFAULT_TOKEN_REFRESH_MARGIN_MS
  let cachedToken: CachedTenantToken | undefined
  let inflightToken: Promise<string> | undefined
  let disposed = false

  const activeSecrets = (): string[] => {
    const list = [options.appSecret, ...(options.extraSecretsForRedaction ?? [])]
    if (cachedToken?.token) list.push(cachedToken.token)
    return list
  }

  async function acquireTenantAccessToken(): Promise<string> {
    if (disposed) {
      throw conductableError('UNAVAILABLE', 'Feishu HTTP client is disposed')
    }
    const now = clock()
    if (cachedToken && now + refreshMarginMs < cachedToken.expiresAtMs) {
      return cachedToken.token
    }
    if (inflightToken) return inflightToken

    inflightToken = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const res = await fetchFn(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret }),
          signal: controller.signal,
        })
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>
        const code = typeof payload['code'] === 'number' ? payload['code'] : undefined
        const token = typeof payload['tenant_access_token'] === 'string' ? payload['tenant_access_token'] : ''
        const expireSec = typeof payload['expire'] === 'number' && payload['expire'] > 0 ? payload['expire'] : 0
        if (!res.ok || code !== 0 || !token || expireSec <= 0) {
          const rawMsg = typeof payload['msg'] === 'string' ? payload['msg'] : `HTTP ${res.status}`
          throw conductableError(
            'UNAVAILABLE',
            `Feishu tenant_access_token acquisition failed: ${redactFeishuSecrets(rawMsg, activeSecrets())}`,
          )
        }
        if (disposed) {
          throw conductableError('UNAVAILABLE', 'Feishu HTTP client is disposed')
        }
        cachedToken = { token, expiresAtMs: clock() + expireSec * 1000 }
        return token
      } finally {
        clearTimeout(timer)
        inflightToken = undefined
      }
    })()

    return inflightToken
  }

  return {
    getActiveTokenForRedaction(): string | undefined {
      return cachedToken?.token
    },

    dispose(): void {
      disposed = true
      cachedToken = undefined
      inflightToken = undefined
    },

    async sendMessage(req: FeishuSendMessageRequest): Promise<FeishuSendMessageResult> {
      if (disposed) {
        return { kind: 'server_error', status: 503, message: 'Feishu HTTP client is disposed' }
      }
      let token: string
      try {
        token = await acquireTenantAccessToken()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { kind: 'server_error', status: 503, message: redactFeishuSecrets(msg, activeSecrets()) }
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const url = `${baseUrl}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(req.receiveIdType)}`
        const body: Record<string, unknown> = {
          receive_id: req.receiveId,
          msg_type: req.msgType,
          content: req.content,
        }
        if (req.uuid) body['uuid'] = req.uuid.slice(0, 50)

        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        })
        const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
        const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>
        const feishuCode = typeof payload['code'] === 'number' ? payload['code'] : undefined
        const rawMsg = typeof payload['msg'] === 'string' ? payload['msg'] : `HTTP ${res.status}`
        const safeMsg = redactFeishuSecrets(rawMsg, activeSecrets())

        if (res.status === 429 || (feishuCode !== undefined && FEISHU_RATE_LIMIT_CODES.has(feishuCode))) {
          return {
            kind: 'rate_limited',
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            message: safeMsg,
          }
        }
        if (res.status >= 500) {
          return { kind: 'server_error', status: res.status, message: safeMsg }
        }
        if (!res.ok || (feishuCode !== undefined && feishuCode !== 0)) {
          return {
            kind: 'client_error',
            status: res.status,
            ...(feishuCode !== undefined ? { feishuCode } : {}),
            message: safeMsg,
          }
        }
        const data =
          payload['data'] && typeof payload['data'] === 'object' && !Array.isArray(payload['data'])
            ? (payload['data'] as Record<string, unknown>)
            : undefined
        const messageId = typeof data?.['message_id'] === 'string' ? data['message_id'] : ''
        if (!FEISHU_MESSAGE_ID_RE.test(messageId)) {
          return {
            kind: 'server_error',
            status: res.status,
            message: 'Feishu sendMessage response missing valid om_* message_id',
          }
        }
        return { kind: 'ok', messageId }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        const safeMsg = redactFeishuSecrets(msg, activeSecrets())
        if (controller.signal.aborted) {
          return { kind: 'timeout', message: `Feishu sendMessage timed out: ${safeMsg}` }
        }
        return { kind: 'timeout', message: `Feishu sendMessage transport error: ${safeMsg}` }
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** Recorded outbound message captured by `FakeFeishuApiClient`. */
export interface FakeFeishuSentMessage {
  readonly request: FeishuSendMessageRequest
  readonly result: FeishuSendMessageResult
}

/** Deterministic in-memory fake Feishu API client for contract, E2E, and host tests. */
export class FakeFeishuApiClient implements FeishuApiClient {
  readonly sent: FakeFeishuSentMessage[] = []
  private readonly scripted: Array<FeishuSendMessageResult | Error> = []
  private nextId = 1
  private activeToken: string | undefined
  private tokenDisposed = false

  constructor(initialToken?: string) {
    this.activeToken = initialToken
  }

  /** Enqueue a scripted result (or thrown error) for the next `sendMessage` call. */
  enqueueResult(result: FeishuSendMessageResult | Error): void {
    this.scripted.push(result)
  }

  /** Update the simulated in-memory `tenant_access_token` (for secret redaction tests). */
  setActiveToken(token: string | undefined): void {
    this.activeToken = token
  }

  getActiveTokenForRedaction(): string | undefined {
    return this.activeToken
  }

  isDisposed(): boolean {
    return this.tokenDisposed
  }

  dispose(): void {
    this.tokenDisposed = true
    this.activeToken = undefined
  }

  async sendMessage(req: FeishuSendMessageRequest): Promise<FeishuSendMessageResult> {
    const next = this.scripted.shift()
    if (next instanceof Error) {
      throw next
    }
    const result: FeishuSendMessageResult = next ?? {
      kind: 'ok',
      messageId: `om_fake_${String(this.nextId++).padStart(8, '0')}`,
    }
    this.sent.push({ request: req, result })
    return result
  }
}
