/**
 * Side-effecting command handlers for `SessionClientV1.command` (ADR-0007 §7, ADR-0006 §2).
 * Exact order: (1) authenticate (`principal.check`), (2) history lookup by `(namespace, requestId, digest)`,
 * (3) authorize & check provider capabilities/readiness/ownership/expiry, (4) reserve atomically,
 * (5) dispatch with unique correlation ID (+ tool attachment resolve/confirm/heldPrompt), (6) settle.
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import {
  commandPayloadDigest,
  conductableError,
  fail,
  isConductableErrorV1,
  isNonEmptyString,
  isPlainRecord,
  ok,
  toConductableError,
  type ConductableErrorV1,
  type IsoTimestamp,
  type PayloadDigest,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  nativeStateOf,
  validateCreateSessionInput,
  validateRuntimeCommand,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type ProviderDispatchOptionsV1,
  type ProviderInstanceId,
  type ResolvedToolAttachmentV1,
  type RuntimeCommandKind,
  type RuntimeCommandV1,
  type SessionClientCommandsV1,
  type SessionCommandReceiptV1,
  type SessionId,
  type SessionObservation,
  type SessionToolBindingV1,
  type ToolAttachmentRef,
  type ToolAttachmentResolverV1,
} from '@conductable/api-v1/session'
import {
  deriveFollowupCorrelationId,
  type CommandLedger,
  type LedgerReservationHandle,
  type LedgerReserveResult,
} from '../domain/ledger.js'
import { checkOwnershipForCommand } from '../domain/policy.js'
import type { SessionProjectionState } from '../domain/reducer.js'
import type { ActiveProviderEntry, ProviderRegistry } from '../domain/registry.js'

/** Internal write context passed to command handlers. */
export interface CommandContext {
  /** Returns the current immutable session projection state. */
  readonly getState: () => SessionProjectionState
  /** Active provider registry. */
  readonly registry: ProviderRegistry
  /** Durable command ledger. */
  readonly ledger: CommandLedger
  /** Injected wall-clock timestamp source for expiry checks. */
  readonly clock: () => IsoTimestamp
  /** Returns the currently registered tool attachment resolver, if any. */
  readonly getToolAttachmentResolver: () => ToolAttachmentResolverV1 | undefined
  /** Returns the in-flight reconciliation promise when `providerId` is pending, or `undefined` when ready. */
  readonly getProviderReadyPromise: (providerId: ProviderInstanceId) => Promise<void> | undefined
  /** Returns true only when `providerId` is active and its current-epoch reconciliation succeeded. */
  readonly isProviderReconciled: (providerId: ProviderInstanceId) => boolean
  /** Reconciles a newly created (or reserved) session into the projection. */
  readonly onSessionCreated: (providerId: ProviderInstanceId, data: CreateSessionReceiptDataV1) => Promise<void>
  /** Optional warning logger for non-fatal release failures. */
  readonly warn: (message: string) => void
}

function providerSupports(entry: ActiveProviderEntry, cap: string): boolean {
  return entry.capabilities.includes(cap) && entry.implementation.describe().supportedCapabilities.includes(cap)
}

function requiredCapabilityForSessionCommand(
  cmd: RuntimeCommandV1,
  obs: SessionObservation,
): string | undefined {
  switch (cmd.kind) {
    case 'resume':
      return 'session.resume'
    case 'send':
      return 'session.send'
    case 'steer':
      return 'session.steer'
    case 'interrupt':
      return 'session.interrupt'
    case 'detach':
      return 'session.detach'
    case 'resolveRequest': {
      const pending = obs.pendingRequests.find(r => r.nativeRequestId === cmd.nativeRequestId && r.status === 'pending')
      if (pending?.kind === 'approval') return 'request.approval'
      if (pending?.kind === 'question') return 'request.question'
      return undefined
    }
  }
}

async function resolveReserveConflictOrJoin(
  claim: Exclude<LedgerReserveResult, { readonly kind: 'reserved' }>,
): Promise<ResultV1<SessionCommandReceiptV1>> {
  if (claim.kind === 'conflict') return fail(claim.error)
  if (claim.kind === 'replayed') return claim.receipt
  const res = await claim.promise
  return res.ok ? ok({ ...res.value, replayed: true }) : res
}

function checkResolveRequestBinding(
  obs: SessionObservation,
  cmd: Extract<RuntimeCommandV1, { kind: 'resolveRequest' }>,
  nowIso: IsoTimestamp,
): ConductableErrorV1 | null {
  const pending = obs.pendingRequests.find(r => r.nativeRequestId === cmd.nativeRequestId && r.status === 'pending')
  if (!pending) return conductableError('EXPIRED', `Pending request is no longer active: ${cmd.nativeRequestId}`)
  if (pending.expiresAt !== undefined && Date.parse(pending.expiresAt) <= Date.parse(nowIso)) {
    return conductableError('EXPIRED', 'Pending request has expired')
  }
  if (pending.generation !== cmd.generation) return conductableError('EXPIRED', 'Pending request generation mismatch')
  if (pending.actionDigest !== cmd.actionDigest) return conductableError('CONFLICT', 'Pending request actionDigest mismatch')
  return null
}

function parseCreateInput(
  input: SessionClientCommandsV1['create']['input'],
): ResultV1<{ readonly providerId: ProviderInstanceId; readonly value: CreateSessionInputV1 }> {
  if (!isPlainRecord(input)) return fail(conductableError('INVALID', 'create input must be a plain object'))
  const providerId = input['providerInstanceId']
  if (!isNonEmptyString(providerId)) {
    return fail(conductableError('INVALID', 'create.providerInstanceId must be a non-empty string'))
  }
  const payload = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'providerInstanceId') payload[key] = input[key]
  }
  const validated = validateCreateSessionInput(payload)
  if (!validated.ok) return validated
  return { ok: true, value: { providerId: providerId as ProviderInstanceId, value: validated.value } }
}

function parseSessionCommand(
  kind: RuntimeCommandKind,
  input: Record<string, unknown>,
): ResultV1<{ readonly sessionId: SessionId; readonly cmd: RuntimeCommandV1; readonly toolAttachmentRef?: ToolAttachmentRef }> {
  if (!isPlainRecord(input)) return fail(conductableError('INVALID', `${kind} input must be a plain object`))
  if (Object.hasOwn(input, 'kind')) return fail(conductableError('INVALID', `${kind} input must not include 'kind'`))
  const rawSessionId = input['sessionId']
  if (!isNonEmptyString(rawSessionId)) return fail(conductableError('INVALID', `${kind}.sessionId must be a non-empty string`))

  let toolAttachmentRef: ToolAttachmentRef | undefined
  if (kind === 'resume' && Object.hasOwn(input, 'toolAttachmentRef') && input['toolAttachmentRef'] !== undefined) {
    if (!isNonEmptyString(input['toolAttachmentRef'])) {
      return fail(conductableError('INVALID', 'resume.toolAttachmentRef must be a non-empty string'))
    }
    toolAttachmentRef = input['toolAttachmentRef'] as ToolAttachmentRef
  }

  const payload = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'sessionId' && !(kind === 'resume' && key === 'toolAttachmentRef')) payload[key] = input[key]
  }
  payload['kind'] = kind
  const validated = validateRuntimeCommand(payload)
  if (!validated.ok) return validated
  return {
    ok: true,
    value: {
      sessionId: rawSessionId as SessionId,
      cmd: validated.value,
      ...(toolAttachmentRef !== undefined ? { toolAttachmentRef } : {}),
    },
  }
}

async function safeRelease(ctx: CommandContext, resolver: ToolAttachmentResolverV1, ref: ToolAttachmentRef): Promise<void> {
  try {
    await resolver.release(ref)
  } catch {
    ctx.warn('conductable-session: ToolAttachmentResolverV1.release failed after command error')
  }
}

async function computeDigestSafe(op: string, input: { readonly requestId: string }): Promise<ResultV1<PayloadDigest>> {
  try {
    return { ok: true, value: await commandPayloadDigest(op, input) }
  } catch (err) {
    return fail(isConductableErrorV1(err) ? err : conductableError('INVALID', 'Command payload cannot be canonicalized'))
  }
}

async function executeCreateDispatched(
  ctx: CommandContext,
  principal: AccessPrincipalV1,
  provider: ActiveProviderEntry,
  value: CreateSessionInputV1,
  reservation: LedgerReservationHandle,
): Promise<ResultV1<SessionCommandReceiptV1>> {
  const resolver = value.toolAttachmentRef ? ctx.getToolAttachmentResolver() : undefined

  let resolvedAttachment: ResolvedToolAttachmentV1 | undefined
  if (value.toolAttachmentRef && resolver) {
    try {
      resolvedAttachment = await resolver.resolve({
        kind: 'attachmentRef',
        attachmentRef: value.toolAttachmentRef,
        requester: principal.namespace,
      })
    } catch (err) {
      await safeRelease(ctx, resolver, value.toolAttachmentRef)
      return reservation.finishFailed(toConductableError(err))
    }
    if (!resolvedAttachment) {
      await safeRelease(ctx, resolver, value.toolAttachmentRef)
      return reservation.finishFailed(conductableError('FORBIDDEN', 'Tool attachment ref could not be resolved'))
    }
  }

  // Hold initialPrompt until after confirm() when attaching tools (ADR-0006 §2).
  const heldPrompt = value.toolAttachmentRef ? value.initialPrompt : undefined
  const providerInput: CreateSessionInputV1 = {
    requestId: reservation.correlationId,
    ...(value.workspace ? { workspace: value.workspace } : {}),
    ...(value.title !== undefined ? { title: value.title } : {}),
    ...(value.metadata ? { metadata: value.metadata } : {}),
    ...(!value.toolAttachmentRef && value.initialPrompt !== undefined ? { initialPrompt: value.initialPrompt } : {}),
  }
  const dispatchOpts: ProviderDispatchOptionsV1 | undefined = resolvedAttachment
    ? { toolAttachment: resolvedAttachment }
    : undefined

  // Re-check binding validity, registration currency, and reservation transition immediately before provider I/O.
  const preDispatchAuth = principal.check()
  if (!preDispatchAuth.ok) {
    if (value.toolAttachmentRef && resolver) await safeRelease(ctx, resolver, value.toolAttachmentRef)
    return reservation.finishFailed(preDispatchAuth.error)
  }
  const current = ctx.registry.get(provider.id)
  if (!current || current.epoch !== provider.epoch || !ctx.isProviderReconciled(provider.id) || !reservation.markDispatched()) {
    if (value.toolAttachmentRef && resolver) await safeRelease(ctx, resolver, value.toolAttachmentRef)
    return reservation.finishInDoubt(conductableError('IN_DOUBT', 'Provider registration changed or command became in-doubt before dispatch'))
  }

  let spiReceipt
  try {
    spiReceipt = await provider.implementation.create(providerInput, dispatchOpts)
  } catch (err) {
    if (value.toolAttachmentRef && resolver) await safeRelease(ctx, resolver, value.toolAttachmentRef)
    const mapped = toConductableError(err)
    return isConductableErrorV1(err) && mapped.code !== 'IN_DOUBT'
      ? reservation.finishFailed(mapped)
      : reservation.finishInDoubt(conductableError('IN_DOUBT', 'Provider create threw before receipt; reconcile via snapshot'))
  }

  if (spiReceipt.status === 'rejected') {
    if (value.toolAttachmentRef && resolver) await safeRelease(ctx, resolver, value.toolAttachmentRef)
    return reservation.finishFailed(spiReceipt.error ?? conductableError('UNAVAILABLE', 'Provider rejected create'))
  }
  if (spiReceipt.status === 'in-doubt' || !spiReceipt.data?.sessionRef) {
    if (value.toolAttachmentRef && resolver) await safeRelease(ctx, resolver, value.toolAttachmentRef)
    return reservation.finishInDoubt(spiReceipt.error ?? conductableError('IN_DOUBT', 'Create outcome uncertain'))
  }

  const normalizedCreated: CreateSessionReceiptDataV1 = {
    ...spiReceipt.data,
    nativeState: nativeStateOf(spiReceipt.data),
  }

  let toolBinding: SessionToolBindingV1 | undefined
  if (value.toolAttachmentRef && resolver) {
    try {
      toolBinding = await resolver.confirm(value.toolAttachmentRef, normalizedCreated.sessionRef, principal.namespace)
    } catch (err) {
      await safeRelease(ctx, resolver, value.toolAttachmentRef)
      return reservation.finishFailed(toConductableError(err))
    }
  }

  await ctx.onSessionCreated(provider.id, normalizedCreated)

  if (heldPrompt !== undefined) {
    const prePromptAuth = principal.check()
    if (!prePromptAuth.ok) return reservation.finishFailed(prePromptAuth.error)
    const currentForPrompt = ctx.registry.get(provider.id)
    if (!currentForPrompt || currentForPrompt.epoch !== provider.epoch || !ctx.isProviderReconciled(provider.id)) {
      return reservation.finishInDoubt(conductableError('IN_DOUBT', 'Provider registration changed before held initialPrompt dispatch'))
    }
    try {
      const sendRes = await provider.implementation.execute(
        normalizedCreated.sessionRef,
        { kind: 'send', requestId: deriveFollowupCorrelationId(reservation.correlationId, 'initialPrompt'), content: heldPrompt },
        dispatchOpts,
      )
      if (sendRes.status !== 'accepted') {
        return reservation.finishInDoubt(sendRes.error ?? conductableError('IN_DOUBT', 'Held initialPrompt dispatch did not accept'))
      }
    } catch (err) {
      return reservation.finishInDoubt(toConductableError(err))
    }
  }

  return reservation.finishAccepted({
    sessionId: normalizedCreated.sessionRef.id,
    created: normalizedCreated,
    ...(toolBinding ? { toolBinding } : {}),
  })
}

/** Handles `SessionClientV1.command('create', input)` in ADR-0007 §7 order. */
export async function handleCreateCommand(
  ctx: CommandContext,
  principal: AccessPrincipalV1,
  input: SessionClientCommandsV1['create']['input'],
): Promise<ResultV1<SessionCommandReceiptV1>> {
  const parsed = parseCreateInput(input)
  if (!parsed.ok) return parsed
  const { providerId: pid, value } = parsed.value

  // 1. Authenticate
  const valid = principal.check()
  if (!valid.ok) return valid

  // 2. History lookup by (namespace, requestId, digest)
  const digestRes = await computeDigestSafe('create', input)
  if (!digestRes.ok) return digestRes
  const cached = await ctx.ledger.lookup({
    namespace: principal.namespace,
    requestId: value.requestId,
    payloadDigest: digestRes.value,
  })
  if (cached !== undefined) return cached

  // 3. Authorize & readiness wait
  const preAuth = await principal.authorize({ action: 'session.create', resourceRef: pid })
  if (!preAuth.ok) return preAuth
  const waitPromise = ctx.getProviderReadyPromise(pid)
  if (waitPromise) {
    await waitPromise
    const postAuth = await principal.authorize({ action: 'session.create', resourceRef: pid })
    if (!postAuth.ok) return postAuth
  }

  // Synchronous final checks before reservation & dispatch (zero extra awaits).
  const stillValid = principal.check()
  if (!stillValid.ok) return stillValid
  const provider = ctx.registry.get(pid)
  if (!provider || !ctx.isProviderReconciled(pid)) {
    return fail(conductableError('UNAVAILABLE', `Provider unavailable: ${pid}`))
  }
  // Check requested operation and effective provider input capabilities BEFORE any ledger reservation.
  if (!providerSupports(provider, 'session.create')) {
    return fail(conductableError('UNSUPPORTED', `Provider '${pid}' does not support session.create`))
  }
  const effectivePromptless = value.initialPrompt === undefined || value.toolAttachmentRef !== undefined
  if (effectivePromptless && !providerSupports(provider, 'session.createEmpty')) {
    return fail(conductableError('UNSUPPORTED', `Provider '${pid}' does not support prompt-less create (session.createEmpty)`))
  }
  if (value.toolAttachmentRef !== undefined) {
    if (!providerSupports(provider, 'session.toolAttachment')) {
      return fail(conductableError('UNSUPPORTED', `Provider '${pid}' does not support session.toolAttachment`))
    }
    if (value.initialPrompt !== undefined && !providerSupports(provider, 'session.send')) {
      return fail(conductableError('UNSUPPORTED', `Provider '${pid}' does not support session.send for held initialPrompt`))
    }
    if (!ctx.getToolAttachmentResolver()) {
      return fail(conductableError('UNAVAILABLE', 'ToolAttachmentResolverV1 is not registered'))
    }
  }

  // 4-6. Atomically claim or join -> dispatch -> settle
  const claim = ctx.ledger.reserve({
    namespace: principal.namespace,
    requestId: value.requestId,
    operation: 'create',
    providerInstanceId: provider.id,
    dispatchEpoch: provider.epoch,
    payloadDigest: digestRes.value,
  })
  if (claim.kind !== 'reserved') return resolveReserveConflictOrJoin(claim)
  return executeCreateDispatched(ctx, principal, provider, value, claim.handle)
}

async function executeSessionDispatched(
  ctx: CommandContext,
  principal: AccessPrincipalV1,
  provider: ActiveProviderEntry,
  obs: SessionObservation,
  cmd: RuntimeCommandV1,
  reservation: LedgerReservationHandle,
  toolAttachmentRef: ToolAttachmentRef | undefined,
): Promise<ResultV1<SessionCommandReceiptV1>> {
  const resolver = ctx.getToolAttachmentResolver()

  let resolvedAttachment: ResolvedToolAttachmentV1 | undefined
  if (toolAttachmentRef && resolver) {
    try {
      resolvedAttachment = await resolver.resolve({
        kind: 'attachmentRef',
        attachmentRef: toolAttachmentRef,
        requester: principal.namespace,
      })
    } catch (err) {
      await safeRelease(ctx, resolver, toolAttachmentRef)
      return reservation.finishFailed(toConductableError(err))
    }
    if (!resolvedAttachment) {
      await safeRelease(ctx, resolver, toolAttachmentRef)
      return reservation.finishFailed(conductableError('FORBIDDEN', 'Tool attachment ref could not be resolved'))
    }
  } else if (resolver && providerSupports(provider, 'session.toolAttachment') && (cmd.kind === 'resume' || cmd.kind === 'send')) {
    try {
      resolvedAttachment = await resolver.resolve({ kind: 'sessionRef', sessionRef: obs.ref })
    } catch (err) {
      return reservation.finishFailed(toConductableError(err))
    }
  }

  const dispatchOpts: ProviderDispatchOptionsV1 | undefined = resolvedAttachment
    ? { toolAttachment: resolvedAttachment }
    : undefined

  // Re-check binding validity, request expiry, registration currency, session confirmation, and reservation transition immediately before provider I/O.
  const preDispatchAuth = principal.check()
  if (!preDispatchAuth.ok) {
    if (toolAttachmentRef && resolver) await safeRelease(ctx, resolver, toolAttachmentRef)
    return reservation.finishFailed(preDispatchAuth.error)
  }
  const latestState = ctx.getState()
  const latestObs = latestState.sessions.get(obs.ref.id)
  if (cmd.kind === 'resolveRequest') {
    const expiryErr = latestObs
      ? checkResolveRequestBinding(latestObs, cmd, ctx.clock())
      : conductableError('EXPIRED', `Session '${obs.ref.id}' no longer present for pending request`)
    if (expiryErr) {
      if (toolAttachmentRef && resolver) await safeRelease(ctx, resolver, toolAttachmentRef)
      return reservation.finishFailed(expiryErr)
    }
  }
  const current = ctx.registry.get(provider.id)
  const confirmed = latestState.confirmedEpochs.get(obs.ref.id) === provider.epoch
  if (!current || current.epoch !== provider.epoch || !ctx.isProviderReconciled(provider.id) || !confirmed || !reservation.markDispatched()) {
    if (toolAttachmentRef && resolver) await safeRelease(ctx, resolver, toolAttachmentRef)
    return reservation.finishInDoubt(conductableError('IN_DOUBT', 'Provider registration or session confirmation changed before dispatch'))
  }

  let spiReceipt
  try {
    spiReceipt = await provider.implementation.execute(obs.ref, { ...cmd, requestId: reservation.correlationId }, dispatchOpts)
  } catch (err) {
    if (toolAttachmentRef && resolver) await safeRelease(ctx, resolver, toolAttachmentRef)
    const mapped = toConductableError(err)
    return isConductableErrorV1(err) && mapped.code !== 'IN_DOUBT'
      ? reservation.finishFailed(mapped)
      : reservation.finishInDoubt(conductableError('IN_DOUBT', `Uncertain outcome for '${cmd.kind}'; reconcile via snapshot`))
  }

  if (spiReceipt.status === 'rejected') {
    if (toolAttachmentRef && resolver) await safeRelease(ctx, resolver, toolAttachmentRef)
    return reservation.finishFailed(spiReceipt.error ?? conductableError('UNAVAILABLE', `Provider rejected '${cmd.kind}'`))
  }
  if (spiReceipt.status === 'in-doubt') {
    if (toolAttachmentRef && resolver) await safeRelease(ctx, resolver, toolAttachmentRef)
    return reservation.finishInDoubt(spiReceipt.error ?? conductableError('IN_DOUBT', `Uncertain outcome for '${cmd.kind}'`))
  }

  let toolBinding: SessionToolBindingV1 | undefined
  if (toolAttachmentRef && resolver) {
    try {
      toolBinding = await resolver.confirm(toolAttachmentRef, obs.ref, principal.namespace)
    } catch (err) {
      await safeRelease(ctx, resolver, toolAttachmentRef)
      return reservation.finishFailed(toConductableError(err))
    }
  }

  return reservation.finishAccepted({ sessionId: obs.ref.id, ...(toolBinding ? { toolBinding } : {}) })
}

/** Handles session-targeted commands (`resume`, `send`, `steer`, `interrupt`, `detach`, `resolveRequest`) in ADR-0007 §7 order. */
export async function handleSessionCommand(
  ctx: CommandContext,
  principal: AccessPrincipalV1,
  kind: RuntimeCommandKind,
  input: Record<string, unknown>,
): Promise<ResultV1<SessionCommandReceiptV1>> {
  const parsed = parseSessionCommand(kind, input)
  if (!parsed.ok) return parsed
  const { sessionId, cmd, toolAttachmentRef } = parsed.value

  // 1. Authenticate
  const valid = principal.check()
  if (!valid.ok) return valid

  // 2. History lookup by (namespace, requestId, digest)
  const digestRes = await computeDigestSafe(cmd.kind, input as { readonly requestId: string })
  if (!digestRes.ok) return digestRes
  const cached = await ctx.ledger.lookup({
    namespace: principal.namespace,
    requestId: cmd.requestId,
    payloadDigest: digestRes.value,
  })
  if (cached !== undefined) return cached

  // 3. Authorize & readiness wait
  const preAuth = await principal.authorize({ action: `session.${cmd.kind}`, resourceRef: sessionId })
  if (!preAuth.ok) return preAuth
  const initialObs = ctx.getState().sessions.get(sessionId)
  if (!initialObs) return fail(conductableError('NOT_FOUND', `Session not found: ${sessionId}`))

  const waitPromise = ctx.getProviderReadyPromise(initialObs.ref.providerInstanceId)
  if (waitPromise) {
    await waitPromise
    const postAuth = await principal.authorize({ action: `session.${cmd.kind}`, resourceRef: sessionId })
    if (!postAuth.ok) return postAuth
  }

  // Synchronous final checks before reservation & dispatch (zero extra awaits).
  const stillValid = principal.check()
  if (!stillValid.ok) return stillValid
  const currentState = ctx.getState()
  const obs = currentState.sessions.get(sessionId)
  if (!obs) return fail(conductableError('NOT_FOUND', `Session not found: ${sessionId}`))

  const provider = ctx.registry.get(obs.ref.providerInstanceId)
  if (!provider || !ctx.isProviderReconciled(obs.ref.providerInstanceId)) {
    return fail(conductableError('UNAVAILABLE', `Provider unavailable: ${obs.ref.providerInstanceId}`))
  }
  if (currentState.confirmedEpochs.get(sessionId) !== provider.epoch) {
    return fail(conductableError('UNAVAILABLE', `Session '${sessionId}' unconfirmed in current epoch`))
  }

  const ownershipErr = checkOwnershipForCommand(
    obs.ownership,
    cmd.kind,
    cmd.kind === 'resume' && cmd.adopt !== undefined ? { adopt: cmd.adopt } : undefined,
  )
  if (ownershipErr) return fail(ownershipErr)

  const requiredCap = requiredCapabilityForSessionCommand(cmd, obs)
  if (requiredCap && !providerSupports(provider, requiredCap)) {
    return fail(conductableError('UNSUPPORTED', `Provider '${provider.id}' does not support ${requiredCap}`))
  }
  if (cmd.kind === 'resume' && cmd.adopt === true && !providerSupports(provider, 'session.adopt')) {
    return fail(conductableError('UNSUPPORTED', `Provider '${provider.id}' does not support session.adopt`))
  }

  if (cmd.kind === 'resolveRequest') {
    const bindingErr = checkResolveRequestBinding(obs, cmd, ctx.clock())
    if (bindingErr) return fail(bindingErr)
  }
  if (toolAttachmentRef !== undefined) {
    if (cmd.kind !== 'resume' || cmd.adopt !== true) {
      return fail(conductableError('INVALID', 'toolAttachmentRef on resume requires adopt: true'))
    }
    if (!providerSupports(provider, 'session.toolAttachment')) {
      return fail(conductableError('UNSUPPORTED', `Provider '${provider.id}' does not support session.toolAttachment`))
    }
    if (!ctx.getToolAttachmentResolver()) {
      return fail(conductableError('UNAVAILABLE', 'ToolAttachmentResolverV1 is not registered'))
    }
  }

  // 4-6. Atomically claim or join -> dispatch -> settle
  const claim = ctx.ledger.reserve({
    namespace: principal.namespace,
    requestId: cmd.requestId,
    operation: cmd.kind,
    providerInstanceId: provider.id,
    dispatchEpoch: provider.epoch,
    payloadDigest: digestRes.value,
    sessionId: obs.ref.id,
  })
  if (claim.kind !== 'reserved') return resolveReserveConflictOrJoin(claim)
  return executeSessionDispatched(ctx, principal, provider, obs, cmd, claim.handle, toolAttachmentRef)
}
