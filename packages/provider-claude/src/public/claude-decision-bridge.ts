/**
 * Claude-provider side of the ADR-0011 Decision flow (`@conductable/api-v1/coordination` +
 * `@conductable/api-v1/session`, R05 `DEC-03`, `E04`).
 *
 * Maps Claude native approval requests (`canUseTool` / `PreToolUse` via `request.opened`) into
 * idempotent `requestDecision` commands bound to `(nativeRequestId, actionDigest, sessionGeneration)`,
 * tracks native request closure/disconnect/restart fencing scoped strictly to one Claude
 * `providerInstanceId`, and (when an approver-bound apply resolver is supplied) applies
 * `applyState === 'pending'` decided outcomes back to the live Claude turn idempotently using
 * the canonical `apply_v1_<decisionId>_r<revision>` key fenced by fingerprint, revision,
 * generation, and actionDigest.
 */
import {
  conductableError,
  fail,
  nowIsoTimestamp,
  ok,
  type IsoTimestamp,
  type ResultV1,
} from '@conductable/api-v1/common'
import type { DecisionId, DecisionV1 } from '@conductable/api-v1/coordination'
import type { PendingRequest, ProviderInstanceId } from '@conductable/api-v1/session'
import {
  claudeDecisionApplyFingerprint,
  claudeNativeRequestKey,
  deterministicClaudeApplyRequestId,
  mapClaudeDispatchResultToOutcome,
  mapClaudePendingRequestToDecisionInput,
  snapshotClaudeDecisionForApply,
  snapshotClaudePendingForIntake,
  validateClaudeDecisionForApply,
  type ClaudeApproverApplyPort,
  type ClaudeDecisionApplyOutcome,
  type ClaudeDecisionCoordinationPort,
  type ClaudeDecisionSessionPort,
  type MapClaudeRequestOptions,
} from './claude-decision-helpers.js'

export {
  adaptSessionClientToClaudeDecisionPort,
  deriveClaudeDecisionExpiresAt,
  deterministicClaudeApplyRequestId,
  deterministicClaudeRequestDecisionId,
  mapClaudePendingRequestToDecisionInput,
  type ClaudeApplyDispatchResult,
  type ClaudeApproverApplyPort,
  type ClaudeDecisionApplyOutcome,
  type ClaudeDecisionCoordinationPort,
  type ClaudeDecisionSessionPort,
  type MapClaudeRequestOptions,
} from './claude-decision-helpers.js'

/** Configuration options for `createClaudeDecisionBridge`. */
export interface ClaudeDecisionBridgeOptions extends MapClaudeRequestOptions {
  /** Target Claude provider instance ID; foreign-provider events and Decisions are ignored. */
  readonly providerInstanceId: ProviderInstanceId
  /** Bound coordination client (or test fake) owning durable Decisions. */
  readonly coordination: ClaudeDecisionCoordinationPort
  /** Session event subscription source (`BoundClientV1.session` adapted via `adaptSessionClientToClaudeDecisionPort`). */
  readonly session: Pick<ClaudeDecisionSessionPort, 'subscribe'>
  /**
   * Optional approver-bound apply resolver returning the approving principal's session port.
   * When omitted, the bridge performs intake + native-close fencing only and leaves apply
   * dispatch to `@conductable/coordination`'s approver-bound outbox (ADR-0011 §§2, 4, 5).
   */
  readonly resolveApproverApplyPort?: (
    decision: DecisionV1,
  ) => Promise<ResultV1<ClaudeApproverApplyPort>> | ResultV1<ClaudeApproverApplyPort>
  /** Optional clock returning ISO-8601 timestamps; defaults to `nowIsoTimestamp`. */
  readonly now?: () => IsoTimestamp
  /** Optional callback for non-fatal intake/apply errors (both thrown errors and failed `ResultV1`s). */
  readonly onError?: (phase: 'intake' | 'apply', err: unknown) => void
}

/** Lifecycle handle for an active Claude-to-Decision bridge. */
export interface ClaudeDecisionBridge {
  /** Opens or idempotently correlates a durable Decision for a Claude `PendingRequest`. */
  requestDecisionForPending(pending: PendingRequest): Promise<ResultV1<DecisionV1>>
  /** Applies a decided `DecisionV1` back to the live Claude turn, idempotently and fenced by revision. */
  applyDecision(decision: DecisionV1): Promise<ResultV1<ClaudeDecisionApplyOutcome>>
  /** Unsubscribes all listeners and clears in-memory fencing state. */
  dispose(): void
}

interface CachedApplyEntry {
  readonly fingerprint: string
  readonly outcome: ClaudeDecisionApplyOutcome
}

interface InFlightEntry<T> {
  readonly fingerprint: string
  readonly promise: Promise<ResultV1<T>>
}

interface LiveBindingNode {
  readonly generation: number
  readonly actionDigest: string
  prev: LiveBindingNode | null
  failed: boolean
}

/** Creates an idempotent, revision- and fingerprint-fenced Claude-to-Decision bridge over public v1 ports. */
export function createClaudeDecisionBridge(options: ClaudeDecisionBridgeOptions): ClaudeDecisionBridge {
  const now = options.now ?? nowIsoTimestamp
  const closedNativeKeys = new Set<string>()
  const openNativeKeys = new Set<string>()
  const openNativeBindingByReq = new Map<string, LiveBindingNode>()
  const inFlightIntake = new Map<string, InFlightEntry<DecisionV1>>()
  const highestRevisionByDecision = new Map<DecisionId, number>()
  const appliedByRevision = new Map<string, CachedApplyEntry>()
  const inFlightApplies = new Map<string, InFlightEntry<ClaudeDecisionApplyOutcome>>()
  let providerEpoch = 0
  let disposed = false

  const requestDecisionForPending = (pending: PendingRequest): Promise<ResultV1<DecisionV1>> => {
    if (disposed) {
      return Promise.resolve(fail(conductableError('UNAVAILABLE', 'Claude decision bridge is disposed')))
    }
    const snap = snapshotClaudePendingForIntake(pending)
    if (snap.sessionRef.providerInstanceId !== options.providerInstanceId) {
      return Promise.resolve(
        fail(conductableError('INVALID', 'Pending request does not belong to this Claude provider')),
      )
    }
    const key = claudeNativeRequestKey(snap.sessionRef.id, snap.generation, snap.nativeRequestId)
    if (closedNativeKeys.has(key)) {
      return Promise.resolve(
        fail(conductableError('EXPIRED', 'Native Claude request is already closed or expired')),
      )
    }
    const reqKey = `${snap.sessionRef.id}::${snap.nativeRequestId}`
    const existingBinding = openNativeBindingByReq.get(reqKey)
    if (existingBinding) {
      if (snap.generation < existingBinding.generation) {
        return Promise.resolve(
          fail(conductableError('CONFLICT', 'Older generation intake cannot replace newer live native request')),
        )
      }
      if (snap.generation === existingBinding.generation && snap.actionDigest !== existingBinding.actionDigest) {
        return Promise.resolve(
          fail(conductableError('CONFLICT', 'Conflicting actionDigest for already-open native Claude request')),
        )
      }
    }

    const input = mapClaudePendingRequestToDecisionInput(snap, options)
    const fingerprint = JSON.stringify(input)

    const existing = inFlightIntake.get(key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve(
          fail(conductableError('CONFLICT', 'Concurrent intake payload mismatch for same native request')),
        )
      }
      return existing.promise
    }

    const nextBinding: LiveBindingNode = {
      generation: snap.generation,
      actionDigest: snap.actionDigest,
      prev: existingBinding ?? null,
      failed: false,
    }
    const hadOpenKey = openNativeKeys.has(key)
    openNativeKeys.add(key)
    openNativeBindingByReq.set(reqKey, nextBinding)

    const rollbackBinding = () => {
      nextBinding.failed = true
      if (openNativeBindingByReq.get(reqKey) === nextBinding) {
        let candidate = nextBinding.prev
        while (candidate && candidate.failed) candidate = candidate.prev
        if (candidate) openNativeBindingByReq.set(reqKey, candidate)
        else openNativeBindingByReq.delete(reqKey)
      }
      if (!hadOpenKey) openNativeKeys.delete(key)
    }

    const promise = Promise.resolve()
      .then(async (): Promise<ResultV1<DecisionV1>> => {
        if (disposed) {
          rollbackBinding()
          return fail(conductableError('UNAVAILABLE', 'Claude decision bridge is disposed'))
        }
        if (closedNativeKeys.has(key)) {
          rollbackBinding()
          return fail(conductableError('EXPIRED', 'Native Claude request closed before intake dispatch'))
        }
        try {
          const res = await options.coordination.command('requestDecision', input)
          if (!res.ok) {
            rollbackBinding()
            return res
          }
          return ok(res.value.decision)
        } catch (err) {
          rollbackBinding()
          throw err
        }
      })
      .finally(() => {
        if (inFlightIntake.get(key)?.promise === promise) inFlightIntake.delete(key)
      })
    inFlightIntake.set(key, { fingerprint, promise })
    return promise
  }

  const runApply = async (
    decision: DecisionV1,
    fingerprint: string,
    capturedEpoch: number,
  ): Promise<ResultV1<ClaudeDecisionApplyOutcome>> => {
    if (disposed) return fail(conductableError('UNAVAILABLE', 'Claude decision bridge is disposed'))
    if (!options.resolveApproverApplyPort) {
      return ok({ kind: 'skipped', reason: 'Apply delegated to coordination approver-bound outbox' })
    }
    if (providerEpoch !== capturedEpoch) {
      return ok({ kind: 'skipped', reason: 'Provider disconnected or resynced before apply dispatch' })
    }

    const revKey = `${decision.id}::r${decision.revision}`
    const cached = appliedByRevision.get(revKey)
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        return fail(conductableError('CONFLICT', 'Decision payload or binding changed for already-dispatched revision'))
      }
      return ok(cached.outcome.kind === 'applied' ? { ...cached.outcome, kind: 'replayed' } : cached.outcome)
    }

    const checkLiveBinding = (): ResultV1<void> => {
      const liveBinding = openNativeBindingByReq.get(`${decision.target.id}::${decision.nativeRequestId}`)
      if (!liveBinding) return ok(undefined)
      if (liveBinding.generation !== decision.sessionGeneration) {
        return fail(conductableError('CONFLICT', 'Decision sessionGeneration does not match live native Claude request'))
      }
      if (liveBinding.actionDigest !== decision.actionDigest) {
        return fail(conductableError('CONFLICT', 'Decision actionDigest does not match live native Claude request'))
      }
      return ok(undefined)
    }

    const check = validateClaudeDecisionForApply(
      decision,
      options.providerInstanceId,
      now(),
      closedNativeKeys,
      highestRevisionByDecision,
    )
    if (!check.ok) {
      return check.conflict
        ? fail(conductableError('CONFLICT', check.reason))
        : ok({ kind: 'skipped', reason: check.reason })
    }
    const preLive = checkLiveBinding()
    if (!preLive.ok) return preLive

    const prevMax = highestRevisionByDecision.get(decision.id) ?? 0
    highestRevisionByDecision.set(decision.id, Math.max(prevMax, decision.revision))

    const approverPortRes = await options.resolveApproverApplyPort(decision)
    if (!approverPortRes.ok) return approverPortRes

    if (disposed) return fail(conductableError('UNAVAILABLE', 'Claude decision bridge is disposed'))
    if (providerEpoch !== capturedEpoch) {
      return ok({ kind: 'skipped', reason: 'Provider disconnected or resynced while resolving approver port' })
    }
    const postAwaitCheck = validateClaudeDecisionForApply(
      decision,
      options.providerInstanceId,
      now(),
      closedNativeKeys,
      highestRevisionByDecision,
    )
    if (!postAwaitCheck.ok) {
      return postAwaitCheck.conflict
        ? fail(conductableError('CONFLICT', postAwaitCheck.reason))
        : ok({ kind: 'skipped', reason: postAwaitCheck.reason })
    }
    const postLive = checkLiveBinding()
    if (!postLive.ok) return postLive

    const res = await approverPortRes.value.resolveRequest({
      sessionRef: decision.target,
      requestId: deterministicClaudeApplyRequestId(decision.id, decision.revision),
      nativeRequestId: decision.nativeRequestId,
      actionDigest: decision.actionDigest,
      generation: decision.sessionGeneration,
      decision: postAwaitCheck.payload,
    })
    if (!res.ok) {
      if (res.error.code === 'IN_DOUBT') {
        const inDoubtOutcome: ClaudeDecisionApplyOutcome = {
          kind: 'in-doubt',
          reason: 'Apply returned IN_DOUBT error; reconcile via commandStatus without blind resend',
        }
        appliedByRevision.set(revKey, { fingerprint, outcome: inDoubtOutcome })
        return ok(inDoubtOutcome)
      }
      return res
    }
    if (res.value.state === 'failed') {
      return fail(res.value.receipt?.error ?? conductableError('CONFLICT', 'Apply command failed'))
    }
    const outcome = mapClaudeDispatchResultToOutcome(res.value)
    appliedByRevision.set(revKey, { fingerprint, outcome })
    return ok(outcome)
  }

  const applyDecisionWithEpoch = (
    decision: DecisionV1,
    capturedEpoch: number,
  ): Promise<ResultV1<ClaudeDecisionApplyOutcome>> => {
    const snap = snapshotClaudeDecisionForApply(decision)
    const revKey = `${snap.id}::r${snap.revision}`
    const fingerprint = claudeDecisionApplyFingerprint(snap)
    const existing = inFlightApplies.get(revKey)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve(
          fail(conductableError('CONFLICT', 'Concurrent apply mismatch for same decision revision')),
        )
      }
      return existing.promise
    }

    const promise = Promise.resolve()
      .then(() => runApply(snap, fingerprint, capturedEpoch))
      .finally(() => {
        if (inFlightApplies.get(revKey)?.promise === promise) inFlightApplies.delete(revKey)
      })
    inFlightApplies.set(revKey, { fingerprint, promise })
    return promise
  }

  const applyDecision = (decision: DecisionV1): Promise<ResultV1<ClaudeDecisionApplyOutcome>> =>
    applyDecisionWithEpoch(decision, providerEpoch)

  const disposeSession = options.session.subscribe((event) => {
    if (disposed) return
    if (event.kind === 'request.opened') {
      if (event.request.sessionRef.providerInstanceId !== options.providerInstanceId) return
      if (event.request.kind !== 'approval' && event.request.kind !== 'question') return
      void requestDecisionForPending(event.request)
        .then((res) => {
          if (!res.ok) options.onError?.('intake', res.error)
        })
        .catch((err) => options.onError?.('intake', err))
      return
    }
    if (event.kind === 'request.closed') {
      if (event.sessionRef.providerInstanceId !== options.providerInstanceId) return
      const key = claudeNativeRequestKey(event.sessionRef.id, event.requestGeneration, event.nativeRequestId)
      openNativeKeys.delete(key)
      const reqKey = `${event.sessionRef.id}::${event.nativeRequestId}`
      if (openNativeBindingByReq.get(reqKey)?.generation === event.requestGeneration) {
        openNativeBindingByReq.delete(reqKey)
      }
      closedNativeKeys.add(key)
      return
    }
    if (
      (event.kind === 'provider.connectivity' && event.connectivity === 'disconnected') ||
      event.kind === 'provider.resyncRequired'
    ) {
      if (event.providerInstanceId !== options.providerInstanceId) return
      providerEpoch += 1
      for (const key of openNativeKeys) closedNativeKeys.add(key)
      openNativeKeys.clear()
      openNativeBindingByReq.clear()
    }
  })

  const disposeCoordination = options.resolveApproverApplyPort
    ? options.coordination.subscribeDecisions(
        { scopeId: options.scopeId, kinds: ['decision.decided'] },
        (event) => {
          if (disposed || event.kind !== 'decision.decided') return
          const capturedEpoch = providerEpoch
          void options.coordination
            .query('getDecision', { decisionId: event.decisionId })
            .then((res) => {
              if (disposed || providerEpoch !== capturedEpoch) return undefined
              if (!res.ok) {
                options.onError?.('apply', res.error)
                return undefined
              }
              return applyDecisionWithEpoch(res.value, capturedEpoch).then((applyRes) => {
                if (!applyRes.ok) options.onError?.('apply', applyRes.error)
              })
            })
            .catch((err) => options.onError?.('apply', err))
        },
      )
    : () => undefined

  return {
    requestDecisionForPending,
    applyDecision,
    dispose() {
      if (disposed) return
      disposed = true
      disposeSession()
      disposeCoordination()
      closedNativeKeys.clear()
      openNativeKeys.clear()
      openNativeBindingByReq.clear()
      inFlightIntake.clear()
      highestRevisionByDecision.clear()
      appliedByRevision.clear()
      inFlightApplies.clear()
    },
  }
}
