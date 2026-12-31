/**
 * Side-effecting command handlers for `SessionServiceV1.command` (spec pp.16-17, 20, 24-25; directive §4).
 * Execution order: (1) strict validation, (2) live caller authentication/history-read check,
 * (3) canonical-digest ledger lookup, (4) operation authorization & readiness wait,
 * (5) synchronous final auth/epoch/ownership/expiry check + dispatch with zero extra awaits.
 */
import {
  conductableError,
  isNonEmptyString,
  isPlainRecord,
  type CommandReceiptV1,
  type IsoTimestamp,
  type RequestId,
} from '@conductable/api-v1/common'
import {
  validateCreateSessionInput,
  validateRuntimeCommand,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type ProviderInstanceId,
  type RuntimeCommandKind,
  type RuntimeCommandV1,
  type SessionCommandsV1,
  type SessionId,
  type SessionObservation,
} from '@conductable/api-v1/session'
import { computePayloadDigest, type CommandLedger } from '../domain/ledger.js'
import { checkOwnershipForCommand, type CallerIdentity, type SessionPolicyController } from '../domain/policy.js'
import type { SessionProjectionState } from '../domain/reducer.js'
import type { ProviderRegistry } from '../domain/registry.js'

/** Internal write context passed to command handlers. */
export interface CommandContext {
  /** Returns the current immutable session projection state. */
  readonly getState: () => SessionProjectionState
  /** Active provider registry. */
  readonly registry: ProviderRegistry
  /** Durable command ledger. */
  readonly ledger: CommandLedger
  /** Authorization policy controller. */
  readonly policy: SessionPolicyController
  /** Injected wall-clock timestamp source for expiry checks. */
  readonly clock: () => IsoTimestamp
  /** Returns the in-flight reconciliation promise when `providerId` is pending, or `undefined` when ready. */
  readonly getProviderReadyPromise: (providerId: ProviderInstanceId) => Promise<void> | undefined
  /** Returns true only when `providerId` is active and its current-epoch reconciliation succeeded. */
  readonly isProviderReconciled: (providerId: ProviderInstanceId) => boolean
  /** Reconciles a newly created session into the projection if not already observed. */
  readonly onSessionCreated: (providerId: ProviderInstanceId, ref: CreateSessionReceiptDataV1['sessionRef']) => Promise<void>
}

function rejectReceipt<TData = Readonly<Record<string, unknown>>>(
  rawRequestId: unknown,
  code: Parameters<typeof conductableError>[0],
  message: string,
): CommandReceiptV1<TData> {
  const requestId = (isNonEmptyString(rawRequestId) ? rawRequestId : 'invalid') as RequestId
  return { requestId, status: 'rejected', error: conductableError(code, message) }
}

function checkResolveRequestBinding(
  obs: SessionObservation,
  cmd: Extract<RuntimeCommandV1, { kind: 'resolveRequest' }>,
  nowIso: IsoTimestamp,
): CommandReceiptV1 | null {
  const pending = obs.pendingRequests.find(r => r.nativeRequestId === cmd.nativeRequestId && r.status === 'pending')
  if (!pending) return rejectReceipt(cmd.requestId, 'EXPIRED', `Pending request is no longer active: ${cmd.nativeRequestId}`)
  if (pending.expiresAt !== undefined && Date.parse(pending.expiresAt) <= Date.parse(nowIso)) {
    return rejectReceipt(cmd.requestId, 'EXPIRED', 'Pending request has expired')
  }
  if (pending.generation !== cmd.generation) return rejectReceipt(cmd.requestId, 'EXPIRED', 'Pending request generation mismatch')
  if (pending.actionDigest !== cmd.actionDigest) return rejectReceipt(cmd.requestId, 'CONFLICT', 'Pending request actionDigest mismatch')
  return null
}

function parseCreateInput(
  input: SessionCommandsV1['create']['input'],
):
  | { readonly ok: true; readonly providerId: ProviderInstanceId; readonly value: CreateSessionInputV1 }
  | { readonly ok: false; readonly receipt: CommandReceiptV1<CreateSessionReceiptDataV1> } {
  if (!isPlainRecord(input)) return { ok: false, receipt: rejectReceipt(undefined, 'INVALID', 'create input must be a plain object') }
  const providerId = input['providerInstanceId']
  if (!isNonEmptyString(providerId)) {
    return { ok: false, receipt: rejectReceipt(input['requestId'], 'INVALID', 'create.providerInstanceId must be a non-empty string') }
  }
  const createPayload = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'providerInstanceId') createPayload[key] = input[key]
  }
  const validated = validateCreateSessionInput(createPayload)
  if (!validated.ok) {
    const reqId = (isNonEmptyString(input['requestId']) ? input['requestId'] : 'invalid') as RequestId
    return { ok: false, receipt: { requestId: reqId, status: 'rejected', error: validated.error } }
  }
  return { ok: true, providerId: providerId as ProviderInstanceId, value: validated.value }
}

function parseSessionCommand(
  kind: RuntimeCommandKind,
  input: Record<string, unknown>,
): { readonly ok: true; readonly sessionId: SessionId; readonly cmd: RuntimeCommandV1 } | { readonly ok: false; readonly receipt: CommandReceiptV1 } {
  if (!isPlainRecord(input)) return { ok: false, receipt: rejectReceipt(undefined, 'INVALID', `${kind} input must be a plain object`) }
  if (Object.hasOwn(input, 'kind')) return { ok: false, receipt: rejectReceipt(input['requestId'], 'INVALID', `${kind} input must not include 'kind'`) }
  const rawSessionId = input['sessionId']
  if (!isNonEmptyString(rawSessionId)) return { ok: false, receipt: rejectReceipt(input['requestId'], 'INVALID', `${kind}.sessionId must be a non-empty string`) }

  const cmdPayload = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'sessionId') cmdPayload[key] = input[key]
  }
  cmdPayload['kind'] = kind
  const validated = validateRuntimeCommand(cmdPayload)
  if (!validated.ok) {
    const reqId = (isNonEmptyString(input['requestId']) ? input['requestId'] : 'invalid') as RequestId
    return { ok: false, receipt: { requestId: reqId, status: 'rejected', error: validated.error } }
  }
  return { ok: true, sessionId: rawSessionId as SessionId, cmd: validated.value }
}

function dispatchCreateSync(
  ctx: CommandContext,
  caller: CallerIdentity,
  pid: ProviderInstanceId,
  value: CreateSessionInputV1,
  payloadDigest: string,
): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
  const finalAuth = ctx.policy.evaluate(caller, 'create')
  if (!finalAuth.allowed) return Promise.resolve({ requestId: value.requestId, status: 'rejected', error: finalAuth.error })
  const provider = ctx.registry.get(pid)
  if (!provider || !ctx.isProviderReconciled(pid)) {
    return Promise.resolve(rejectReceipt(value.requestId, 'UNAVAILABLE', `Provider unavailable: ${pid}`))
  }
  return ctx.ledger.run(
    {
      requestId: value.requestId,
      caller: caller.callerId,
      operation: 'create',
      providerInstanceId: pid,
      dispatchEpoch: provider.epoch,
      payloadDigest,
    },
    dispatchRequestId => provider.implementation.create({ ...value, requestId: dispatchRequestId }),
  )
}

function dispatchSessionSync(
  ctx: CommandContext,
  caller: CallerIdentity,
  sessionId: SessionId,
  cmd: RuntimeCommandV1,
  payloadDigest: string,
): Promise<CommandReceiptV1> {
  const finalAuth = ctx.policy.evaluate(caller, cmd.kind, sessionId)
  if (!finalAuth.allowed) return Promise.resolve({ requestId: cmd.requestId, status: 'rejected', error: finalAuth.error })

  const currentState = ctx.getState()
  const obs = currentState.sessions.get(sessionId)
  if (!obs) return Promise.resolve(rejectReceipt(cmd.requestId, 'NOT_FOUND', `Session not found: ${sessionId}`))

  const provider = ctx.registry.get(obs.ref.providerInstanceId)
  if (!provider || !ctx.isProviderReconciled(obs.ref.providerInstanceId)) {
    return Promise.resolve(rejectReceipt(cmd.requestId, 'UNAVAILABLE', `Provider unavailable: ${obs.ref.providerInstanceId}`))
  }
  if (currentState.confirmedEpochs.get(sessionId) !== provider.epoch) {
    return Promise.resolve(rejectReceipt(cmd.requestId, 'UNAVAILABLE', `Session '${sessionId}' unconfirmed in current epoch`))
  }

  const ownershipErr = checkOwnershipForCommand(
    obs.ownership,
    cmd.kind,
    cmd.kind === 'resume' && cmd.adopt !== undefined ? { adopt: cmd.adopt } : undefined,
  )
  if (ownershipErr) return Promise.resolve({ requestId: cmd.requestId, status: 'rejected', error: ownershipErr })

  if (cmd.kind === 'resolveRequest') {
    const bindingErr = checkResolveRequestBinding(obs, cmd, ctx.clock())
    if (bindingErr) return Promise.resolve(bindingErr)
  }

  return ctx.ledger.run(
    {
      requestId: cmd.requestId,
      caller: caller.callerId,
      operation: cmd.kind,
      providerInstanceId: obs.ref.providerInstanceId,
      dispatchEpoch: provider.epoch,
      payloadDigest,
      sessionId,
    },
    dispatchRequestId => provider.implementation.execute(obs.ref, { ...cmd, requestId: dispatchRequestId }),
  )
}

/** Handles `SessionServiceV1.command('create', input)`. */
export async function handleCreateCommand(
  ctx: CommandContext,
  caller: CallerIdentity,
  input: SessionCommandsV1['create']['input'],
): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
  const parsed = parseCreateInput(input)
  if (!parsed.ok) return parsed.receipt
  const { providerId: pid, value } = parsed

  // Directive §4 step 1: live caller validation before any ledger lookup or replay.
  const preAuth = ctx.policy.evaluate(caller, 'create')
  const historyAuth = preAuth.allowed ? preAuth : ctx.policy.evaluate(caller, 'commandStatus')
  if (!historyAuth.allowed) return { requestId: value.requestId, status: 'rejected', error: historyAuth.error }

  const payloadDigest = computePayloadDigest(value)
  const cached = ctx.ledger.lookup<CreateSessionReceiptDataV1>({
    requestId: value.requestId,
    caller: caller.callerId,
    operation: 'create',
    providerInstanceId: pid,
    payloadDigest,
  })
  if (cached !== undefined) return cached

  if (!preAuth.allowed) return { requestId: value.requestId, status: 'rejected', error: preAuth.error }

  const waitPromise = ctx.getProviderReadyPromise(pid)
  if (waitPromise) await waitPromise

  const receipt = await dispatchCreateSync(ctx, caller, pid, value, payloadDigest)
  if (receipt.status === 'accepted' && receipt.data?.sessionRef) await ctx.onSessionCreated(pid, receipt.data.sessionRef)
  return receipt
}

/** Handles session-targeted commands (`resume`, `send`, `steer`, `interrupt`, `detach`, `resolveRequest`). */
export async function handleSessionCommand(
  ctx: CommandContext,
  caller: CallerIdentity,
  kind: RuntimeCommandKind,
  input: Record<string, unknown>,
): Promise<CommandReceiptV1> {
  const parsed = parseSessionCommand(kind, input)
  if (!parsed.ok) return parsed.receipt
  const { sessionId, cmd } = parsed

  // Directive §4 step 1: live caller validation before any ledger lookup or replay.
  const preAuth = ctx.policy.evaluate(caller, cmd.kind, sessionId)
  const historyAuth = preAuth.allowed ? preAuth : ctx.policy.evaluate(caller, 'commandStatus', sessionId)
  if (!historyAuth.allowed) return { requestId: cmd.requestId, status: 'rejected', error: historyAuth.error }

  const payloadDigest = computePayloadDigest(cmd)
  const cached = ctx.ledger.lookup({
    requestId: cmd.requestId,
    caller: caller.callerId,
    operation: cmd.kind,
    payloadDigest,
    sessionId,
  })
  if (cached !== undefined) return cached

  if (!preAuth.allowed) return { requestId: cmd.requestId, status: 'rejected', error: preAuth.error }

  const initialObs = ctx.getState().sessions.get(sessionId)
  if (!initialObs) return rejectReceipt(cmd.requestId, 'NOT_FOUND', `Session not found: ${sessionId}`)

  const waitPromise = ctx.getProviderReadyPromise(initialObs.ref.providerInstanceId)
  if (waitPromise) await waitPromise

  return dispatchSessionSync(ctx, caller, sessionId, cmd, payloadDigest)
}
