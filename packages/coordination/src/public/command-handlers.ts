/**
 * Per-query and per-command execution handlers for `BoundClientV1.coordination` (R04; ADR-0010).
 *
 * Kept separate from `service.ts` so every module stays focused and under 500 lines.
 * All inputs are pre-snapshotted and validated before entering these handlers.
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import { conductableError, fail, ok, type ResultV1 } from '@conductable/api-v1/common'
import {
  COORDINATION_ACTIONS,
  taskResourceRef,
  type CoordinationCommandsV1,
  type CoordinationQueriesV1,
  type ReportingPolicyId,
  type ReportingPolicyV1,
  type TaskId,
} from '@conductable/api-v1/coordination'
import type { GrantId, ParticipantId, ScopeId } from '@conductable/api-v1/organization'
import type { CoordinationRepository, LedgerContext } from '../domain/repository.js'
import { paginateRecords } from '../domain/repository-records.js'
import { CoordinationError } from '../infra/sqlite.js'
import type { CoordinationRuntimeOptions } from './service.js'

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

/** Executes a pre-snapshotted read-only query with per-item taskRead authorization. */
export async function executeCoordinationQuery<K extends keyof CoordinationQueriesV1>(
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

/** Executes a pre-snapshotted, single-flight coordination command with authorization and idempotency. */
export async function executeCoordinationCommand<K extends keyof CoordinationCommandsV1>(params: {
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
  const replayed = repository.lookupLedger(ledger)
  if (replayed) return ok(replayed)

  switch (name) {
    case 'createTask': {
      const cmd = input as CoordinationCommandsV1['createTask']['input']
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.taskCreate,
        scopeId: cmd.scopeId,
      })
      if (!authz.ok) return authz
      return ok(repository.createTask(ledger, actorId, cmd))
    }
    case 'delegate':
      return handleDelegate(params, input as CoordinationCommandsV1['delegate']['input'])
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
      const task = run ? repository.getTask(run.taskId) : undefined
      if (!task) return fail(conductableError('NOT_FOUND', 'attempt not found'))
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
      const task = run ? repository.getTask(run.taskId) : undefined
      if (!task) return fail(conductableError('NOT_FOUND', 'attempt not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.runStart,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      return ok(repository.recordAttemptOutcome(ledger, cmd))
    }
    case 'retryAttempt': {
      const cmd = input as CoordinationCommandsV1['retryAttempt']['input']
      const run = repository.getRun(cmd.runId)
      const task = run ? repository.getTask(run.taskId) : undefined
      if (!run || !task) return fail(conductableError('NOT_FOUND', 'run not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.runRetry,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      const gen = options.getProviderGeneration?.(run.sessionRef.providerInstanceId) ?? 1
      return ok(repository.retryAttempt(ledger, cmd, gen))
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
      const cmd = input as CoordinationCommandsV1['completeTask']['input']
      const task = repository.getTask(cmd.taskId)
      if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
      const authz = await principal.authorize({
        action: COORDINATION_ACTIONS.taskComplete,
        scopeId: task.scopeId,
        resourceRef: taskResourceRef(task.id),
      })
      if (!authz.ok) return authz
      return ok(repository.completeTask(ledger, cmd))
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

async function handleDelegate(
  params: {
    readonly principal: AccessPrincipalV1
    readonly actorId: ParticipantId
    readonly ledger: LedgerContext
    readonly repository: CoordinationRepository
    readonly options: CoordinationRuntimeOptions
  },
  cmd: CoordinationCommandsV1['delegate']['input'],
): Promise<ResultV1<unknown>> {
  const { principal, actorId, ledger, repository, options } = params
  const task = repository.getTask(cmd.taskId)
  if (!task) return fail(conductableError('NOT_FOUND', 'task not found'))
  const authz = await principal.authorize({
    action: COORDINATION_ACTIONS.taskDelegate,
    scopeId: task.scopeId,
    resourceRef: taskResourceRef(task.id),
    targetParticipantId: cmd.participantId,
  })
  if (!authz.ok) return authz

  // Replay cached receipt or compensated failure BEFORE issuing any external grant.
  const existing = repository.lookupLedger(ledger)
  if (existing) return ok(existing)

  let grantId: GrantId | undefined
  let reserved = false
  if (cmd.grantExpiresAt) {
    if (cmd.participantId === actorId) {
      return fail(conductableError('FORBIDDEN', 'cannot delegate a task grant to self'))
    }
    if (Date.parse(cmd.grantExpiresAt) <= Date.now()) {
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
    if (!options.issueTaskGrant) {
      return fail(
        conductableError(
          'UNAVAILABLE',
          'cannot issue cross-team task grant: organization grant issuer is unavailable',
        ),
      )
    }
    if (!options.revokeTaskGrant) {
      return fail(
        conductableError(
          'UNAVAILABLE',
          'cannot issue cross-team task grant without a configured revokeTaskGrant cleanup handler',
        ),
      )
    }
    // Durably reserve the ledger entry BEFORE calling issueTaskGrant so writer contention
    // prevents issuance and a failed post-issuance write can never reopen replay for this key.
    const reservedReplay = repository.reserveCommand(ledger)
    if (reservedReplay) return ok(reservedReplay)
    reserved = true
    grantId = await options.issueTaskGrant({
      delegator: principal,
      idempotencyKey: `${ledger.namespace}:${ledger.requestId}`,
      taskId: task.id,
      scopeId: task.scopeId,
      participantId: cmd.participantId,
      expiresAt: cmd.grantExpiresAt,
      capabilities: requestedCaps,
      resourceRef: taskResourceRef(task.id),
    })
  }
  try {
    return ok(repository.delegate(ledger, cmd, grantId, { allowReserved: reserved }))
  } catch (err) {
    // Persist the failed ledger outcome AND pending grant.revoke outbox row BEFORE awaiting
    // external revocation so a crash/restart while revocation is in-flight still prevents replay
    // reuse of the grant and retains durable cleanup work.
    if (grantId) {
      const code = err instanceof CoordinationError ? err.code : 'UNAVAILABLE'
      const message =
        err instanceof CoordinationError
          ? err.message
          : 'delegate commit failed; issued grant compensated (retry with a new requestId)'
      let outboxId: string | undefined
      let alreadyCommitted = false
      try {
        const recorded = repository.recordFailedCommand(ledger, code, message, { taskId: task.id, grantId })
        alreadyCommitted = recorded.alreadyCommitted
        outboxId = recorded.outboxId
      } catch {
        // If SQLite itself is unavailable, still attempt immediate revocation below.
      }
      if (!alreadyCommitted && options.revokeTaskGrant) {
        try {
          await options.revokeTaskGrant({ grantId, taskId: task.id })
          if (outboxId) {
            try {
              repository.markOutboxCompleted(outboxId)
            } catch {
              // Outbox worker retry is idempotent if marking completed fails.
            }
          }
        } catch {
          // Durable outbox row remains pending for processOutboxOnce() to retry.
        }
      }
    }
    throw err
  }
}
