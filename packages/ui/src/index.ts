/**
 * @conductable/ui — DSH (Cordis) plugin entry, read-only UI projection, and authorized remote
 * surface (R06, EXT-02, E06, ADR-0009).
 *
 * Rules (AGENTS.md, docs/architecture.md, ADR-0009):
 * - Import conductable contracts only from '@conductable/api-v1' (and its declared subpaths).
 * - Zero imports of conductable implementation packages or direct SQLite access.
 * - Loopback-only default (`127.0.0.1`, `localhost`, `::1`); non-loopback requires explicit
 *   `allowPublicIngress: true`.
 * - Bind caller identity strictly from the authenticated token, never from command payload fields.
 * - Never embed raw tokens or host filesystem paths in responses or error messages.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  conductableError,
  fail,
  isConductableErrorCode,
  ok,
  type ConductableErrorCode,
  type ResultV1,
} from '@conductable/api-v1/common'

export const name = 'conductable-ui'

/** Current version served by `@conductable/ui`'s authorized remote surface. */
export const UI_REMOTE_API_VERSION = '1.0.0'

/** Semver range supported by `@conductable/ui`'s authorized remote surface. */
export const UI_REMOTE_SUPPORTED_RANGE = '^1.0.0'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const ALLOWED_COMMAND_KEYS = new Set(['action', 'reason', 'content', 'requestId'])
const DECISION_RESOLVE_RE = /^\/decisions\/([^/]+)\/resolve$/
const SAFE_PUBLIC_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  INVALID: 'invalid remote command request',
  FORBIDDEN: 'action forbidden for authenticated principal scope',
  NOT_FOUND: 'requested resource not found',
  CONFLICT: 'command conflicted with current resource state',
  EXPIRED: 'requested resource has expired',
  UNSUPPORTED: 'requested operation is unsupported',
  UNAVAILABLE: 'remote surface is temporarily unavailable',
  IN_DOUBT: 'remote command outcome is in doubt',
}

/** Authenticated human/client principal resolved from an ingress token. */
export interface UiPrincipalRecord {
  readonly principalId: string
  readonly mode: 'personal' | 'organization'
  readonly scopeId?: string
}

/** Read-only session summary projected for the DSH UI and authorized remote clients. */
export interface UiSessionSummaryV1 {
  readonly sessionId: string
  readonly providerId: string
  readonly state: string
  readonly participantId?: string
}

/** Read-only organization & template summary projected for `E06` / `EXT-02`. */
export interface UiOrganizationSummaryV1 {
  readonly mode: 'personal' | 'organization'
  readonly activeTemplateId: string
  readonly participantCount: number
  readonly userOverridesPreserved: boolean
}

/** Read-only decision summary projected for `EXT-02` / human approval UI. */
export interface UiDecisionSummaryV1 {
  readonly decisionId: string
  readonly status: 'pending' | 'approved' | 'denied' | 'expired'
  readonly domain: string
  readonly decidedBy?: string
  readonly reason?: string
}

/** Full read-only UI projection snapshot served over `/ui/projection`. */
export interface UiProjectionSnapshotV1 {
  readonly apiVersion: string
  readonly mode: 'personal' | 'organization'
  readonly principalId: string
  readonly sessions: readonly UiSessionSummaryV1[]
  readonly organization: UiOrganizationSummaryV1
  readonly decisions: readonly UiDecisionSummaryV1[]
}

/** Handshake payload returned to remote clients (matches `ExampleCustomClient`). */
export interface UiRemoteHandshakeResponseV1 {
  readonly apiVersion: string
  readonly supportedRange: string
  readonly principalId: string
  readonly mode: 'personal' | 'organization'
}

/** Identity-free command payload accepted on `/decisions/:id/resolve`. */
export interface UiRemoteCommandPayloadV1 {
  readonly action?: 'approve' | 'deny' | 'answer'
  readonly reason?: string
  readonly content?: string
  readonly requestId?: string
}

/** Authorized remote surface transport interface exposed by `@conductable/ui`. */
export interface UiRemoteSurfaceV1 {
  readonly bindHost: string
  readonly apiVersion: string
  readonly supportedRange: string
  handshake(authToken: string | null): Promise<ResultV1<UiRemoteHandshakeResponseV1>>
  query<T = unknown>(
    path: string,
    authToken: string | null,
    params?: Readonly<Record<string, unknown>>,
  ): Promise<ResultV1<T>>
  command<T = unknown>(
    path: string,
    authToken: string | null,
    payload: UiRemoteCommandPayloadV1,
  ): Promise<ResultV1<T>>
  revokeToken(authToken: string): void
  dispose(): void
}

/** Configuration for `createUiRemoteSurface`. */
export interface UiRemoteSurfaceOptions {
  /** Bind host (defaults to `'127.0.0.1'`; non-loopback rejected unless `allowPublicIngress: true`). */
  readonly bindHost?: string
  /** Explicit operator opt-in required for non-loopback ingress (defaults to `false`). */
  readonly allowPublicIngress?: boolean
  /** Served remote API version (defaults to `'1.0.0'`). */
  readonly apiVersion?: string
  /** Supported remote API range (defaults to `'^1.0.0'`). */
  readonly supportedRange?: string
  /** Authenticates an opaque ingress token into a host-bound principal. */
  readonly authenticateToken: (authToken: string | null) => UiPrincipalRecord | null
  /** Produces a read-only UI projection snapshot for an authenticated principal. */
  readonly getProjection: (principal: UiPrincipalRecord) => UiProjectionSnapshotV1
  /** Handles an authenticated decision resolution command with full principal & scope. */
  readonly resolveDecision?: (input: {
    readonly decisionId: string
    readonly principal: UiPrincipalRecord
    readonly principalId: string
    readonly action: 'approve' | 'deny' | 'answer'
    readonly reason?: string
    readonly content?: string
    readonly requestId?: string
  }) => Promise<ResultV1<UiDecisionSummaryV1>> | ResultV1<UiDecisionSummaryV1>
}

export interface UiPluginConfig {
  readonly remoteSurface?: UiRemoteSurfaceOptions
}

/** Returns true when `host` is a loopback address (`127.0.0.1`, `localhost`, `::1`, `[::1]`). */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

/**
 * Creates an authorized, loopback-default, versioned remote surface and read-only UI projection
 * backed purely by `@conductable/api-v1` contracts (ADR-0009 §§2–3).
 */
export function createUiRemoteSurface(options: UiRemoteSurfaceOptions): UiRemoteSurfaceV1 {
  const bindHost = (options.bindHost ?? '127.0.0.1').trim()
  if (!isLoopbackHost(bindHost) && options.allowPublicIngress !== true) {
    throw conductableError(
      'FORBIDDEN',
      `non-loopback bind host "${bindHost}" requires explicit allowPublicIngress opt-in`,
    )
  }

  const apiVersion = options.apiVersion ?? UI_REMOTE_API_VERSION
  const supportedRange = options.supportedRange ?? UI_REMOTE_SUPPORTED_RANGE
  const revokedTokens = new Set<string>()
  let disposed = false

  function authenticate(authToken: string | null): ResultV1<UiPrincipalRecord> {
    if (disposed) {
      return fail(conductableError('UNAVAILABLE', 'remote surface has been disposed'))
    }
    if (!authToken || authToken.trim().length === 0) {
      return fail(
        conductableError('FORBIDDEN', 'authentication required', { remoteCode: 'UNAUTHENTICATED' }),
      )
    }
    if (revokedTokens.has(authToken)) {
      return fail(
        conductableError('FORBIDDEN', 'authentication token has been revoked', {
          remoteCode: 'REVOKED',
        }),
      )
    }
    let principal: UiPrincipalRecord | null
    try {
      principal = options.authenticateToken(authToken)
    } catch {
      return fail(conductableError('UNAVAILABLE', 'remote surface authentication handler failed'))
    }
    if (!principal) {
      return fail(
        conductableError('FORBIDDEN', 'invalid authentication token', {
          remoteCode: 'UNAUTHENTICATED',
        }),
      )
    }
    return ok(principal)
  }

  return {
    bindHost,
    apiVersion,
    supportedRange,

    async handshake(authToken) {
      const auth = authenticate(authToken)
      if (!auth.ok) return auth
      return ok({
        apiVersion,
        supportedRange,
        principalId: auth.value.principalId,
        mode: auth.value.mode,
      })
    },

    async query<T = unknown>(path: string, authToken: string | null) {
      const auth = authenticate(authToken)
      if (!auth.ok) return auth
      if (
        path !== '/ui/projection' &&
        path !== '/sessions' &&
        path !== '/organization' &&
        path !== '/decisions'
      ) {
        return fail(conductableError('NOT_FOUND', 'unknown UI query path'))
      }
      let projection: UiProjectionSnapshotV1
      try {
        projection = options.getProjection(auth.value)
      } catch {
        return fail(conductableError('UNAVAILABLE', 'remote surface projection handler failed'))
      }
      if (path === '/ui/projection') {
        return ok(projection as unknown as T)
      }
      if (path === '/sessions') {
        return ok({ items: projection.sessions } as unknown as T)
      }
      if (path === '/organization') {
        return ok(projection.organization as unknown as T)
      }
      return ok({ items: projection.decisions } as unknown as T)
    },

    async command<T = unknown>(
      path: string,
      authToken: string | null,
      payload: UiRemoteCommandPayloadV1,
    ) {
      const auth = authenticate(authToken)
      if (!auth.ok) return auth
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return fail(conductableError('INVALID', 'command payload must be a plain object'))
      }
      for (const key of Object.keys(payload as Record<string, unknown>)) {
        if (!ALLOWED_COMMAND_KEYS.has(key)) {
          return fail(
            conductableError(
              'INVALID',
              'unexpected command payload field (caller identity is bound from auth token)',
            ),
          )
        }
      }
      if (payload.reason !== undefined && typeof payload.reason !== 'string') {
        return fail(conductableError('INVALID', 'optional field "reason" must be a string'))
      }
      if (payload.content !== undefined && typeof payload.content !== 'string') {
        return fail(conductableError('INVALID', 'optional field "content" must be a string'))
      }
      if (payload.requestId !== undefined && typeof payload.requestId !== 'string') {
        return fail(conductableError('INVALID', 'optional field "requestId" must be a string'))
      }
      const match = DECISION_RESOLVE_RE.exec(path)
      if (!match?.[1]) {
        return fail(conductableError('NOT_FOUND', 'unknown UI command path'))
      }
      if (!options.resolveDecision) {
        return fail(conductableError('UNSUPPORTED', 'decision resolution handler is not configured'))
      }
      const action = payload.action
      if (action !== 'approve' && action !== 'deny' && action !== 'answer') {
        return fail(conductableError('INVALID', 'decision command requires action: approve | deny | answer'))
      }
      let result: ResultV1<UiDecisionSummaryV1>
      try {
        result = await options.resolveDecision({
          decisionId: match[1],
          principal: auth.value,
          principalId: auth.value.principalId,
          action,
          ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
          ...(payload.content !== undefined ? { content: payload.content } : {}),
          ...(payload.requestId !== undefined ? { requestId: payload.requestId } : {}),
        })
      } catch {
        return fail(conductableError('UNAVAILABLE', 'remote surface command handler failed'))
      }
      if (!result || typeof result !== 'object' || !result.ok) {
        const rawCode = (result as { error?: { code?: unknown } } | null | undefined)?.error?.code
        const code: ConductableErrorCode = isConductableErrorCode(rawCode)
          ? rawCode
          : 'UNAVAILABLE'
        const safeMessage =
          isConductableErrorCode(rawCode) && SAFE_PUBLIC_ERROR_MESSAGES[code]
            ? SAFE_PUBLIC_ERROR_MESSAGES[code]
            : 'remote surface command handler failed'
        return fail(conductableError(code, safeMessage))
      }
      return result as ResultV1<T>
    },

    revokeToken(authToken: string) {
      if (authToken && authToken.trim().length > 0) {
        revokedTokens.add(authToken)
      }
    },

    dispose() {
      disposed = true
      revokedTokens.clear()
    },
  }
}

export function apply(ctx: Context, config?: UiPluginConfig): void {
  if (!config?.remoteSurface) return
  const surface = createUiRemoteSurface(config.remoteSurface)
  const disposableCtx = ctx as unknown as {
    effect?: (cb: () => () => void) => void
    set?: (key: string, value: unknown) => void
  }
  if (typeof disposableCtx.set === 'function') {
    disposableCtx.set('conductableUiV1', surface)
  }
  if (typeof disposableCtx.effect === 'function') {
    disposableCtx.effect(() => () => {
      surface.dispose()
    })
  }
}
