/**
 * DSH-provider side of the ADR-0011 Decision flow (`@conductable/api-v1/coordination` +
 * `@conductable/api-v1/session`, R05 `DEC-03`).
 *
 * Maps DSH native approval/question requests (`request.opened`) into idempotent
 * `requestDecision` commands bound by live `nativeRequestId`, RFC 8785 `actionDigest`, and
 * `sessionGeneration`, fences closed/disconnected/restarted native requests, and (when an
 * approver-bound apply resolver is supplied) applies decided outcomes back to the live DSH
 * volatile callback idempotently using `apply_v1_<decisionId>_r<revision>`. A lost volatile
 * callback (`request.closed`, disconnect/resync, or provider `EXPIRED`/`NOT_FOUND`) fails safe
 * and is fenced so it can never settle a subsequent request.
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
import { canonicalJsonRfc8785 } from '../domain/action-digest.js'
import {
  decisionApplyFingerprint,
  deterministicDshApplyRequestId,
  mapDshPendingRequestToDecisionInput,
  mapDispatchResultToOutcome,
  nativeRequestKey,
  snapshotDecisionForApply,
  snapshotPendingForIntake,
  validateDecisionForApply,
  type DshApproverApplyPort,
  type DshDecisionApplyOutcome,
  type DshDecisionCoordinationPort,
  type DshDecisionSessionPort,
  type MapDshRequestOptions,
} from './dsh-decision-helpers.js'

export {
  adaptSessionClientToDecisionSessionPort,
  deriveStableExpiresAt,
  deterministicDshApplyRequestId,
  deterministicDshRequestDecisionId,
  mapDshPendingRequestToDecisionInput,
  type DshApplyDispatchResult,
  type DshApproverApplyPort,
  type DshDecisionApplyOutcome,
  type DshDecisionCoordinationPort,
  type DshDecisionSessionPort,
  type MapDshRequestOptions,
} from './dsh-decision-helpers.js'

/** Configuration options for `createDshDecisionBridge`. */
export interface DshDecisionBridgeOptions extends MapDshRequestOptions {
  /** Target DSH provider instance ID; foreign-provider events and Decisions are ignored. */
  readonly providerInstanceId: ProviderInstanceId
  /** Bound coordination client (or test fake) owning durable Decisions. */
  readonly coordination: DshDecisionCoordinationPort
  /** Session event subscription source (`BoundClientV1.session` adapted via `adaptSessionClientToDecisionSessionPort`). */
  readonly session: Pick<DshDecisionSessionPort, 'subscribe'>
  /**
   * Optional approver-bound apply resolver returning the approving principal's session port.
   * When omitted, the bridge performs intake + native-close fencing only and leaves apply
   * dispatch to `@conductable/coordination`'s approver-bound outbox (ADR-0011 §§2, 4, 5).
   */
  readonly resolveApproverApplyPort?: (
    decision: DecisionV1,
  ) => Promise<ResultV1<DshApproverApplyPort>> | ResultV1<DshApproverApplyPort>
  /** Optional clock returning ISO-8601 timestamps; defaults to `nowIsoTimestamp`. */
  readonly now?: () => IsoTimestamp
  /** Optional callback for non-fatal intake/apply errors (both thrown errors and failed `ResultV1`s). */
  readonly onError?: (phase: 'intake' | 'apply', err: unknown) => void
}

/** Lifecycle handle for an active DSH-to-Decision bridge. */
export interface DshDecisionBridge {
  /** Opens or idempotently correlates a durable Decision for a DSH `PendingRequest`. */
  requestDecisionForPending(pending: PendingRequest): Promise<ResultV1<DecisionV1>>
  /** Applies a decided `DecisionV1` back to the live DSH native callback, idempotently and fenced by revision. */
  applyDecision(decision: DecisionV1): Promise<ResultV1<DshDecisionApplyOutcome>>
  /** Unsubscribes all listeners and clears in-memory fencing state. */
  dispose(): void
}

interface CachedApplyEntry {
  readonly fingerprint: string
  readonly outcome: DshDecisionApplyOutcome
}

interface InFlightEntry<T> {
  readonly fingerprint: string
  readonly promise: Promise<ResultV1<T>>
}

/** Creates an idempotent, revision- and digest-fenced DSH-to-Decision bridge over public v1 ports. */
export function createDshDecisionBridge(options: DshDecisionBridgeOptions): DshDecisionBridge {
  const now = options.now ?? nowIsoTimestamp
  const closedNativeKeys = new Set<string>()
  const openNativeKeys = new Set<string>()
  const inFlightIntake = new Map<string, InFlightEntry<DecisionV1>>()
  const highestRevisionByDecision = new Map<DecisionId, number>()
  const appliedByRevision = new Map<string, CachedApplyEntry>()
  const inFlightApplies = new Map<string, InFlightEntry<DshDecisionApplyOutcome>>()
  let providerFenceEpoch = 0
  let minLiveGeneration = 0
  let disposed = false

  const requestDecisionForPending = (pending: PendingRequest): Promise<ResultV1<DecisionV1>> => {
    if (disposed) {
      return Promise.resolve(fail(conductableError('UNAVAILABLE', 'DSH decision bridge is disposed')))
    }
    const snap = snapshotPendingForIntake(pending)
    if (snap.sessionRef.providerInstanceId !== options.providerInstanceId) {
      return Promise.resolve(
        fail(conductableError('INVALID', 'Pending request does not belong to this DSH provider')),
      )
    }
    const key = nativeRequestKey(snap.sessionRef.id, snap.generation, snap.nativeRequestId)
    if (snap.generation < minLiveGeneration || closedNativeKeys.has(key)) {
      return Promise.resolve(
        fail(conductableError('EXPIRED', 'Native DSH request is already closed or expired')),
      )
    }
    const input = mapDshPendingRequestToDecisionInput(snap, options)
    const fingerprint = canonicalJsonRfc8785(input)

    const existing = inFlightIntake.get(key)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve(
          fail(conductableError('CONFLICT', 'Concurrent intake payload mismatch for same native request')),
        )
      }
      return existing.promise
    }

    openNativeKeys.add(key)

    // Schedule external command in a microtask so inFlightIntake is installed before synchronous reentry.
    const promise = Promise.resolve()
      .then(async (): Promise<ResultV1<DecisionV1>> => {
        if (disposed) return fail(conductableError('UNAVAILABLE', 'DSH decision bridge is disposed'))
        if (snap.generation < minLiveGeneration || closedNativeKeys.has(key)) {
          return fail(conductableError('EXPIRED', 'Native DSH request closed before intake dispatch'))
        }
        const res = await options.coordination.command('requestDecision', input)
        return res.ok ? ok(res.value.decision) : res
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
    capturedFenceEpoch: number,
  ): Promise<ResultV1<DshDecisionApplyOutcome>> => {
    if (disposed) return fail(conductableError('UNAVAILABLE', 'DSH decision bridge is disposed'))
    if (!options.resolveApproverApplyPort) {
      return ok({ kind: 'skipped', reason: 'Apply delegated to coordination approver-bound outbox' })
    }
    const key = nativeRequestKey(decision.target.id, decision.sessionGeneration, decision.nativeRequestId)
    if (providerFenceEpoch !== capturedFenceEpoch || decision.sessionGeneration < minLiveGeneration) {
      openNativeKeys.delete(key)
      closedNativeKeys.add(key)
      return ok({ kind: 'skipped', reason: 'Provider disconnected or resyncRequired before apply dispatch' })
    }

    const revKey = `${decision.id}::r${decision.revision}`
    const cached = appliedByRevision.get(revKey)
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        return fail(conductableError('CONFLICT', 'Decision payload or binding changed for already-dispatched revision'))
      }
      return ok(cached.outcome.kind === 'applied' ? { ...cached.outcome, kind: 'replayed' } : cached.outcome)
    }

    const check = validateDecisionForApply(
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

    // Advance the validated revision watermark AND track `key` in `openNativeKeys` BEFORE awaiting
    // the approver resolver so a same-generation disconnect/resync fences `key` even if the resolver
    // returns an error or throws.
    const prevMax = highestRevisionByDecision.get(decision.id) ?? 0
    highestRevisionByDecision.set(decision.id, Math.max(prevMax, decision.revision))
    openNativeKeys.add(key)

    const approverPortRes = await options.resolveApproverApplyPort(decision)
    if (!approverPortRes.ok) return approverPortRes

    if (disposed) return fail(conductableError('UNAVAILABLE', 'DSH decision bridge is disposed'))
    if (providerFenceEpoch !== capturedFenceEpoch || decision.sessionGeneration < minLiveGeneration) {
      openNativeKeys.delete(key)
      closedNativeKeys.add(key)
      return ok({ kind: 'skipped', reason: 'Provider disconnected or resyncRequired during approver resolution' })
    }
    const postAwaitCheck = validateDecisionForApply(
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

    const res = await approverPortRes.value.resolveRequest({
      sessionRef: decision.target,
      requestId: deterministicDshApplyRequestId(decision.id, decision.revision),
      nativeRequestId: decision.nativeRequestId,
      actionDigest: decision.actionDigest,
      generation: decision.sessionGeneration,
      decision: postAwaitCheck.payload,
    })
    if (!res.ok) {
      if (res.error.code === 'EXPIRED' || res.error.code === 'NOT_FOUND') {
        // Lost volatile callback: fail safe and fence this native key against future retries.
        openNativeKeys.delete(key)
        closedNativeKeys.add(key)
        return res
      }
      if (res.error.code === 'IN_DOUBT') {
        const inDoubtOutcome: DshDecisionApplyOutcome = {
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
    const outcome = mapDispatchResultToOutcome(res.value)
    appliedByRevision.set(revKey, { fingerprint, outcome })
    return ok(outcome)
  }

  const applyDecisionWithFence = (
    decision: DecisionV1,
    capturedFenceEpoch: number,
  ): Promise<ResultV1<DshDecisionApplyOutcome>> => {
    const snap = snapshotDecisionForApply(decision)
    const revKey = `${snap.id}::r${snap.revision}`
    const fingerprint = decisionApplyFingerprint(snap)
    const existing = inFlightApplies.get(revKey)
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve(
          fail(conductableError('CONFLICT', 'Concurrent apply mismatch for same decision revision')),
        )
      }
      return existing.promise
    }

    // Schedule runApply in a microtask so inFlightApplies is installed before synchronous reentry.
    const promise = Promise.resolve()
      .then(() => runApply(snap, fingerprint, capturedFenceEpoch))
      .finally(() => {
        if (inFlightApplies.get(revKey)?.promise === promise) inFlightApplies.delete(revKey)
      })
    inFlightApplies.set(revKey, { fingerprint, promise })
    return promise
  }

  const applyDecision = (decision: DecisionV1): Promise<ResultV1<DshDecisionApplyOutcome>> =>
    applyDecisionWithFence(decision, providerFenceEpoch)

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
      const key = nativeRequestKey(event.sessionRef.id, event.requestGeneration, event.nativeRequestId)
      openNativeKeys.delete(key)
      closedNativeKeys.add(key)
      return
    }
    if (
      (event.kind === 'provider.connectivity' && event.connectivity === 'disconnected') ||
      event.kind === 'provider.resyncRequired'
    ) {
      if (event.providerInstanceId !== options.providerInstanceId) return
      providerFenceEpoch += 1
      if (event.generation > minLiveGeneration) minLiveGeneration = event.generation
      for (const key of openNativeKeys) closedNativeKeys.add(key)
      openNativeKeys.clear()
    }
  })

  const disposeCoordination = options.resolveApproverApplyPort
    ? options.coordination.subscribeDecisions(
        { scopeId: options.scopeId, kinds: ['decision.decided'] },
        (event) => {
          if (disposed || event.kind !== 'decision.decided') return
          const eventFenceEpoch = providerFenceEpoch
          void options.coordination
            .query('getDecision', { decisionId: event.decisionId })
            .then((res) => {
              if (!res.ok) {
                options.onError?.('apply', res.error)
                return undefined
              }
              return applyDecisionWithFence(res.value, eventFenceEpoch).then((applyRes) => {
                if (!applyRes.ok) options.onError?.('apply', applyRes.error)
              })
            })
            .catch((err) => options.onError?.('apply', err))
        },
      )
    : () => {}

  return {
    requestDecisionForPending,
    applyDecision,
    dispose() {
      if (disposed) return
      disposed = true
      disposeSession()
      disposeCoordination()
      inFlightIntake.clear()
      inFlightApplies.clear()
    },
  }
}
