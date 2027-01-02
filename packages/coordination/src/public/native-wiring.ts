/**
 * Native Cordis `ctx.inject` production wiring for `@conductable/coordination` (D326 PI-01).
 *
 * Resolves sibling native services (`conductableAccessV1`, `conductableSessionV1`,
 * `conductableOrganizationV1`, `conductableMessagingV1`) directly via `ctx.inject` with full
 * `effect` cleanup and automatic re-wiring on service reload. Every missing dependency logs a
 * loud warning, marks plugin health `'degraded'`, and returns/throws `UNAVAILABLE` (never silent
 * no-op). Explicit config callbacks remain supported as test seams.
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  ACCESS_SERVICE_KEY,
  type AccessPrincipalV1,
  type AccessServiceV1,
  type BoundClientV1,
} from '@conductable/api-v1/access'
import {
  asRequestId,
  conductableError,
  fail,
  ok,
  type Disposer,
  type IsoTimestamp,
  type ResultV1,
} from '@conductable/api-v1/common'
import { taskResourceRef, type CoordinationRegistryV1 } from '@conductable/api-v1/coordination'
import { MESSAGING_SERVICE_KEY, type MessagingRegistryV1 } from '@conductable/api-v1/messaging'
import {
  ORGANIZATION_SERVICE_KEY,
  type AuthorityPolicyV1,
  type GrantId,
  type OrganizationRegistryV1,
} from '@conductable/api-v1/organization'
import {
  SESSION_SERVICE_KEY,
  type RuntimeEventV1,
  type SessionClientV1,
  type SessionRegistryV1,
} from '@conductable/api-v1/session'
import type { NativeRequestVerifier } from '../domain/decision-service.js'
import type { CoordinationOutboxRow } from '../domain/repository.js'
import type { DeliverTaskReportFn, IssueTaskGrantFn, RevokeTaskGrantFn } from './service.js'
import { classifySafeErrorLabel } from './safe-error-label.js'

/** Native sibling service dependency names tracked by `@conductable/coordination` health status. */
export type CoordinationDependencyName = 'access' | 'session' | 'organization' | 'messaging'

/** Observable runtime health status of `@conductable/coordination` (D326 PI-01). */
export interface CoordinationHealthStatus {
  readonly status: 'healthy' | 'degraded'
  readonly unavailableDependencies: readonly CoordinationDependencyName[]
  readonly stuckReportDeliverCount: number
  readonly lastOutboxError?: string
}

interface SessionServiceWithView extends SessionRegistryV1 {
  openView?(principal: AccessPrincipalV1): SessionClientV1
}

interface AccessServiceWithSecret extends AccessServiceV1 {
  getOwnerSecret?: () => string
}

interface CordisInjectCapable {
  [ACCESS_SERVICE_KEY]?: AccessServiceWithSecret
  [SESSION_SERVICE_KEY]?: SessionServiceWithView
  [ORGANIZATION_SERVICE_KEY]?: OrganizationRegistryV1
  [MESSAGING_SERVICE_KEY]?: MessagingRegistryV1
  get?: (key: string) => unknown
  inject?: (deps: readonly string[], callback: (subCtx: Context) => void) => { dispose?: () => void } | void
  logger?: { warn?: (msg: string) => void }
}

const healthByRegistry = new WeakMap<CoordinationRegistryV1, () => CoordinationHealthStatus>()

/** Reads the current health/degraded status for a mounted `@conductable/coordination` registry. */
export function getCoordinationHealthStatus(
  registry: CoordinationRegistryV1,
): CoordinationHealthStatus | undefined {
  return healthByRegistry.get(registry)?.()
}

/** Registers the health-status reader for a mounted registry (called by `apply()`). */
export function bindCoordinationHealthStatus(
  registry: CoordinationRegistryV1,
  reader: () => CoordinationHealthStatus,
): Disposer {
  healthByRegistry.set(registry, reader)
  return () => {
    if (healthByRegistry.get(registry) === reader) healthByRegistry.delete(registry)
  }
}

/** Native service wiring handle returned by `createCoordinationNativeWiring`. */
export interface CoordinationNativeWiring {
  readonly verifyNativeRequest: NativeRequestVerifier
  readonly resolveSessionClient: (principal: AccessPrincipalV1) => SessionClientV1 | undefined
  readonly subscribeSessionEvents: (listener: (event: RuntimeEventV1) => void) => Disposer
  readonly issueTaskGrant: IssueTaskGrantFn
  readonly revokeTaskGrant: RevokeTaskGrantFn
  readonly deliverTaskReport: DeliverTaskReportFn
  readonly onOutboxFailure: (row: CoordinationOutboxRow, err: unknown, attempts: number) => void
  readonly onOutboxStuck: (row: CoordinationOutboxRow) => void
  readonly onOutboxRecovered: (pendingReportDeliverCount: number) => void
  attachTerminalFencePolicy(policy: AuthorityPolicyV1): void
  getHealthStatus(): CoordinationHealthStatus
  dispose(): void
}

function deterministicGrantPrefix(idempotencyKey: string): string {
  const hash = createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)
  return `grant_coord_${hash}`
}

function extractGrantPrefix(grantId: string): string | undefined {
  const match = /^(grant_coord_[0-9a-f]{24})_\d+$/.exec(grantId)
  return match?.[1]
}

/**
 * Wires `@conductable/coordination` production defaults directly to native sibling services via
 * Cordis `ctx.inject`, with automatic cleanup and re-wiring on service reloads.
 */
export function createCoordinationNativeWiring(ctx: Context): CoordinationNativeWiring {
  const host = ctx as unknown as CordisInjectCapable
  const disposers: Array<() => void> = []
  const sessionEventListeners = new Set<(event: RuntimeEventV1) => void>()
  const stuckReportIds = new Set<string>()
  const warnedMissingDeps = new Set<CoordinationDependencyName>()

  let accessService: AccessServiceWithSecret | undefined
  let sessionService: SessionServiceWithView | undefined
  let organizationService: OrganizationRegistryV1 | undefined
  let messagingService: MessagingRegistryV1 | undefined
  let terminalFencePolicy: AuthorityPolicyV1 | undefined
  let disposeFencePolicy: (() => void) | undefined
  let ownerClientPromise: Promise<BoundClientV1 | undefined> | undefined
  let ownerClientGen = 0
  let ownerSessionUnsub: Disposer | undefined
  let sessionSubGen = 0
  let lastOutboxError: string | undefined
  let disposed = false

  const warn = (message: string): void => {
    try { host.logger?.warn?.(message) } catch { /* isolate logger failure */ }
  }

  const warnMissingDep = (dep: CoordinationDependencyName, operation: string): void => {
    if (!warnedMissingDeps.has(dep)) {
      warnedMissingDeps.add(dep)
      warn(`conductable-coordination: dependency '${dep}' is UNAVAILABLE during ${operation}`)
    }
  }

  const resetOwnerClientCache = (): void => {
    ownerClientGen += 1
    ownerClientPromise = undefined
  }

  const resetOwnerSessionSubscription = (): void => {
    sessionSubGen += 1
    if (ownerSessionUnsub) {
      try { ownerSessionUnsub() } catch { /* ignore */ }
      ownerSessionUnsub = undefined
    }
  }

  const getOwnerClient = async (): Promise<BoundClientV1 | undefined> => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (disposed || !accessService || typeof accessService.getOwnerSecret !== 'function') return undefined
      const gen = ownerClientGen
      if (!ownerClientPromise) {
        const boundAccess = accessService
        ownerClientPromise = boundAccess
          .authenticate({ kind: 'localOwner', secret: boundAccess.getOwnerSecret!() })
          .then((res) => (res.ok ? res.value : undefined))
          .catch(() => undefined)
      }
      const pending = ownerClientPromise
      const client = await pending
      if (disposed) return undefined
      if (gen !== ownerClientGen) continue
      if (!client) {
        if (ownerClientPromise === pending) ownerClientPromise = undefined
        return undefined
      }
      return client
    }
    return undefined
  }

  const ensureOwnerSessionSubscription = (): void => {
    if (disposed || ownerSessionUnsub || sessionEventListeners.size === 0 || !sessionService || !accessService) {
      return
    }
    const subGen = sessionSubGen
    void getOwnerClient().then((owner) => {
      if (disposed || subGen !== sessionSubGen || ownerSessionUnsub || sessionEventListeners.size === 0 || !owner?.session) return
      ownerSessionUnsub = owner.session.subscribe({ kinds: ['request.closed'] }, (event) => {
        for (const listener of Array.from(sessionEventListeners)) {
          try { listener(event) } catch { /* isolate throwing listener */ }
        }
      })
    })
  }

  const wireFencePolicy = (): void => {
    if (disposeFencePolicy) {
      try { disposeFencePolicy() } catch { /* ignore */ }
      disposeFencePolicy = undefined
    }
    if (!disposed && organizationService && terminalFencePolicy) {
      disposeFencePolicy = organizationService.register('policy', terminalFencePolicy)
    }
  }

  const watchService = <T>(
    key: string,
    onBind: (svc: T) => void,
    onUnbind: () => void,
  ): void => {
    if (typeof host.inject === 'function') {
      const fork = host.inject([key], (subCtx) => {
        const sub = subCtx as unknown as Record<string, unknown> & { get?: (k: string) => unknown }
        const svc = (sub[key] ?? sub.get?.(key)) as T | undefined
        if (!svc) return
        onBind(svc)
        subCtx.effect(() => () => {
          onUnbind()
        })
      })
      if (fork && typeof fork.dispose === 'function') {
        disposers.push(() => fork.dispose?.())
      }
    } else {
      const svc = ((host as Record<string, unknown>)[key] ?? host.get?.(key)) as T | undefined
      if (svc) onBind(svc)
    }
  }

  watchService<AccessServiceWithSecret>(
    ACCESS_SERVICE_KEY,
    (svc) => { accessService = svc; warnedMissingDeps.delete('access'); resetOwnerClientCache(); resetOwnerSessionSubscription(); ensureOwnerSessionSubscription() },
    () => { accessService = undefined; resetOwnerClientCache(); resetOwnerSessionSubscription() },
  )
  watchService<SessionServiceWithView>(
    SESSION_SERVICE_KEY,
    (svc) => { sessionService = svc; warnedMissingDeps.delete('session'); resetOwnerClientCache(); resetOwnerSessionSubscription(); ensureOwnerSessionSubscription() },
    () => { sessionService = undefined; resetOwnerClientCache(); resetOwnerSessionSubscription() },
  )
  watchService<OrganizationRegistryV1>(
    ORGANIZATION_SERVICE_KEY,
    (svc) => { organizationService = svc; warnedMissingDeps.delete('organization'); resetOwnerClientCache(); wireFencePolicy() },
    () => { organizationService = undefined; resetOwnerClientCache(); wireFencePolicy() },
  )
  watchService<MessagingRegistryV1>(
    MESSAGING_SERVICE_KEY,
    (svc) => { messagingService = svc; warnedMissingDeps.delete('messaging'); resetOwnerClientCache() },
    () => { messagingService = undefined; resetOwnerClientCache() },
  )

  const verifyNativeRequest: NativeRequestVerifier = async (input): Promise<ResultV1<void>> => {
    if (!sessionService) {
      warnMissingDep('session', 'verifyNativeRequest')
      return fail(conductableError('UNAVAILABLE', 'Session service is unavailable for native request verification'))
    }
    const owner = await getOwnerClient()
    if (!owner?.session) {
      warnMissingDep('access', 'verifyNativeRequest')
      return fail(conductableError('UNAVAILABLE', 'Access/session view is unavailable for native request verification'))
    }
    const obs = await owner.session.query('get', { sessionId: input.target.id })
    if (!obs.ok) return obs
    if (
      obs.value.ref.providerInstanceId !== input.target.providerInstanceId ||
      obs.value.ref.nativeId !== input.target.nativeId
    ) {
      return fail(conductableError('CONFLICT', 'Target session identity mismatch during native request verification'))
    }
    const match = obs.value.pendingRequests.find((r) => r.nativeRequestId === input.nativeRequestId)
    if (!match) {
      return fail(conductableError('NOT_FOUND', `Native request '${input.nativeRequestId}' is not pending on target session`))
    }
    if (match.status === 'expired') {
      return fail(conductableError('EXPIRED', `Native request '${input.nativeRequestId}' has expired`))
    }
    if (match.status !== 'pending') {
      return fail(conductableError('CONFLICT', `Native request '${input.nativeRequestId}' is not live (${match.status})`))
    }
    if (match.actionDigest !== input.actionDigest || match.generation !== input.sessionGeneration) {
      return fail(conductableError('CONFLICT', `Native request '${input.nativeRequestId}' digest or generation mismatch`))
    }
    return ok(undefined)
  }

  const resolveSessionClient = (principal: AccessPrincipalV1): SessionClientV1 | undefined => {
    if (!sessionService || typeof sessionService.openView !== 'function') {
      warnMissingDep('session', 'resolveSessionClient')
      return undefined
    }
    return sessionService.openView(principal)
  }

  const subscribeSessionEvents = (listener: (event: RuntimeEventV1) => void): Disposer => {
    sessionEventListeners.add(listener)
    ensureOwnerSessionSubscription()
    return () => {
      sessionEventListeners.delete(listener)
      if (sessionEventListeners.size === 0 && ownerSessionUnsub) {
        ownerSessionUnsub()
        ownerSessionUnsub = undefined
      }
    }
  }

  const issueTaskGrant: IssueTaskGrantFn = async (input) => {
    if (!organizationService) {
      warnMissingDep('organization', 'issueTaskGrant')
      throw conductableError('UNAVAILABLE', 'Organization service is unavailable for task grant issuance')
    }
    const owner = await getOwnerClient()
    if (!owner?.organization) {
      warnMissingDep('access', 'issueTaskGrant')
      throw conductableError('UNAVAILABLE', 'Organization bound view is unavailable for task grant issuance')
    }
    const prefix = deterministicGrantPrefix(input.idempotencyKey)
    const primaryGrantId = `${prefix}_0` as GrantId
    const res = await owner.organization.command('commit', {
      requestId: asRequestId(`coord_grant_issue_${prefix}`),
      changes: input.capabilities.map((capability, idx) => ({
        kind: 'grantCapability' as const,
        id: `${prefix}_${idx}` as GrantId,
        principalId: input.participantId,
        capability,
        scopeId: input.scopeId,
        resourceRef: input.resourceRef,
        expiresAt: input.expiresAt as IsoTimestamp,
      })),
    })
    if (!res.ok) throw res.error
    return primaryGrantId
  }

  const revokeTaskGrant: RevokeTaskGrantFn = async (input) => {
    if (!organizationService) {
      warnMissingDep('organization', 'revokeTaskGrant')
      throw conductableError('UNAVAILABLE', 'Organization service is unavailable for task grant revocation')
    }
    const owner = await getOwnerClient()
    if (!owner?.organization) {
      warnMissingDep('access', 'revokeTaskGrant')
      throw conductableError('UNAVAILABLE', 'Organization bound view is unavailable for task grant revocation')
    }
    const prefix = extractGrantPrefix(input.grantId)
    const idsToRevoke = new Set<GrantId>([input.grantId])
    if (prefix) {
      const targetRes = taskResourceRef(input.taskId)
      let cursor: string | undefined
      let completedEnumeration = false
      for (let page = 0; page < 50; page += 1) {
        const grantsRes = await owner.organization.query('grants', cursor ? { cursor: cursor as never, limit: 200 } : { limit: 200 })
        if (!grantsRes.ok) throw grantsRes.error
        for (const g of grantsRes.value.items) {
          if (g.resourceRef === targetRes && g.id.startsWith(`${prefix}_`)) idsToRevoke.add(g.id)
        }
        if (!grantsRes.value.nextCursor) {
          completedEnumeration = true
          break
        }
        cursor = grantsRes.value.nextCursor
      }
      if (!completedEnumeration) {
        throw conductableError('UNAVAILABLE', 'Task grant enumeration exceeded pagination limit before completion')
      }
    }
    const res = await owner.organization.command('commit', {
      requestId: asRequestId(`coord_grant_revoke_${input.taskId}_${input.grantId}`),
      changes: Array.from(idsToRevoke).map((grantId) => ({ kind: 'revokeGrant' as const, grantId })),
    })
    if (!res.ok && res.error.code !== 'NOT_FOUND') throw res.error
  }

  const deliverTaskReport: DeliverTaskReportFn = async (input) => {
    if (!messagingService) {
      warnMissingDep('messaging', 'deliverTaskReport')
      throw conductableError('UNAVAILABLE', 'Messaging service is unavailable for task report delivery')
    }
    const owner = await getOwnerClient()
    if (!owner?.messaging) {
      warnMissingDep('access', 'deliverTaskReport')
      throw conductableError('UNAVAILABLE', 'Messaging bound view is unavailable for task report delivery')
    }
    for (const recipient of input.recipients) {
      const res = await owner.messaging.command('send', {
        requestId: asRequestId(`coord_report_${input.reportId}_${recipient}`),
        to: recipient,
        scopeId: input.scopeId,
        taskId: input.taskId,
        kind: 'report',
        content: [{ kind: 'text', text: `Task report ${input.reportId} for task ${input.taskId}` }],
        delivery: 'inbox',
      })
      if (!res.ok) throw res.error
    }
  }

  const getHealthStatus = (): CoordinationHealthStatus => {
    const unavailable: CoordinationDependencyName[] = []
    if (!accessService) unavailable.push('access')
    if (!sessionService) unavailable.push('session')
    if (!organizationService) unavailable.push('organization')
    if (!messagingService) unavailable.push('messaging')
    const degraded = unavailable.length > 0 || stuckReportIds.size > 0
    return {
      status: degraded ? 'degraded' : 'healthy',
      unavailableDependencies: unavailable,
      stuckReportDeliverCount: stuckReportIds.size,
      ...(lastOutboxError ? { lastOutboxError } : {}),
    }
  }

  return {
    verifyNativeRequest,
    resolveSessionClient,
    subscribeSessionEvents,
    issueTaskGrant,
    revokeTaskGrant,
    deliverTaskReport,
    onOutboxFailure(row, err, attempts) {
      if (row.kind === 'report.deliver') stuckReportIds.add(row.id)
      const label = classifySafeErrorLabel(err)
      lastOutboxError = `${row.kind}:${label}`
      warn(`conductable-coordination degraded: outbox row ${row.id} (${row.kind}) failed (attempts=${attempts}): ${label}`)
    },
    onOutboxStuck(row) {
      if (row.kind === 'report.deliver') stuckReportIds.add(row.id)
      lastOutboxError = `${row.kind}:UNAVAILABLE`
      warn(`conductable-coordination degraded: outbox row ${row.id} (${row.kind}) has no available handler`)
    },
    onOutboxRecovered(pendingReportDeliverCount) {
      if (pendingReportDeliverCount === 0) {
        stuckReportIds.clear()
        lastOutboxError = undefined
      }
    },
    attachTerminalFencePolicy(policy) {
      terminalFencePolicy = policy
      wireFencePolicy()
    },
    getHealthStatus,
    dispose() {
      disposed = true
      if (disposeFencePolicy) {
        try { disposeFencePolicy() } catch { /* best-effort */ }
        disposeFencePolicy = undefined
      }
      resetOwnerClientCache()
      resetOwnerSessionSubscription()
      sessionEventListeners.clear()
      for (const dispose of disposers.splice(0)) {
        try { dispose() } catch { /* best-effort */ }
      }
    },
  }
}
