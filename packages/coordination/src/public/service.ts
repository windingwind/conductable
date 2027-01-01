/**
 * Bound coordination view provider (`BoundClientV1.coordination`), `CoordinationRegistryV1`,
 * terminal-state fence policy, single-flight command deduplication, and serialized outbox
 * processor for `@conductable/coordination` (R04; ADR-0007, ADR-0010).
 */
import type { AccessPrincipalV1, BoundViewProviderV1 } from '@conductable/api-v1/access'
import {
  conductableError,
  fail,
  ok,
  payloadDigest,
  type Disposer,
  type JsonValue,
  type RequestId,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  COORDINATION_ACTIONS,
  taskResourceRef,
  type CoordinationClientV1,
  type CoordinationCommandReceiptV1,
  type CoordinationCommandsV1,
  type CoordinationEventV1,
  type CoordinationQueriesV1,
  type CoordinationRegistryMapV1,
  type CoordinationRegistryV1,
  type CoordinationSubscriptionV1,
  type ReportId,
  type ReportingPolicyId,
  type ReportingPolicyV1,
  type TaskId,
} from '@conductable/api-v1/coordination'
import type { AuthorityPolicyV1, GrantId, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import {
  CoordinationRepository,
  type CoordinationOutboxRow,
  type LedgerContext,
  type RestartReconcileOptions,
  type RestartReconcileSummary,
} from '../domain/repository.js'
import { createTerminalTaskFencePolicy } from '../domain/terminal-fence-policy.js'
import { CoordinationError } from '../infra/sqlite.js'
import { executeCoordinationCommand, executeCoordinationQuery } from './command-handlers.js'
import { snapshotCommandInput, snapshotQueryInput } from './input-snapshots.js'

/**
 * Callback invoked by `delegate` to issue a task-scoped cross-team grant in `@conductable/organization`.
 * Implementations MUST issue the grant through the forwarded `delegator` principal so organization
 * authority and expiry-cap policies apply.
 */
export type IssueTaskGrantFn = (input: {
  /** Authenticated delegator principal so organization enforces delegator scope/expiry bounds. */
  readonly delegator: AccessPrincipalV1
  /** Stable idempotency key derived from `(principal.namespace, requestId)`. */
  readonly idempotencyKey: string
  readonly taskId: TaskId
  readonly scopeId: ScopeId
  readonly participantId: ParticipantId
  readonly expiresAt: string
  readonly capabilities: readonly string[]
  readonly resourceRef: string
}) => Promise<GrantId>

/** Callback invoked by the outbox worker to clean up a task-scoped grant in `@conductable/organization`. */
export type RevokeTaskGrantFn = (input: { readonly grantId: GrantId; readonly taskId: TaskId }) => Promise<void>

/** Callback invoked by the outbox worker to deliver an independent report via `@conductable/messaging`. */
export type DeliverTaskReportFn = (input: {
  readonly reportId: ReportId
  readonly taskId: TaskId
  readonly scopeId: ScopeId
  readonly recipients: readonly ParticipantId[]
}) => Promise<void>

/** Options for `createCoordinationRuntime`. */
export interface CoordinationRuntimeOptions {
  readonly repository: CoordinationRepository
  /** Fallback participant ID when `localOwner` has no organization participant designated. */
  readonly standaloneOwnerId?: ParticipantId
  /** Optional hook to issue cross-team task-scoped grants on `delegate`. */
  readonly issueTaskGrant?: IssueTaskGrantFn
  /** Optional hook to revoke task-scoped grants when draining `grant.revoke` outbox rows. */
  readonly revokeTaskGrant?: RevokeTaskGrantFn
  /** Optional hook to deliver independent reports when draining `report.deliver` outbox rows. */
  readonly deliverTaskReport?: DeliverTaskReportFn
  /** Optional callback to look up the current provider generation for a session on `startRun`/`retryAttempt`. */
  readonly getProviderGeneration?: (providerInstanceId: string) => number
}

/** Running coordination service bundle returned by `createCoordinationRuntime`. */
export interface CoordinationRuntime {
  readonly registry: CoordinationRegistryV1
  readonly viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'coordination' }>
  readonly terminalFencePolicy: AuthorityPolicyV1
  /** Publishes committed events to active live subscribers (wired into `CoordinationRepository`). */
  publishEvents(events: readonly CoordinationEventV1[]): void
  /** Drains one processable pending outbox row (`grant.revoke` or `report.deliver`); returns `'idle'` if none. */
  processOutboxOnce(): Promise<'processed' | 'idle'>
  /** Fences stale leases and marks unknown active runs/attempts `in-doubt` after host/provider restart. */
  reconcileAfterRestart(options?: RestartReconcileOptions): RestartReconcileSummary
  /** Disposes all active subscriptions and clears registered policies. */
  dispose(): void
}

interface ActiveSubscriber {
  readonly principal: AccessPrincipalV1
  readonly filter: CoordinationSubscriptionV1
  readonly listener: (event: CoordinationEventV1) => void
  queue: Promise<void>
  disposed: boolean
}

interface InFlightCommand {
  readonly digest: string
  readonly promise: Promise<ResultV1<unknown>>
}

function toBoundaryFailure(err: unknown): ResultV1<never> {
  if (err instanceof CoordinationError) return fail(err.toV1())
  return fail(conductableError('UNAVAILABLE', 'internal coordination error'))
}

function resolveActorId(principal: AccessPrincipalV1, standaloneOwnerId: ParticipantId): ParticipantId {
  if (principal.subject.kind === 'participant') return principal.subject.participantId
  return principal.subject.participantId ?? standaloneOwnerId
}

/** Creates the `@conductable/coordination` registry, bound view provider, terminal fence, and outbox processor. */
export function createCoordinationRuntime(options: CoordinationRuntimeOptions): CoordinationRuntime {
  const { repository } = options
  const standaloneOwnerId = (options.standaloneOwnerId ?? 'owner') as ParticipantId
  const reportingPolicies = new Map<ReportingPolicyId, ReportingPolicyV1>()
  const subscribers = new Set<ActiveSubscriber>()
  const inFlightCommands = new Map<string, InFlightCommand>()
  const claimedOutboxIds = new Set<string>()
  const terminalFencePolicy = createTerminalTaskFencePolicy((taskId) => repository.isTaskTerminal(taskId))

  const enqueueAuthorizedDelivery = (sub: ActiveSubscriber, events: readonly CoordinationEventV1[]): void => {
    sub.queue = sub.queue
      .then(async () => {
        for (const ev of events) {
          if (sub.disposed) return
          if (!sub.principal.check().ok) {
            sub.disposed = true
            subscribers.delete(sub)
            return
          }
          if (sub.filter.scopeId && ev.scopeId !== sub.filter.scopeId) continue
          if (sub.filter.taskId && ev.taskId !== sub.filter.taskId) continue
          const authz = await sub.principal.authorize({
            action: COORDINATION_ACTIONS.taskRead,
            scopeId: ev.scopeId,
            resourceRef: taskResourceRef(ev.taskId),
          })
          if (sub.disposed || !authz.ok) continue
          try {
            sub.listener(ev)
          } catch {
            // Isolate throwing subscriber so other listeners continue receiving events.
          }
        }
      })
      .catch(() => {
        // Isolate authorization rejection so subscriber queue stays settled.
      })
  }

  const publishEvents = (events: readonly CoordinationEventV1[]): void => {
    for (const sub of Array.from(subscribers)) {
      if (sub.disposed) continue
      if (!sub.principal.check().ok) {
        sub.disposed = true
        subscribers.delete(sub)
        continue
      }
      enqueueAuthorizedDelivery(sub, events)
    }
  }

  const registry: CoordinationRegistryV1 = {
    register<K extends keyof CoordinationRegistryMapV1>(kind: K, policy: CoordinationRegistryMapV1[K]): Disposer {
      if (kind === 'reportingPolicy') {
        const repPolicy = policy as ReportingPolicyV1
        if (reportingPolicies.has(repPolicy.id)) {
          throw conductableError('CONFLICT', `reportingPolicy '${repPolicy.id}' already registered`)
        }
        reportingPolicies.set(repPolicy.id, repPolicy)
        let active = true
        return () => {
          if (!active) return
          active = false
          if (reportingPolicies.get(repPolicy.id) === repPolicy) reportingPolicies.delete(repPolicy.id)
        }
      }
      if (kind === 'escalationPolicy') {
        throw conductableError('UNSUPPORTED', 'escalationPolicy registration is not implemented in this slice')
      }
      throw conductableError('INVALID', `unsupported coordination registration kind: ${String(kind)}`)
    },
  }

  const openBoundClient = (principal: AccessPrincipalV1): CoordinationClientV1 => ({
    query: async <K extends keyof CoordinationQueriesV1>(
      name: K,
      input: CoordinationQueriesV1[K]['input'],
    ): Promise<ResultV1<CoordinationQueriesV1[K]['output']>> => {
      const valid = principal.check()
      if (!valid.ok) return valid
      const snapped = snapshotQueryInput(name, input)
      if (!snapped.ok) return snapped
      try {
        return (await executeCoordinationQuery(principal, repository, name, snapped.value)) as ResultV1<
          CoordinationQueriesV1[K]['output']
        >
      } catch (err) {
        return toBoundaryFailure(err)
      }
    },

    command: async <K extends keyof CoordinationCommandsV1>(
      name: K,
      input: CoordinationCommandsV1[K]['input'],
    ): Promise<ResultV1<CoordinationCommandsV1[K]['output']>> => {
      const valid = principal.check()
      if (!valid.ok) return valid
      const snapped = snapshotCommandInput(name, input)
      if (!snapped.ok) return snapped
      const safeInput = snapped.value
      try {
        const actorId = resolveActorId(principal, standaloneOwnerId)
        const requestId = (safeInput as { readonly requestId: RequestId }).requestId
        const digest = await payloadDigest({ command: String(name), input: safeInput as unknown as JsonValue })
        const flightKey = `${principal.namespace}:${requestId}`
        const existingFlight = inFlightCommands.get(flightKey)
        if (existingFlight) {
          if (existingFlight.digest !== digest) {
            return fail(conductableError('CONFLICT', 'requestId already in flight with a different payload'))
          }
          const shared = await existingFlight.promise
          if (!shared.ok) return shared as ResultV1<CoordinationCommandsV1[K]['output']>
          const receipt = shared.value as CoordinationCommandReceiptV1<unknown>
          return ok({ ...receipt, replayed: true }) as ResultV1<CoordinationCommandsV1[K]['output']>
        }

        const ledger: LedgerContext = {
          namespace: principal.namespace,
          requestId,
          commandName: String(name),
          payloadDigest: digest,
        }
        const promise = executeCoordinationCommand({
          principal,
          actorId,
          ledger,
          repository,
          reportingPolicies,
          options,
          name,
          input: safeInput,
        }).catch((err: unknown) => toBoundaryFailure(err))

        inFlightCommands.set(flightKey, { digest, promise })
        try {
          return (await promise) as ResultV1<CoordinationCommandsV1[K]['output']>
        } finally {
          inFlightCommands.delete(flightKey)
        }
      } catch (err) {
        return toBoundaryFailure(err)
      }
    },

    subscribe(filter: CoordinationSubscriptionV1, listener: (event: CoordinationEventV1) => void): Disposer {
      if (!principal.check().ok) return () => undefined
      const sub: ActiveSubscriber = { principal, filter, listener, queue: Promise.resolve(), disposed: false }
      subscribers.add(sub)
      const unwatch = principal.onInvalidated(() => {
        sub.disposed = true
        subscribers.delete(sub)
      })
      if (filter.after) {
        enqueueAuthorizedDelivery(sub, repository.listEventsAfter(filter))
      }
      return () => {
        if (sub.disposed) return
        sub.disposed = true
        subscribers.delete(sub)
        unwatch()
      }
    },

    subscribeDecisions(): Disposer {
      // Decision event streaming is implemented in the ADR-0011 decisions slice.
      return () => undefined
    },
  })

  const viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'coordination' }> = {
    kind: 'coordination',
    open: openBoundClient,
  }

  const processOutboxOnce = async (): Promise<'processed' | 'idle'> => {
    const pending = repository.listPendingOutbox()
    const next = pending.find(
      (row) => !claimedOutboxIds.has(row.id) && hasOutboxHandler(row.kind, options),
    )
    if (!next) return 'idle'
    claimedOutboxIds.add(next.id)
    try {
      await drainOutboxRow(next, repository, options)
      return 'processed'
    } finally {
      claimedOutboxIds.delete(next.id)
    }
  }

  return {
    registry,
    viewProvider,
    terminalFencePolicy,
    publishEvents,
    processOutboxOnce,
    reconcileAfterRestart: (opts) => repository.reconcileAfterRestart(opts),
    dispose: () => {
      for (const sub of subscribers) sub.disposed = true
      subscribers.clear()
      reportingPolicies.clear()
      inFlightCommands.clear()
      claimedOutboxIds.clear()
    },
  }
}

function hasOutboxHandler(
  kind: CoordinationOutboxRow['kind'],
  options: CoordinationRuntimeOptions,
): boolean {
  if (kind === 'grant.revoke') return typeof options.revokeTaskGrant === 'function'
  if (kind === 'report.deliver') return typeof options.deliverTaskReport === 'function'
  return false
}

async function drainOutboxRow(
  row: CoordinationOutboxRow,
  repository: CoordinationRepository,
  options: CoordinationRuntimeOptions,
): Promise<void> {
  if (row.kind === 'grant.revoke') {
    if (!options.revokeTaskGrant) return
    const grantId = row.payload['grantId'] as GrantId
    await options.revokeTaskGrant({ grantId, taskId: row.taskId })
    repository.markOutboxCompleted(row.id)
    return
  }
  if (row.kind === 'report.deliver') {
    if (!options.deliverTaskReport) return
    const reportId = row.payload['reportId'] as ReportId
    const scopeId = row.payload['scopeId'] as ScopeId
    const recipients = (row.payload['recipients'] as readonly ParticipantId[]) ?? []
    await options.deliverTaskReport({ reportId, taskId: row.taskId, scopeId, recipients })
    repository.markOutboxCompleted(row.id, reportId)
  }
}
