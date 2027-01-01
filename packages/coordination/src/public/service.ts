/**
 * Bound coordination view provider (`BoundClientV1.coordination`), `CoordinationRegistryV1`,
 * terminal-state fence policy, and outbox processor for `@conductable/coordination` (R04; ADR-0007, ADR-0010).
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
  validateCompleteTaskInput,
  validateCreateTaskInput,
  validateRetryAttemptInput,
  validateRfc3339Timestamp,
  type CoordinationClientV1,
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
import { paginateRecords } from '../domain/repository-records.js'
import { createTerminalTaskFencePolicy } from '../domain/terminal-fence-policy.js'
import { CoordinationError } from '../infra/sqlite.js'

/** Callback invoked by `delegate` to issue a task-scoped cross-team grant in `@conductable/organization`. */
export type IssueTaskGrantFn = (input: {
  /** Authenticated delegator principal so organization enforces delegator scope/expiry bounds. */
  readonly delegator: AccessPrincipalV1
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
  /** Drains one pending outbox row (`grant.revoke` or `report.deliver`); returns `'idle'` when empty. */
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
      try {
        return (await executeQuery(principal, repository, name, input)) as ResultV1<CoordinationQueriesV1[K]['output']>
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
      try {
        const actorId = resolveActorId(principal, standaloneOwnerId)
        const digest = await payloadDigest({ command: String(name), input: input as unknown as JsonValue })
        const ledger: LedgerContext = {
          namespace: principal.namespace,
          requestId: (input as { readonly requestId: RequestId }).requestId,
          commandName: String(name),
          payloadDigest: digest,
        }
        return (await executeCommand({
          principal,
          actorId,
          ledger,
          repository,
          reportingPolicies,
          options,
          name,
          input,
        })) as ResultV1<CoordinationCommandsV1[K]['output']>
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
  })

  const viewProvider: Extract<BoundViewProviderV1, { readonly kind: 'coordination' }> = {
    kind: 'coordination',
    open: openBoundClient,
  }

  const processOutboxOnce = async (): Promise<'processed' | 'idle'> => {
    const pending = repository.listPendingOutbox()
    const next = pending[0]
    if (!next) return 'idle'
    await drainOutboxRow(next, repository, options)
    return 'processed'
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
    },
  }
}

async function drainOutboxRow(
  row: CoordinationOutboxRow,
  repository: CoordinationRepository,
  options: CoordinationRuntimeOptions,
): Promise<void> {
  if (row.kind === 'grant.revoke') {
    const grantId = row.payload['grantId'] as GrantId
    if (options.revokeTaskGrant) {
      await options.revokeTaskGrant({ grantId, taskId: row.taskId })
    }
    repository.markOutboxCompleted(row.id)
    return
  }
  if (row.kind === 'report.deliver') {
    const reportId = row.payload['reportId'] as ReportId
    const scopeId = row.payload['scopeId'] as ScopeId
    const recipients = (row.payload['recipients'] as readonly ParticipantId[]) ?? []
    if (options.deliverTaskReport) {
      await options.deliverTaskReport({ reportId, taskId: row.taskId, scopeId, recipients })
    }
    repository.markOutboxCompleted(row.id, reportId)
  }
}

async function canReadTask(
  principal: AccessPrincipalV1,
  scopeId: ScopeId,
  taskId: TaskId,
): Promise<boolean> {
  const authz = await principal.authorize({
    action: COORDINATION_ACTIONS.taskRead,
    scopeId,
    resourceRef: taskResourceRef(taskId),
  })
  return authz.ok
}

async function executeQuery<K extends keyof CoordinationQueriesV1>(
  principal: AccessPrincipalV1,
  repository: CoordinationRepository,
  name: K,
  input: CoordinationQueriesV1[K]['input'],
): Promise<ResultV1<unknown>> {
  switch (name) {
    case 'getTask': {
      const q = input as CoordinationQueriesV1['getTask']['input']
      const task = repository.getTask(q.taskId)
      if (!task || !(await canReadTask(principal, task.scopeId, task.id))) {
        return fail(conductableError('NOT_FOUND', 'task not found'))
      }
      return ok(task)
    }
    case 'listTasks': {
      const q = input as CoordinationQueriesV1['listTasks']['input']
      const all = repository.listTasks({
        ...(q.scopeId ? { scopeId: q.scopeId } : {}),
        ...(q.state ? { state: q.state } : {}),
        ...(q.parentTaskId ? { parentTaskId: q.parentTaskId } : {}),
      }).items
      const allowed = []
      for (const task of all) {
        if (await canReadTask(principal, task.scopeId, task.id)) allowed.push(task)
      }
      return ok(paginateRecords(allowed, q))
    }
    case 'listAssignments': {
      const q = input as CoordinationQueriesV1['listAssignments']['input']
      if (q.taskId) {
        const task = repository.getTask(q.taskId)
        if (!task || !(await canReadTask(principal, task.scopeId, task.id))) {
          return fail(conductableError('NOT_FOUND', 'task not found'))
        }
        return ok(repository.listAssignments(q))
      }
      const all = repository.listAssignments(
        q.participantId ? { participantId: q.participantId } : undefined,
      ).items
      const allowed = []
      for (const asgn of all) {
        const task = repository.getTask(asgn.taskId)
        if (task && (await canReadTask(principal, task.scopeId, task.id))) allowed.push(asgn)
      }
      return ok(paginateRecords(allowed, q))
    }
    case 'listRuns': {
      const q = input as CoordinationQueriesV1['listRuns']['input']
      if (q.taskId) {
        const task = repository.getTask(q.taskId)
        if (!task || !(await canReadTask(principal, task.scopeId, task.id))) {
          return fail(conductableError('NOT_FOUND', 'task not found'))
        }
        return ok(repository.listRuns(q))
      }
      const all = repository.listRuns(
        q.assignmentId ? { assignmentId: q.assignmentId } : undefined,
      ).items
      const allowed = []
      for (const run of all) {
        const task = repository.getTask(run.taskId)
        if (task && (await canReadTask(principal, task.scopeId, task.id))) allowed.push(run)
      }
      return ok(paginateRecords(allowed, q))
    }
    case 'listAttempts': {
      const q = input as CoordinationQueriesV1['listAttempts']['input']
      const run = repository.getRun(q.runId)
      if (!run) return fail(conductableError('NOT_FOUND', 'run not found'))
      const task = repository.getTask(run.taskId)
      if (!task || !(await canReadTask(principal, task.scopeId, task.id))) {
        return fail(conductableError('NOT_FOUND', 'run not found'))
      }
      return ok(repository.listAttempts(q))
    }
    case 'listReports': {
      const q = input as CoordinationQueriesV1['listReports']['input']
      const task = repository.getTask(q.taskId)
      if (!task || !(await canReadTask(principal, task.scopeId, task.id))) {
        return fail(conductableError('NOT_FOUND', 'task not found'))
      }
      return ok(repository.listReports(q))
    }
    case 'getSessionLease': {
      const q = input as CoordinationQueriesV1['getSessionLease']['input']
      const lease = repository.getSessionLease(q.sessionRef)
      if (!lease) return ok(null)
      const run = repository.getRun(lease.runId)
      const task = run ? repository.getTask(run.taskId) : undefined
      if (!task || !(await canReadTask(principal, task.scopeId, task.id))) return ok(null)
      return ok(lease)
    }
    default:
      return fail(conductableError('INVALID', `unsupported coordination query: ${String(name)}`))
  }
}

async function executeCommand<K extends keyof CoordinationCommandsV1>(params: {
  readonly principal: AccessPrincipalV1
  readonly actorId: ParticipantId
  readonly ledger: LedgerContext
  readonly repository: CoordinationRepository
  readonly reportingPolicies: ReadonlyMap<ReportingPolicyId, ReportingPolicyV1>
  readonly options: CoordinationRuntimeOptions
  readonly name: K
  readonly input: CoordinationCommandsV1[K]['input']
}): Promise<ResultV1<unknown>> {
  const { principal, actorId, ledger, repository, reportingPolicies, options, name, input } = params
  // ADR-0007 §7 step 2: caller-partitioned ledger check after principal.check() (already verified).
  const replayed = repository.lookupLedger(ledger)
  if (replayed) return ok(replayed)

  switch (name) {
    case 'createTask': {
      const validated = validateCreateTaskInput(input)
      if (!validated.ok) return validated
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.taskCreate,
        scopeId: validated.value.scopeId,
      })
      if (!authz.ok) return authz
      return ok(repository.createTask(ledger, actorId, validated.value))
    }
    case 'delegate': {
      const cmd = input as CoordinationCommandsV1['delegate']['input']
      const task = repository.getTask(cmd.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.taskDelegate,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
        targetParticipantId: cmd.participantId,
      })
      if (!authz.ok) return authz
      let grantId: GrantId | undefined
      if (cmd.grantExpiresAt) {
        if (cmd.participantId === actorId) {
          return fail(conductableError('FORBIDDEN', 'cannot delegate a task grant to self'))
        }
        const validExpiry = validateRfc3339Timestamp(cmd.grantExpiresAt, 'delegate.grantExpiresAt')
        if (!validExpiry.ok) return validExpiry
        if (Date.parse(validExpiry.value) <= Date.now()) {
          return fail(conductableError('INVALID', 'delegate.grantExpiresAt must be in the future'))
        }
        const requestedCaps = cmd.grantCapabilities ?? [
          COORDINATION_ACTIONS.taskRead,
          COORDINATION_ACTIONS.taskClaim,
          COORDINATION_ACTIONS.runStart,
          COORDINATION_ACTIONS.runRetry,
          COORDINATION_ACTIONS.reportSubmit,
        ]
        if (requestedCaps.length === 0) {
          return fail(conductableError('INVALID', 'delegate.grantCapabilities must not be empty'))
        }
        for (const cap of requestedCaps) {
          if (cap === '*') {
            return fail(conductableError('FORBIDDEN', 'wildcard task grant capability is not permitted'))
          }
          const capAuthz = await principal.authorize({
            action: cap,
            scopeId: task.scopeId,
            resourceRef: taskResourceRef(task.id),
          })
          if (!capAuthz.ok) {
            return fail(conductableError('FORBIDDEN', 'delegator lacks requested grant capability'))
          }
        }
        if (options.issueTaskGrant) {
          grantId = await options.issueTaskGrant({
            delegator: principal,
            taskId: task.id,
            scopeId: task.scopeId,
            participantId: cmd.participantId,
            expiresAt: validExpiry.value,
            capabilities: requestedCaps,
            resourceRef: taskResourceRef(task.id),
          })
        }
      }
      return ok(repository.delegate(ledger, cmd, grantId))
    }
    case 'claimAssignment': {
      const cmd = input as CoordinationCommandsV1['claimAssignment']['input']
      const task = repository.getTask(cmd.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.taskClaim,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      return ok(repository.claimAssignment(ledger, actorId, cmd))
    }
    case 'startRun': {
      const cmd = input as CoordinationCommandsV1['startRun']['input']
      const asgn = repository.getAssignment(cmd.assignmentId)
      if (!asgn) return fail(conductableError('NOT_FOUND', 'assignment not found'))
      const task = repository.getTask(asgn.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.runStart,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      const gen = options.getProviderGeneration?.(cmd.sessionRef.providerInstanceId) ?? 1
      return ok(repository.startRun(ledger, actorId, cmd, gen))
    }
    case 'attachTurn': {
      const cmd = input as CoordinationCommandsV1['attachTurn']['input']
      const attempt = repository.getAttempt(cmd.attemptId)
      if (!attempt) return fail(conductableError('NOT_FOUND', 'attempt not found'))
      const run = repository.getRun(attempt.runId)
      if (!run) return fail(conductableError('NOT_FOUND', 'run not found'))
      const task = repository.getTask(run.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.runStart,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      return ok(repository.attachTurn(ledger, cmd))
    }
    case 'recordAttemptOutcome': {
      const cmd = input as CoordinationCommandsV1['recordAttemptOutcome']['input']
      const attempt = repository.getAttempt(cmd.attemptId)
      if (!attempt) return fail(conductableError('NOT_FOUND', 'attempt not found'))
      const run = repository.getRun(attempt.runId)
      if (!run) return fail(conductableError('NOT_FOUND', 'run not found'))
      const task = repository.getTask(run.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.runStart,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      return ok(repository.recordAttemptOutcome(ledger, cmd))
    }
    case 'retryAttempt': {
      const validated = validateRetryAttemptInput(input)
      if (!validated.ok) return validated
      const run = repository.getRun(validated.value.runId)
      if (!run) return fail(conductableError('NOT_FOUND', 'run not found'))
      const task = repository.getTask(run.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.runRetry,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      const gen = options.getProviderGeneration?.(run.sessionRef.providerInstanceId) ?? 1
      return ok(repository.retryAttempt(ledger, validated.value, gen))
    }
    case 'submitReport': {
      const cmd = input as CoordinationCommandsV1['submitReport']['input']
      const task = repository.getTask(cmd.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.reportSubmit,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      let recipients: readonly ParticipantId[] = Array.from(
        new Set([...task.reportRoutes, ...(cmd.recipients ?? [])]),
      )
      for (const policy of reportingPolicies.values()) {
        recipients = Array.from(new Set(policy.resolveRecipients(task, recipients)))
      }
      const deliveryStatus = options.deliverTaskReport && recipients.length > 0 ? 'queued' : 'stored-only'
      return ok(repository.submitReport(ledger, actorId, cmd, recipients, deliveryStatus))
    }
    case 'completeTask': {
      const validated = validateCompleteTaskInput(input)
      if (!validated.ok) return validated
      const task = repository.getTask(validated.value.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.taskComplete,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      return ok(repository.completeTask(ledger, validated.value))
    }
    case 'cancelTask': {
      const cmd = input as CoordinationCommandsV1['cancelTask']['input']
      const task = repository.getTask(cmd.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.taskCancel,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      return ok(repository.cancelTask(ledger, cmd))
    }
    default:
      return fail(conductableError('INVALID', `unsupported coordination command: ${String(name)}`))
  }
}
