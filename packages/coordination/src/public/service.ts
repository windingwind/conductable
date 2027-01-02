/**
 * Bound coordination view provider (`BoundClientV1.coordination`), `CoordinationRegistryV1`,
 * terminal-state fence policy, single-flight command deduplication, and serialized outbox
 * processor for `@conductable/coordination` (R04; ADR-0007, ADR-0010).
 */
import type { AccessPrincipalV1, BoundViewProviderV1 } from '@conductable/api-v1/access'
import {
  conductableError,
  fail,
  isConductableErrorV1,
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
  type DecisionCommandReceiptV1,
  type DecisionEventFilterV1,
  type DecisionEventListenerV1,
  type DecisionId,
  type EscalationPolicyV1,
  type ReportId,
  type ReportingPolicyId,
  type ReportingPolicyV1,
  type TaskId,
} from '@conductable/api-v1/coordination'
import type { AuthorityPolicyV1, GrantId, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { RuntimeEventV1, SessionClientV1 } from '@conductable/api-v1/session'
import type { BoundApplyContext } from '../domain/decision-apply.js'
import type {
  DecisionCommandName,
  DecisionQueryName,
  DecisionServiceHandle,
} from '../domain/decision-types.js'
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
  /** Optional ADR-0011 Decision service composed into `BoundClientV1.coordination` and `register('escalationPolicy')`. */
  readonly decisionService?: DecisionServiceHandle
  /** Optional session view resolver for approving-principal Decision apply dispatch & reconciliation. */
  readonly resolveSessionClient?: (principal: AccessPrincipalV1) => SessionClientV1 | undefined
  /** Optional subscription hook forwarding `request.closed` session events to `decisionService.handleSessionEvent`. */
  readonly subscribeSessionEvents?: (listener: (event: RuntimeEventV1) => void) => Disposer
  /** When `false`, defers Decision `dispatchApply` to `processOutboxOnce()` instead of dispatching on `respondDecision`. */
  /** Optional predicate gating immediate Decision apply dispatch during Boot 2 recovery (ADR-0012). */
  readonly isDecisionDispatchAllowed?: () => boolean
  readonly autoDispatchDecisionApply?: boolean
  /** Optional hook invoked when an outbox delivery throws (tracks stuck rows and marks degraded). */
  readonly onOutboxFailure?: (row: CoordinationOutboxRow, err: unknown, attempts: number) => void
  /** Optional hook invoked when pending outbox rows have no available handler. */
  readonly onOutboxStuck?: (row: CoordinationOutboxRow) => void
  /** Optional hook invoked after a `report.deliver` row completes, with remaining pending report count. */
  readonly onOutboxRecovered?: (pendingReportDeliverCount: number) => void
}

/** Running coordination service bundle returned by `createCoordinationRuntime`. */
export interface CoordinationRuntime {
  readonly registry: CoordinationRegistryV1
  readonly viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'coordination' }>
  readonly terminalFencePolicy: AuthorityPolicyV1
  /** Publishes committed events to active live subscribers (wired into `CoordinationRepository`). */
  publishEvents(events: readonly CoordinationEventV1[]): void
  /** Drains one processable pending outbox row (`grant.revoke` or `report.deliver`); returns `'idle'` if none. */
  processOutboxOnce(options?: { readonly ignoreBackoff?: boolean }): Promise<'processed' | 'idle'>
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

const DECISION_QUERY_NAMES = new Set<string>([
  'listPendingDecisions',
  'getDecision',
  'explainDecisionRoute',
])

const DECISION_COMMAND_NAMES = new Set<string>([
  'requestDecision',
  'respondDecision',
  'escalateDecision',
  'cancelDecision',
  'reconcileDecision',
])

function toBoundaryFailure(err: unknown): ResultV1<never> {
  if (err instanceof CoordinationError) return fail(err.toV1())
  if (isConductableErrorV1(err)) return fail(err)
  return fail(conductableError('UNAVAILABLE', 'internal coordination error'))
}

function decisionRequestKey(sessionId: string, nativeRequestId: string, generation: number): string {
  return `${sessionId}:${nativeRequestId}:${generation}`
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
  const outboxRetryAt = new Map<string, number>()
  const approverByDecision = new Map<
    DecisionId,
    { readonly ctx: BoundApplyContext; readonly reqKey: string; readonly unwatch: Disposer }
  >()
  const approverByRequest = new Map<string, BoundApplyContext>()
  const pendingDecisionDispatch = new Set<DecisionId>()
  const terminalFencePolicy = createTerminalTaskFencePolicy((taskId) => repository.isTaskTerminal(taskId))

  const removeApproverContext = (decisionId: DecisionId): void => {
    pendingDecisionDispatch.delete(decisionId)
    const entry = approverByDecision.get(decisionId)
    if (!entry) return
    approverByDecision.delete(decisionId)
    if (approverByRequest.get(entry.reqKey) === entry.ctx) {
      approverByRequest.delete(entry.reqKey)
    }
    entry.unwatch()
  }

  const recordApproverContext = (
    decisionId: DecisionId,
    reqKey: string,
    ctx: BoundApplyContext,
    enqueueDispatch: boolean,
  ): void => {
    removeApproverContext(decisionId)
    const unwatch = ctx.principal.onInvalidated(() => removeApproverContext(decisionId))
    approverByDecision.set(decisionId, { ctx, reqKey, unwatch })
    approverByRequest.set(reqKey, ctx)
    if (enqueueDispatch) pendingDecisionDispatch.add(decisionId)
  }

  const unsubSessionEvents: Disposer | undefined =
    options.decisionService && options.subscribeSessionEvents
      ? options.subscribeSessionEvents((event) => {
          if (event.kind !== 'request.closed' || !options.decisionService) return
          const reqKey = decisionRequestKey(event.sessionRef.id, event.nativeRequestId, event.requestGeneration)
          const approver = approverByRequest.get(reqKey)
          for (const [decId, entry] of approverByDecision.entries()) {
            if (entry.reqKey === reqKey) pendingDecisionDispatch.delete(decId)
          }
          void options.decisionService.handleSessionEvent(event, approver).catch(() => undefined)
        })
      : undefined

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
        if (!options.decisionService) {
          throw conductableError('UNAVAILABLE', 'decision service is not configured')
        }
        return options.decisionService.registerPolicy(policy as EscalationPolicyV1)
      }
      throw conductableError('INVALID', `unsupported coordination registration kind: ${String(kind)}`)
    },
  }

  const openBoundClient = (principal: AccessPrincipalV1): CoordinationClientV1 => {
    const decisionView = options.decisionService?.openView(principal)
    return {
    query: async <K extends keyof CoordinationQueriesV1>(
      name: K,
      input: CoordinationQueriesV1[K]['input'],
    ): Promise<ResultV1<CoordinationQueriesV1[K]['output']>> => {
      const valid = principal.check()
      if (!valid.ok) return valid
      if (DECISION_QUERY_NAMES.has(String(name))) {
        if (!decisionView) {
          return fail(conductableError('UNAVAILABLE', 'decision service is not configured'))
        }
        try {
          return (await decisionView.query(name as DecisionQueryName, input as never)) as ResultV1<
            CoordinationQueriesV1[K]['output']
          >
        } catch (err) {
          return toBoundaryFailure(err)
        }
      }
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
      if (DECISION_COMMAND_NAMES.has(String(name))) {
        if (!decisionView) {
          return fail(conductableError('UNAVAILABLE', 'decision service is not configured'))
        }
        try {
          const res = await decisionView.command(name as DecisionCommandName, input as never)
          if (
            name === 'respondDecision' &&
            res.ok &&
            options.decisionService &&
            options.resolveSessionClient
          ) {
            const receipt = res.value as DecisionCommandReceiptV1
            const dec = receipt.decision
            if (!receipt.replayed && dec.applyState === 'pending' && (dec.status === 'approved' || dec.status === 'denied')) {
              const session = options.resolveSessionClient(principal)
              if (session) {
                const ctx: BoundApplyContext = { principal, session }
                const reqKey = decisionRequestKey(dec.target.id, dec.nativeRequestId, dec.sessionGeneration)
                const autoDispatch =
                  options.autoDispatchDecisionApply !== false &&
                  (options.isDecisionDispatchAllowed ? options.isDecisionDispatchAllowed() : true)
                recordApproverContext(dec.id, reqKey, ctx, !autoDispatch)
                if (autoDispatch) {
                  const applied = await options.decisionService.dispatchApply(dec.id, ctx)
                  if (applied.ok) {
                    if (applied.value.applyState === 'applied' || applied.value.applyState === 'not-applied') {
                      removeApproverContext(dec.id)
                    }
                    return ok({ ...receipt, decision: applied.value }) as ResultV1<
                      CoordinationCommandsV1[K]['output']
                    >
                  }
                }
              }
            }
          }
          return res as ResultV1<CoordinationCommandsV1[K]['output']>
        } catch (err) {
          return toBoundaryFailure(err)
        }
      }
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

    subscribeDecisions(filter: DecisionEventFilterV1, listener: DecisionEventListenerV1): Disposer {
      if (!decisionView) return () => undefined
      return decisionView.subscribeDecisions(filter, listener)
    },
    }
  }

  const viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'coordination' }> = {
    kind: 'coordination',
    open: openBoundClient,
  }

  const processOutboxOnce = async (
    pollOptions?: { readonly ignoreBackoff?: boolean },
  ): Promise<'processed' | 'idle'> => {
    const ignoreBackoff = pollOptions?.ignoreBackoff === true
    const nowMs = Date.now()
    const pending = repository.listPendingOutbox()
    const next = pending.find(
      (row) =>
        !claimedOutboxIds.has(row.id) &&
        hasOutboxHandler(row.kind, options) &&
        (ignoreBackoff || (outboxRetryAt.get(row.id) ?? 0) <= nowMs),
    )
    if (next) {
      claimedOutboxIds.add(next.id)
      try {
        await drainOutboxRow(next, repository, options)
        outboxRetryAt.delete(next.id)
        if (next.kind === 'report.deliver') {
          const remainingReports = repository
            .listPendingOutbox()
            .filter((r) => r.kind === 'report.deliver').length
          options.onOutboxRecovered?.(remainingReports)
        }
        return 'processed'
      } catch (err) {
        const attempts = repository.recordOutboxFailure(next.id)
        const backoffMs = Math.min(100, 25 * 2 ** Math.min(attempts - 1, 2))
        outboxRetryAt.set(next.id, Date.now() + backoffMs)
        options.onOutboxFailure?.(next, err, attempts)
        throw err
      } finally {
        claimedOutboxIds.delete(next.id)
      }
    }
    const unhandled = pending.find((row) => !claimedOutboxIds.has(row.id) && !hasOutboxHandler(row.kind, options))
    if (unhandled) {
      options.onOutboxStuck?.(unhandled)
    }
    if (options.decisionService) {
      for (const decisionId of Array.from(pendingDecisionDispatch)) {
        if (claimedOutboxIds.has(decisionId)) continue
        pendingDecisionDispatch.delete(decisionId)
        const entry = approverByDecision.get(decisionId)
        if (!entry) continue
        claimedOutboxIds.add(decisionId)
        try {
          const applied = await options.decisionService.dispatchApply(decisionId, entry.ctx)
          if (applied.ok && (applied.value.applyState === 'applied' || applied.value.applyState === 'not-applied')) {
            removeApproverContext(decisionId)
          }
          return 'processed'
        } finally {
          claimedOutboxIds.delete(decisionId)
        }
      }
    }
    return 'idle'
  }

  return {
    registry,
    viewProvider,
    terminalFencePolicy,
    publishEvents,
    processOutboxOnce,
    reconcileAfterRestart: (opts) => repository.reconcileAfterRestart(opts),
    dispose: () => {
      unsubSessionEvents?.()
      pendingDecisionDispatch.clear()
      for (const id of Array.from(approverByDecision.keys())) removeApproverContext(id)
      approverByRequest.clear()
      for (const sub of subscribers) sub.disposed = true
      subscribers.clear()
      reportingPolicies.clear()
      inFlightCommands.clear()
      claimedOutboxIds.clear()
      outboxRetryAt.clear()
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
