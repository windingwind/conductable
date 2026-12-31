/**
 * Side-effecting command handlers for `SessionServiceV1.command` (spec pp.16-17, 20, 24-25).
 * Enforces strict validation (rejecting caller-supplied `kind`), authorization on the validated
 * operation, reload readiness gating, ownership, `expiresAt`/digest/generation binding, and ledger
 * idempotency before dispatching to any provider.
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
  type CreateSessionReceiptDataV1,
  type ProviderInstanceId,
  type RuntimeCommandKind,
  type RuntimeCommandV1,
  type SessionCommandsV1,
  type SessionId,
  type SessionObservation,
} from '@conductable/api-v1/session'
import type { CommandLedger } from '../domain/ledger.js'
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
  /** Holds writes until any in-flight reload reconciliation for `providerId` finishes. */
  readonly waitForProviderReady: (providerId: ProviderInstanceId) => Promise<void>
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
  if (!pending) {
    return rejectReceipt(cmd.requestId, 'EXPIRED', `Pending request is no longer active: ${cmd.nativeRequestId}`)
  }
  if (pending.expiresAt !== undefined && Date.parse(pending.expiresAt) <= Date.parse(nowIso)) {
    return rejectReceipt(cmd.requestId, 'EXPIRED', 'Pending request has expired')
  }
  if (pending.generation !== cmd.generation) {
    return rejectReceipt(cmd.requestId, 'EXPIRED', 'Pending request generation mismatch')
  }
  if (pending.actionDigest !== cmd.actionDigest) {
    return rejectReceipt(cmd.requestId, 'CONFLICT', 'Pending request actionDigest mismatch')
  }
  return null
}

/** Handles `SessionServiceV1.command('create', input)`. */
export async function handleCreateCommand(
  ctx: CommandContext,
  caller: CallerIdentity,
  input: SessionCommandsV1['create']['input'],
): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
  if (!isPlainRecord(input)) {
    return rejectReceipt(undefined, 'INVALID', 'create input must be a plain object')
  }
  const providerId = input['providerInstanceId']
  if (!isNonEmptyString(providerId)) {
    return rejectReceipt(input['requestId'], 'INVALID', 'create.providerInstanceId must be a non-empty string')
  }

  const createPayload = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'providerInstanceId') createPayload[key] = input[key]
  }
  const validated = validateCreateSessionInput(createPayload)
  if (!validated.ok) {
    return {
      requestId: (isNonEmptyString(input['requestId']) ? input['requestId'] : 'invalid') as RequestId,
      status: 'rejected',
      error: validated.error,
    }
  }

  const auth = ctx.policy.evaluate(caller, 'create')
  if (!auth.allowed) return { requestId: validated.value.requestId, status: 'rejected', error: auth.error }

  const pid = providerId as ProviderInstanceId
  await ctx.waitForProviderReady(pid)
  const provider = ctx.registry.get(pid)
  if (!provider) return rejectReceipt(validated.value.requestId, 'UNAVAILABLE', `Provider unavailable: ${pid}`)

  const receipt = await ctx.ledger.run(
    { requestId: validated.value.requestId, caller: caller.callerId, operation: 'create', providerInstanceId: pid },
    () => provider.implementation.create(validated.value),
  )

  if (receipt.status === 'accepted' && receipt.data?.sessionRef) {
    await ctx.onSessionCreated(pid, receipt.data.sessionRef)
  }
  return receipt
}

/** Handles session-targeted commands (`resume`, `send`, `steer`, `interrupt`, `detach`, `resolveRequest`). */
export async function handleSessionCommand(
  ctx: CommandContext,
  caller: CallerIdentity,
  kind: RuntimeCommandKind,
  input: Record<string, unknown>,
): Promise<CommandReceiptV1> {
  if (!isPlainRecord(input)) {
    return rejectReceipt(undefined, 'INVALID', `${kind} input must be a plain object`)
  }
  if (Object.hasOwn(input, 'kind')) {
    return rejectReceipt(input['requestId'], 'INVALID', `${kind} input must not include 'kind'`)
  }
  const rawSessionId = input['sessionId']
  if (!isNonEmptyString(rawSessionId)) {
    return rejectReceipt(input['requestId'], 'INVALID', `${kind}.sessionId must be a non-empty string`)
  }
  const sessionId = rawSessionId as SessionId

  const cmdPayload = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'sessionId') cmdPayload[key] = input[key]
  }
  cmdPayload['kind'] = kind
  const validated = validateRuntimeCommand(cmdPayload)
  if (!validated.ok) {
    return {
      requestId: (isNonEmptyString(input['requestId']) ? input['requestId'] : 'invalid') as RequestId,
      status: 'rejected',
      error: validated.error,
    }
  }

  const cmd = validated.value
  const auth = ctx.policy.evaluate(caller, cmd.kind, sessionId)
  if (!auth.allowed) return { requestId: cmd.requestId, status: 'rejected', error: auth.error }

  const initialObs = ctx.getState().sessions.get(sessionId)
  if (!initialObs) return rejectReceipt(cmd.requestId, 'NOT_FOUND', `Session not found: ${sessionId}`)

  // Hold writes until any in-flight reload reconciliation finishes, then re-read fresh projection.
  await ctx.waitForProviderReady(initialObs.ref.providerInstanceId)
  const obs = ctx.getState().sessions.get(sessionId)
  if (!obs) return rejectReceipt(cmd.requestId, 'NOT_FOUND', `Session not found: ${sessionId}`)

  const ownershipErr = checkOwnershipForCommand(
    obs.ownership,
    cmd.kind,
    cmd.kind === 'resume' && cmd.adopt !== undefined ? { adopt: cmd.adopt } : undefined,
  )
  if (ownershipErr) return { requestId: cmd.requestId, status: 'rejected', error: ownershipErr }

  if (cmd.kind === 'resolveRequest') {
    const bindingErr = checkResolveRequestBinding(obs, cmd, ctx.clock())
    if (bindingErr) return bindingErr
  }

  const provider = ctx.registry.get(obs.ref.providerInstanceId)
  if (!provider) {
    return rejectReceipt(cmd.requestId, 'UNAVAILABLE', `Provider unavailable: ${obs.ref.providerInstanceId}`)
  }

  return ctx.ledger.run(
    {
      requestId: cmd.requestId,
      caller: caller.callerId,
      operation: cmd.kind,
      providerInstanceId: obs.ref.providerInstanceId,
      sessionId,
    },
    () => provider.implementation.execute(obs.ref, cmd),
  )
}
