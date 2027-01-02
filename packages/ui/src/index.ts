/**
 * @conductable/ui — DSH (Cordis) plugin entry, thin authorized transport over `BoundClientV1`,
 * read-only UI projection, decision resolution, and live event subscriptions
 * (R06, EXT-02, E06, ADR-0007, ADR-0009, D326 PI-02, D327).
 *
 * Rules (AGENTS.md, docs/architecture.md, ADR-0007, ADR-0009, D326, D327):
 * - Import conductable contracts only from '@conductable/api-v1' (and its declared subpaths).
 * - Zero imports of conductable implementation packages or direct SQLite access.
 * - No UI-specific authorization facts: every query, command, and subscription authenticates
 *   through `AccessServiceV1.authenticate({ kind: 'remoteUi', ingressId, token }) -> BoundClientV1`
 *   and executes strictly through `bound.organization`, `bound.session`, and `bound.coordination`.
 * - Loopback-only default (`127.0.0.1`, `localhost`, `::1`); non-loopback requires explicit
 *   `allowPublicIngress: true`.
 * - Production wiring resolves `conductableAccessV1` via `ctx.inject` with `ctx.effect` cleanup
 *   and automatic re-wiring on service reload; missing `conductableAccessV1` reports `UNAVAILABLE`
 *   loudly (warning log + `status: 'unavailable'`), never a silent no-op.
 * - Never embed raw tokens or host filesystem paths in responses or error messages.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  REMOTE_UI_INGRESS_ID,
  createRemoteUiIngressVerifier,
  type AccessServiceV1,
  type BoundClientV1,
  type IngressId,
} from '@conductable/api-v1/access'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  isConductableErrorCode,
  ok,
  type ConductableErrorCode,
  type ConductableErrorV1,
  type Disposer,
  type ResultV1,
} from '@conductable/api-v1/common'
import type { DecisionId, DecisionV1 } from '@conductable/api-v1/coordination'
import type { EndpointRef } from '@conductable/api-v1/organization'

export const name = 'conductable-ui'

/** Current version served by `@conductable/ui`'s authorized remote surface. */
export const UI_REMOTE_API_VERSION = '1.0.0'

/** Semver range supported by `@conductable/ui`'s authorized remote surface. */
export const UI_REMOTE_SUPPORTED_RANGE = '^1.0.0'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const ALLOWED_COMMAND_KEYS = new Set([
  'action',
  'reason',
  'content',
  'requestId',
  'revision',
  'expectedActionDigest',
])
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

/**
 * Read-only principal DTO projected in UI handshake and projection responses.
 * DTO only — never used as an authorization input (D326 PI-02, D327).
 */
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
  readonly revision?: number
  readonly expectedActionDigest?: string
}

/** Supported live subscription topics on `UiRemoteSurfaceV1`. */
export type UiSubscriptionTopicV1 = '/sessions' | '/organization' | '/decisions'

/** Event envelope delivered to UI subscribers. */
export interface UiSubscriptionEventV1 {
  readonly topic: UiSubscriptionTopicV1
  readonly event: unknown
}

/** Live readiness status of `UiRemoteSurfaceV1`. */
export type UiSurfaceStatusV1 = 'ready' | 'unavailable'

/** Minimal logger seam for loud `UNAVAILABLE` diagnostics. */
export interface UiLoggerV1 {
  warn(message: string): void
}

/** Authorized remote surface transport interface exposed by `@conductable/ui`. */
export interface UiRemoteSurfaceV1 {
  readonly bindHost: string
  readonly apiVersion: string
  readonly supportedRange: string
  /** `'ready'` when `AccessServiceV1` is wired and active; `'unavailable'` otherwise. */
  readonly status: UiSurfaceStatusV1
  /** Authenticates `authToken` via `AccessServiceV1` and returns the resulting `BoundClientV1`. */
  authenticate(authToken: string | null): Promise<ResultV1<BoundClientV1>>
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
  subscribe(
    topic: UiSubscriptionTopicV1,
    authToken: string | null,
    listener: (event: UiSubscriptionEventV1) => void,
    onInvalidated?: (error: ConductableErrorV1) => void,
  ): Promise<ResultV1<Disposer>>
  revokeToken(authToken: string): void
  dispose(): void
}

const NOOP_DISPOSER: Disposer = () => {}

/** Configuration for `createUiRemoteSurface` (thin transport over `AccessServiceV1`). */
export interface UiRemoteSurfaceOptions {
  /** Bind host (defaults to `'127.0.0.1'`; non-loopback rejected unless `allowPublicIngress: true`). */
  readonly bindHost?: string
  /** Explicit operator opt-in required for non-loopback ingress (defaults to `false`). */
  readonly allowPublicIngress?: boolean
  /** Served remote API version (defaults to `'1.0.0'`). */
  readonly apiVersion?: string
  /** Supported remote API range (defaults to `'^1.0.0'`). */
  readonly supportedRange?: string
  /** Ingress id used for `RemoteUiCredentialV1` authentication (defaults to `REMOTE_UI_INGRESS_ID`). */
  readonly ingressId?: IngressId
  /** Live `AccessServiceV1` instance or resolver (wired via `ctx.inject` in `apply()`). */
  readonly access?: AccessServiceV1 | (() => AccessServiceV1 | undefined)
  /** Optional logger for loud `UNAVAILABLE` diagnostics. */
  readonly logger?: UiLoggerV1
}

/** Serializable plugin configuration accepted by `apply(ctx, config)`. */
export interface UiPluginConfig {
  /** Bind host (defaults to `'127.0.0.1'`; non-loopback rejected unless `allowPublicIngress: true`). */
  readonly bindHost?: string
  /** Explicit operator opt-in required for non-loopback ingress (defaults to `false`). */
  readonly allowPublicIngress?: boolean
  /** Served remote API version (defaults to `'1.0.0'`). */
  readonly apiVersion?: string
  /** Supported remote API range (defaults to `'^1.0.0'`). */
  readonly supportedRange?: string
  /** Ingress id registered with `AccessServiceV1` (defaults to `REMOTE_UI_INGRESS_ID`). */
  readonly ingressId?: IngressId
  /**
   * Optional serializable static token-to-endpoint map registered as a `remoteUi` ingress verifier
   * on `AccessServiceV1`. When omitted, another plugin or host seam may register the verifier for
   * `ingressId`.
   */
  readonly tokens?: Readonly<Record<string, EndpointRef>>
}

/** Returns true when `host` is a loopback address (`127.0.0.1`, `localhost`, `::1`, `[::1]`). */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

function mapDecisionToSummary(dec: DecisionV1): UiDecisionSummaryV1 {
  const status: UiDecisionSummaryV1['status'] =
    dec.status === 'approved' || dec.status === 'denied' || dec.status === 'expired'
      ? dec.status
      : 'pending'
  return {
    decisionId: dec.id,
    status,
    domain: dec.domain ?? 'default',
    ...(dec.decidedBy !== undefined ? { decidedBy: dec.decidedBy } : {}),
    ...(dec.decision?.reason !== undefined ? { reason: dec.decision.reason } : {}),
  }
}

function toSafePublicError(err: ConductableErrorV1): ConductableErrorV1 {
  const code: ConductableErrorCode = isConductableErrorCode(err.code) ? err.code : 'UNAVAILABLE'
  const safeMessage = SAFE_PUBLIC_ERROR_MESSAGES[code] ?? 'remote surface request failed'
  return conductableError(code, safeMessage)
}

interface ActiveSubscriptionEntry {
  readonly authToken: string
  terminate(error: ConductableErrorV1): void
}

let commandRequestSeq = 0
function nextUiRequestId(): string {
  commandRequestSeq += 1
  return `ui-cmd-${Date.now()}-${commandRequestSeq}`
}

/**
 * Creates an authorized, loopback-default, versioned remote surface backed strictly by
 * `AccessServiceV1` and `BoundClientV1` (ADR-0007, ADR-0009, D326 PI-02, D327).
 */
export function createUiRemoteSurface(options: UiRemoteSurfaceOptions = {}): UiRemoteSurfaceV1 {
  const bindHost = (options.bindHost ?? '127.0.0.1').trim()
  if (!isLoopbackHost(bindHost) && options.allowPublicIngress !== true) {
    throw conductableError(
      'FORBIDDEN',
      `non-loopback bind host "${bindHost}" requires explicit allowPublicIngress opt-in`,
    )
  }

  const apiVersion = options.apiVersion ?? UI_REMOTE_API_VERSION
  const supportedRange = options.supportedRange ?? UI_REMOTE_SUPPORTED_RANGE
  const ingressId = options.ingressId ?? REMOTE_UI_INGRESS_ID
  const revokedTokens = new Set<string>()
  const activeSubscriptions = new Set<ActiveSubscriptionEntry>()
  let disposed = false

  function resolveAccess(): AccessServiceV1 | undefined {
    if (disposed) return undefined
    if (typeof options.access === 'function') return options.access()
    return options.access
  }

  function warnUnavailable(detail: string): void {
    options.logger?.warn(`[${name}] ${detail}`)
  }

  async function authenticateToken(authToken: string | null): Promise<ResultV1<BoundClientV1>> {
    if (disposed) {
      return fail(conductableError('UNAVAILABLE', 'remote surface has been disposed'))
    }
    const access = resolveAccess()
    if (!access) {
      warnUnavailable('conductableAccessV1 is unavailable; refusing remote surface request')
      return fail(
        conductableError(
          'UNAVAILABLE',
          'access service (conductableAccessV1) is unavailable',
        ),
      )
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
    const authRes = await access.authenticate({
      kind: 'remoteUi',
      ingressId,
      token: authToken,
    })
    if (!authRes.ok) {
      if (authRes.error.code === 'UNAVAILABLE') {
        warnUnavailable(`access.authenticate returned UNAVAILABLE: ${authRes.error.message}`)
        return fail(conductableError('UNAVAILABLE', 'remote surface authentication is unavailable'))
      }
      return fail(
        conductableError('FORBIDDEN', 'invalid or unauthorized authentication token', {
          remoteCode: 'UNAUTHENTICATED',
        }),
      )
    }
    return authRes
  }

  async function buildOrganizationProjection(
    bound: BoundClientV1,
  ): Promise<ResultV1<UiOrganizationSummaryV1>> {
    const [participantsRes, templatesRes] = await Promise.all([
      bound.organization.query('participants', {}),
      bound.organization.query('listTemplates', {}),
    ])
    if (!participantsRes.ok) return fail(toSafePublicError(participantsRes.error))
    if (!templatesRes.ok) return fail(toSafePublicError(templatesRes.error))

    const applied = templatesRes.value.applied
    const latestApplied = applied.length > 0 ? applied[applied.length - 1] : undefined
    const activeTemplateId = latestApplied?.templateId ?? 'personal-default'
    const mode: 'personal' | 'organization' =
      activeTemplateId === 'personal-default' && participantsRes.value.items.length <= 1
        ? 'personal'
        : 'organization'

    return ok({
      mode,
      activeTemplateId,
      participantCount: participantsRes.value.items.length,
      userOverridesPreserved: true,
    })
  }

  async function buildSessionsProjection(
    bound: BoundClientV1,
  ): Promise<ResultV1<readonly UiSessionSummaryV1[]>> {
    const sessionsRes = await bound.session.query('list', {})
    if (!sessionsRes.ok) return fail(toSafePublicError(sessionsRes.error))
    return ok(
      sessionsRes.value.items.map((item) => ({
        sessionId: item.ref.id,
        providerId: item.ref.providerInstanceId,
        state: item.activity ?? item.lifecycle,
      })),
    )
  }

  async function buildDecisionsProjection(
    bound: BoundClientV1,
    requireCoordination: boolean,
  ): Promise<ResultV1<readonly UiDecisionSummaryV1[]>> {
    if (!bound.coordination) {
      if (requireCoordination) {
        return fail(conductableError('UNAVAILABLE', 'coordination service is unavailable'))
      }
      return ok([])
    }
    const decisionsRes = await bound.coordination.query('listPendingDecisions', {})
    if (!decisionsRes.ok) {
      if (!requireCoordination && decisionsRes.error.code === 'UNAVAILABLE') {
        return ok([])
      }
      return fail(toSafePublicError(decisionsRes.error))
    }
    return ok(decisionsRes.value.items.map(mapDecisionToSummary))
  }

  function terminateAllSubscriptions(error: ConductableErrorV1): void {
    for (const entry of Array.from(activeSubscriptions)) {
      entry.terminate(error)
    }
    activeSubscriptions.clear()
  }

  return {
    bindHost,
    apiVersion,
    supportedRange,

    get status(): UiSurfaceStatusV1 {
      return resolveAccess() ? 'ready' : 'unavailable'
    },

    async authenticate(authToken) {
      return authenticateToken(authToken)
    },

    async handshake(authToken) {
      const auth = await authenticateToken(authToken)
      if (!auth.ok) return auth
      const orgSummary = await buildOrganizationProjection(auth.value)
      const mode: 'personal' | 'organization' =
        orgSummary.ok ? orgSummary.value.mode : 'personal'
      return ok({
        apiVersion,
        supportedRange,
        principalId: 'bound-principal',
        mode,
      })
    },

    async query<T = unknown>(path: string, authToken: string | null) {
      const auth = await authenticateToken(authToken)
      if (!auth.ok) return auth
      const bound = auth.value

      if (path === '/sessions') {
        const sessions = await buildSessionsProjection(bound)
        if (!sessions.ok) return sessions
        return ok({ items: sessions.value } as unknown as T)
      }
      if (path === '/organization') {
        const org = await buildOrganizationProjection(bound)
        if (!org.ok) return org
        return ok(org.value as unknown as T)
      }
      if (path === '/decisions') {
        const decisions = await buildDecisionsProjection(bound, true)
        if (!decisions.ok) return decisions
        return ok({ items: decisions.value } as unknown as T)
      }
      if (path === '/ui/projection') {
        const [sessions, org, decisions] = await Promise.all([
          buildSessionsProjection(bound),
          buildOrganizationProjection(bound),
          buildDecisionsProjection(bound, false),
        ])
        if (!sessions.ok) return sessions
        if (!org.ok) return org
        if (!decisions.ok) return decisions
        const snapshot: UiProjectionSnapshotV1 = {
          apiVersion,
          mode: org.value.mode,
          principalId: 'bound-principal',
          sessions: sessions.value,
          organization: org.value,
          decisions: decisions.value,
        }
        return ok(snapshot as unknown as T)
      }
      return fail(conductableError('NOT_FOUND', 'unknown UI query path'))
    },

    async command<T = unknown>(
      path: string,
      authToken: string | null,
      payload: UiRemoteCommandPayloadV1,
    ) {
      const auth = await authenticateToken(authToken)
      if (!auth.ok) return auth
      const bound = auth.value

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
      if (
        payload.revision !== undefined &&
        (typeof payload.revision !== 'number' || !Number.isSafeInteger(payload.revision))
      ) {
        return fail(conductableError('INVALID', 'optional field "revision" must be an integer'))
      }
      if (
        payload.expectedActionDigest !== undefined &&
        typeof payload.expectedActionDigest !== 'string'
      ) {
        return fail(
          conductableError('INVALID', 'optional field "expectedActionDigest" must be a string'),
        )
      }

      const match = DECISION_RESOLVE_RE.exec(path)
      if (!match?.[1]) {
        return fail(conductableError('NOT_FOUND', 'unknown UI command path'))
      }
      const action = payload.action
      if (action !== 'approve' && action !== 'deny' && action !== 'answer') {
        return fail(
          conductableError('INVALID', 'decision command requires action: approve | deny | answer'),
        )
      }
      if (!bound.coordination) {
        warnUnavailable('coordination view is unavailable on BoundClientV1')
        return fail(conductableError('UNAVAILABLE', 'coordination service is unavailable'))
      }

      const decisionId = match[1] as DecisionId
      let revision = payload.revision
      let expectedActionDigest = payload.expectedActionDigest
      if (revision === undefined || expectedActionDigest === undefined) {
        const current = await bound.coordination.query('getDecision', { decisionId })
        if (!current.ok) return fail(toSafePublicError(current.error))
        revision = revision ?? current.value.revision
        expectedActionDigest = expectedActionDigest ?? current.value.actionDigest
      }

      const res = await bound.coordination.command('respondDecision', {
        requestId: asRequestId(payload.requestId ?? nextUiRequestId()),
        decisionId,
        revision: asRevision(revision),
        expectedActionDigest,
        decision: {
          action,
          ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
          ...(action === 'answer' ? { answer: payload.content ?? '' } : {}),
          decisionId,
        },
      })
      if (!res.ok) return fail(toSafePublicError(res.error))
      return ok(mapDecisionToSummary(res.value.decision) as unknown as T)
    },

    async subscribe(topic, authToken, listener, onInvalidated) {
      if (topic !== '/sessions' && topic !== '/organization' && topic !== '/decisions') {
        return fail(conductableError('NOT_FOUND', 'unknown UI subscription topic'))
      }
      const auth = await authenticateToken(authToken)
      if (!auth.ok) return auth
      const bound = auth.value

      // Verify binding is still live before opening domain subscription.
      const check = bound.check()
      if (!check.ok) return fail(toSafePublicError(check.error))

      let closed = false
      let domainDispose: Disposer = NOOP_DISPOSER
      let invalidationDispose: Disposer = NOOP_DISPOSER

      const cleanup = () => {
        if (closed) return
        closed = true
        activeSubscriptions.delete(entry)
        try {
          domainDispose()
        } finally {
          invalidationDispose()
        }
      }

      const entry: ActiveSubscriptionEntry = {
        authToken: authToken as string,
        terminate(error) {
          if (closed) return
          cleanup()
          onInvalidated?.(error)
        },
      }

      if (topic === '/sessions') {
        const probe = await bound.session.query('list', { limit: 1 })
        if (!probe.ok) return fail(toSafePublicError(probe.error))
        domainDispose = bound.session.subscribe({}, (ev) => {
          if (!closed) listener({ topic, event: ev })
        })
      } else if (topic === '/organization') {
        const probe = await bound.organization.query('scopes', {})
        if (!probe.ok) return fail(toSafePublicError(probe.error))
        domainDispose = bound.organization.subscribe((ev) => {
          if (!closed) listener({ topic, event: ev })
        })
      } else {
        if (!bound.coordination) {
          return fail(conductableError('UNAVAILABLE', 'coordination service is unavailable'))
        }
        const probe = await bound.coordination.query('listPendingDecisions', { limit: 1 })
        if (!probe.ok) return fail(toSafePublicError(probe.error))
        domainDispose = bound.coordination.subscribeDecisions({}, (ev) => {
          if (!closed) listener({ topic, event: ev })
        })
      }

      invalidationDispose = bound.onInvalidated(() => {
        entry.terminate(conductableError('FORBIDDEN', 'binding invalidated'))
      })
      activeSubscriptions.add(entry)

      // Re-check in case invalidation happened concurrently while subscribing.
      const postCheck = bound.check()
      if (!postCheck.ok) {
        entry.terminate(toSafePublicError(postCheck.error))
        return fail(toSafePublicError(postCheck.error))
      }

      return ok(cleanup)
    },

    revokeToken(authToken: string) {
      if (authToken && authToken.trim().length > 0) {
        revokedTokens.add(authToken)
        for (const entry of Array.from(activeSubscriptions)) {
          if (entry.authToken === authToken) {
            entry.terminate(
              conductableError('FORBIDDEN', 'authentication token has been revoked', {
                remoteCode: 'REVOKED',
              }),
            )
          }
        }
      }
    },

    dispose() {
      disposed = true
      terminateAllSubscriptions(conductableError('UNAVAILABLE', 'remote surface has been disposed'))
      revokedTokens.clear()
    },
  }
}

function createLogger(ctx: Context): UiLoggerV1 {
  const host = ctx as unknown as {
    logger?: (scope: string) => { warn?: (msg: string) => void }
  }
  const scoped = typeof host.logger === 'function' ? host.logger(name) : undefined
  return {
    warn(message: string) {
      if (typeof scoped?.warn === 'function') scoped.warn(message)
      else console.warn(message)
    },
  }
}

/**
 * Activates `@conductable/ui` inside Cordis with zero injected callbacks:
 * - Publishes `conductableUiV1` immediately (starting `'unavailable'` with a loud warning if
 *   `conductableAccessV1` is absent).
 * - Resolves `conductableAccessV1` via `ctx.inject([ACCESS_SERVICE_KEY], ...)` with `ctx.effect`
 *   cleanup so unloading or reloading `conductableAccessV1` cleanly tears down and re-wires the
 *   surface and its `remoteUi` ingress verifier.
 */
export function apply(ctx: Context, config?: UiPluginConfig): void {
  const logger = createLogger(ctx)
  const ingressId = config?.ingressId ?? REMOTE_UI_INGRESS_ID
  let activeAccess: AccessServiceV1 | undefined

  const surface = createUiRemoteSurface({
    ...(config?.bindHost !== undefined ? { bindHost: config.bindHost } : {}),
    ...(config?.allowPublicIngress !== undefined
      ? { allowPublicIngress: config.allowPublicIngress }
      : {}),
    ...(config?.apiVersion !== undefined ? { apiVersion: config.apiVersion } : {}),
    ...(config?.supportedRange !== undefined ? { supportedRange: config.supportedRange } : {}),
    ingressId,
    access: () => activeAccess,
    logger,
  })

  const cordisCtx = ctx as unknown as {
    provide?: (key: string, value?: unknown) => void
    get?: (key: string) => unknown
    set?: (key: string, value: unknown) => void
    effect?: (cb: () => () => void) => void
    inject?: (deps: readonly string[], callback: (scopedCtx: Context) => void) => void
  }

  if (typeof cordisCtx.provide === 'function') {
    cordisCtx.provide('conductableUiV1')
  }
  if (typeof cordisCtx.set === 'function') {
    cordisCtx.set('conductableUiV1', surface)
  }

  const initialAccess =
    typeof cordisCtx.get === 'function'
      ? (cordisCtx.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined)
      : undefined
  if (!initialAccess) {
    logger.warn(
      `[${name}] ${ACCESS_SERVICE_KEY} is not available; remote surface is UNAVAILABLE until access service starts`,
    )
  }

  const wireAccess = (scopedCtx: Context) => {
    const scoped = scopedCtx as unknown as {
      get?: (key: string) => unknown
      effect?: (cb: () => () => void) => void
    }
    const access =
      typeof scoped.get === 'function'
        ? (scoped.get(ACCESS_SERVICE_KEY) as AccessServiceV1 | undefined)
        : undefined
    if (!access) return
    activeAccess = access

    let disposeVerifier: Disposer | undefined
    if (config?.tokens && Object.keys(config.tokens).length > 0) {
      const tokenMap = new Map<string, EndpointRef>(Object.entries(config.tokens))
      disposeVerifier = access.register(
        'ingress',
        createRemoteUiIngressVerifier({
          id: ingressId,
          verifyToken: (token) => {
            const endpointRef = tokenMap.get(token)
            return endpointRef ? { endpointRef } : undefined
          },
        }),
      )
    }

    if (typeof scoped.effect === 'function') {
      scoped.effect(() => () => {
        disposeVerifier?.()
        if (activeAccess === access) {
          activeAccess = undefined
          logger.warn(
            `[${name}] ${ACCESS_SERVICE_KEY} unloaded; remote surface status is now UNAVAILABLE`,
          )
        }
      })
    }
  }

  if (typeof cordisCtx.inject === 'function') {
    cordisCtx.inject([ACCESS_SERVICE_KEY], wireAccess)
  } else if (initialAccess) {
    wireAccess(ctx)
  }

  if (typeof cordisCtx.effect === 'function') {
    cordisCtx.effect(() => () => {
      activeAccess = undefined
      surface.dispose()
    })
  }
}
